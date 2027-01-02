/**
 * `c8ctl extension add|list|update|remove` — manage runtime extensions —
 * and the runner of an extension's own commands (`c8ctl <name> <resource>
 * <verb>`), which the composition root dispatches to when the verb names an
 * installed extension.
 *
 * The work is in the extension services (`src/services/extensions.ts`);
 * this file resolves CLI input (the spec argument, the profile) and renders.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
	type C8ctlContext,
	C8ctlError,
	c8ctl,
	displayRequestUrl,
	getLogger,
	handleCommandError,
	isRecord,
	type Logger,
	parseHeaderFlags,
	redactRequestUrl,
	redactText,
} from "../core/index.ts";
import {
	type CommandContext,
	type CommandResult,
	defineCommand,
	extensionCatalog,
	loadInstalledExtensions,
	loginTargetOf,
	refreshCompletionsIfStale,
	renderCommandResult,
	reservedExtensionNames,
	showExtensionHelp,
} from "../framework/index.ts";
import {
	addExtension,
	callExtensionOperation,
	callExtensionOperationRequest,
	type ExtensionSpecSource,
	type ExtensionSummary,
	extensionOperationRequest,
	type InstalledExtension,
	listExtensions,
	removeExtension,
	resolveExtensionCall,
	setExtensionEndpoint,
	type UpdateExtensionResult,
	unsetExtensionEndpoint,
	updateExtension,
} from "../services/index.ts";
import { type ApiCommand, sanitizeTerminalText } from "../utils/index.ts";
import { type ApiInputParts, runApiCommand } from "./helpers/api-command.ts";

/** The service context of the CLI: warnings go to the logger. */
function serviceContext(logger: Logger): C8ctlContext {
	return {
		onProgress: (event) => {
			if (event.type === "warning") logger.warn(event.message);
			else if (event.type === "notice") logger.info(event.message);
		},
	};
}

/**
 * Classify `--spec`: an http(s) URL, an existing file (relative to the
 * working directory), or a root-relative path on the profile's host.
 */
export function specSourceOf(spec: string, cwd: string): ExtensionSpecSource {
	if (/^https?:\/\//i.test(spec)) return { url: spec };
	const file = resolve(cwd, spec);
	if (existsSync(file)) return { file };
	if (spec.startsWith("/") && !spec.startsWith("//")) {
		return { relative: spec };
	}
	throw new C8ctlError(
		"invalid-input",
		`--spec ${redactRequestUrl(spec)} is neither an http(s) URL, an existing file, nor a root-relative path (/…) on the profile's host.`,
		{ field: "spec" },
	);
}

/** Pick up the changed extension set now: reload it and refresh completions. */
function extensionsChanged(ctx: CommandContext): void {
	loadInstalledExtensions(serviceContext(ctx.logger));
	refreshCompletionsIfStale(ctx.isDryRun);
}

export const extensionAddCommand = defineCommand(
	"extension",
	"add",
	async (ctx, flags, args) => {
		const source = specSourceOf(flags.spec, process.cwd());
		// Credentials go only where the user sends them: an absolute spec
		// uses --profile; a profile-relative spec needs a profile anyway, so
		// it falls back to the active one.
		const profile =
			ctx.profile ?? ("relative" in source ? c8ctl.activeProfile : undefined);
		if (ctx.isDryRun) {
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: "extension add",
					name: args.name,
					spec:
						"url" in source ? { url: redactRequestUrl(source.url) } : source,
					...(flags["base-url"] && {
						baseUrl: redactRequestUrl(flags["base-url"]),
					}),
					...(profile && { profile }),
				},
			};
		}
		const summary = await addExtension(
			{
				name: args.name,
				spec: source,
				...(flags["base-url"] !== undefined && {
					baseUrl: flags["base-url"],
				}),
				...(profile !== undefined && { profile }),
				...(flags.operator && { operator: true }),
				...(flags.force && { replace: true }),
				reservedNames: reservedExtensionNames(),
			},
			serviceContext(ctx.logger),
		);
		extensionsChanged(ctx);
		return {
			kind: "success",
			message: `Extension '${summary.name}' added (${summary.commands} commands). Run 'c8ctl ${summary.name} --help' for the list`,
		};
	},
);

/** Fields that hold a single URL: redacted as one value, not as free text. */
const URL_FIELDS = new Set(["spec", "baseUrl", "endpoint"]);

/**
 * `summary` with every credential masked: a URL field as a single value
 * (`redactRequestUrl`, which fails closed on whitespace in the userinfo), every
 * other string as free text (`redactText`).
 */
function safeSummary(summary: ExtensionSummary): ExtensionSummary {
	return JSON.parse(
		JSON.stringify(summary, (k, v: unknown) =>
			typeof v !== "string"
				? v
				: URL_FIELDS.has(k) && /^[a-z][a-z0-9+.-]*:\/\//i.test(v)
					? redactRequestUrl(v)
					: redactText(v),
		),
	);
}

/**
 * `summary` for `--json`: a string that is unchanged by sanitizing and
 * redaction keeps its stored value; any other string is shown sanitized and
 * redacted, never restored, since a terminal sequence the sanitizer dropped
 * may itself carry a credential (an OSC 8 hyperlink target).
 */
function jsonSummary(summary: ExtensionSummary): ExtensionSummary {
	const keep = (
		raw: unknown,
		redacted: unknown,
		stripped: unknown,
	): unknown => {
		if (typeof raw === "string")
			return redacted === stripped && stripped === raw ? raw : redacted;
		if (
			Array.isArray(raw) &&
			Array.isArray(redacted) &&
			Array.isArray(stripped)
		)
			return raw.map((v, i) => keep(v, redacted[i], stripped[i]));
		if (isRecord(raw) && isRecord(redacted) && isRecord(stripped))
			return Object.fromEntries(
				Object.keys(redacted).map((k) => [
					k,
					keep(raw[k], redacted[k], stripped[k]),
				]),
			);
		return redacted;
	};
	const raw: unknown = JSON.parse(JSON.stringify(summary));
	// JSON.parse keeps the summary's type, as in `safeSummary`.
	return JSON.parse(
		JSON.stringify(keep(raw, safeSummary(summary), sanitizeSummary(summary))),
	);
}

function row(summary: ExtensionSummary): Record<string, unknown> {
	// Spec-derived values (the server URL, a check error) are untrusted:
	// strip terminal control sequences BEFORE redacting. Redaction parses URLs
	// with the WHATWG parser, which percent-encodes ESC (`%1B`), so a sequence
	// that survives into it can no longer be recognised and its payload would
	// reach the table.
	const s = safeSummary(sanitizeSummary(summary));
	const clean = (v: unknown) => (typeof v === "string" ? redactText(v) : v);
	return Object.fromEntries(
		Object.entries(rawRow(s)).map(([k, v]) => [k, clean(v)]),
	);
}

/** `summary` with terminal control sequences stripped from every string. */
function sanitizeSummary(summary: ExtensionSummary): ExtensionSummary {
	return JSON.parse(
		JSON.stringify(summary, (_k, v: unknown) =>
			typeof v === "string" ? sanitizeTerminalText(v) : v,
		),
	);
}

function rawRow(s: ExtensionSummary): Record<string, unknown> {
	return {
		Name: s.name,
		Commands: s.commands,
		Spec: s.spec,
		API:
			s.source === "relative"
				? `${s.baseUrl || "/"} (profile host)`
				: s.baseUrl,
		"Added with": s.profile ?? "",
		...((s.effectiveProfile !== undefined ||
			s.endpoint !== undefined ||
			s.endpointError !== undefined) && {
			"Effective profile": s.effectiveProfile ?? "",
			Endpoint:
				s.endpointError !== undefined
					? `error: ${s.endpointError}`
					: `${s.endpoint}${s.endpointFromProfile ? " (profile entry)" : ""}`,
		}),
		...(s.profileEndpoints !== undefined && {
			"Profile endpoints": s.profileEndpoints
				.map((e) =>
					e.error !== undefined
						? `${e.profile}=(malformed)`
						: `${e.profile}=${e.baseUrl ?? "(default)"}${e.hasAuth ? " +auth" : ""}`,
				)
				.join(", "),
		}),
		Fetched: s.fetchedAt,
		...(s.status !== undefined && {
			Status: s.status === "error" ? `error: ${s.checkError}` : s.status,
		}),
	};
}

export const extensionListCommand = defineCommand(
	"extension",
	"list",
	async (ctx, flags) => {
		if (flags.check && ctx.isDryRun) {
			// --check downloads every spec: a dry run sends nothing.
			return {
				kind: "dryRun",
				info: { dryRun: true, command: "extension list --check" },
			};
		}
		const summaries = await listExtensions(
			{
				...(flags.check && { check: true }),
				...(flags["all-profiles"] && { allProfiles: true }),
				...(ctx.profile !== undefined && { profile: ctx.profile }),
				...(c8ctl.activeProfile !== undefined && {
					activeProfile: c8ctl.activeProfile,
				}),
			},
			serviceContext(ctx.logger),
		);
		if (ctx.logger.mode === "json") {
			// Every string goes through the same redaction as the table.
			return {
				kind: "get",
				data: summaries.map(jsonSummary),
			};
		}
		return {
			kind: "list",
			items: summaries.map(row),
			emptyMessage:
				"No extensions installed. Add one with 'c8ctl extension add <name> --spec <url|file>'",
		};
	},
);

export const extensionUpdateCommand = defineCommand(
	"extension",
	"update",
	async (ctx, flags, args) => {
		if (!args.name && !flags.all) {
			throw new C8ctlError(
				"invalid-input",
				"Name an extension to update, or pass --all.",
				{ field: "name" },
			);
		}
		if (args.name && flags.all) {
			throw new C8ctlError(
				"invalid-input",
				"Pass an extension name or --all, not both.",
				{ field: "name" },
			);
		}
		const svc = serviceContext(ctx.logger);
		const names = args.name
			? [args.name]
			: (await listExtensions({}, svc)).map((s) => s.name);
		if (ctx.isDryRun) {
			return {
				kind: "dryRun",
				info: { dryRun: true, command: "extension update", names },
			};
		}
		const profile = ctx.profile ?? c8ctl.activeProfile;
		const results: UpdateExtensionResult[] = [];
		for (const name of names) {
			const result = await updateExtension(
				{ name, ...(profile && { profile }) },
				svc,
			);
			results.push(result);
			if (ctx.logger.mode !== "json") {
				if (result.updated) {
					ctx.logger.success(
						`Extension '${name}' updated (${result.commands} commands)`,
					);
				} else {
					ctx.logger.info(`Extension '${name}' is up to date`, {
						essential: true,
					});
				}
			}
		}
		extensionsChanged(ctx);
		if (ctx.logger.mode === "json") return { kind: "get", data: results };
		if (names.length === 0) {
			return { kind: "info", message: "No extensions installed" };
		}
		return { kind: "none" };
	},
);

export const extensionRemoveCommand = defineCommand(
	"extension",
	"remove",
	async (ctx, _flags, args) => {
		if (ctx.isDryRun) {
			return {
				kind: "dryRun",
				info: { dryRun: true, command: "extension remove", name: args.name },
			};
		}
		await removeExtension({ name: args.name }, serviceContext(ctx.logger));
		extensionsChanged(ctx);
		return { kind: "success", message: `Extension '${args.name}' removed` };
	},
);

/** The profile a `set-endpoint`/`unset-endpoint` changes: `--profile`, else the active one. */
function endpointProfile(ctx: CommandContext): string {
	const profile = ctx.profile ?? c8ctl.activeProfile;
	if (profile === undefined) {
		throw new C8ctlError(
			"invalid-input",
			"Name the profile to change with --profile <name>, or run 'c8ctl use profile <name>'.",
			{ field: "profile" },
		);
	}
	return profile;
}

/**
 * Parse repeatable `--header "Name: value"` flags with the shared profile
 * parser: names match case-insensitively (last wins), and errors never echo
 * the raw value, which may be a secret.
 */
function parseHeaders(values: readonly string[]): Record<string, string> {
	try {
		return parseHeaderFlags([...values]);
	} catch (error) {
		throw new C8ctlError(
			"invalid-input",
			error instanceof Error ? error.message : String(error),
			{ field: "header" },
		);
	}
}

export const extensionSetEndpointCommand = defineCommand(
	"extension",
	"set-endpoint",
	async (ctx, flags, args) => {
		const profile = endpointProfile(ctx);
		const auth = {
			...(flags.clientId !== undefined && { clientId: flags.clientId }),
			...(flags.clientSecret !== undefined && {
				clientSecret: flags.clientSecret,
			}),
			...(flags.audience !== undefined && { audience: flags.audience }),
			...(flags.oAuthUrl !== undefined && { oAuthUrl: flags.oAuthUrl }),
			...(flags.scope !== undefined && { scope: flags.scope }),
			...(flags.username !== undefined && { username: flags.username }),
			...(flags.password !== undefined && { password: flags.password }),
			...(flags.header !== undefined &&
				flags.header.length > 0 && { headers: parseHeaders(flags.header) }),
			...(flags["no-auth"] && { authStrategy: "NONE" as const }),
		};
		const hasAuth = Object.keys(auth).length > 0;
		if (ctx.isDryRun) {
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: "extension set-endpoint",
					name: args.name,
					profile,
					...(flags["base-url"] !== undefined && {
						baseUrl: redactRequestUrl(flags["base-url"]),
					}),
					ownAuth: hasAuth,
				},
			};
		}
		await setExtensionEndpoint(
			{
				profile,
				name: args.name,
				...(flags["base-url"] !== undefined && {
					baseUrl: flags["base-url"],
				}),
				...(hasAuth && { auth }),
			},
			serviceContext(ctx.logger),
		);
		const shownBaseUrl =
			flags["base-url"] === undefined
				? "its default endpoint"
				: redactRequestUrl(sanitizeTerminalText(flags["base-url"]));
		return {
			kind: "success",
			message: `Profile '${profile}' now reaches extension '${args.name}' at ${shownBaseUrl}${hasAuth ? " with its own credentials" : ""}`,
		};
	},
);

export const extensionUnsetEndpointCommand = defineCommand(
	"extension",
	"unset-endpoint",
	async (ctx, _flags, args) => {
		const profile = endpointProfile(ctx);
		if (ctx.isDryRun) {
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: "extension unset-endpoint",
					name: args.name,
					profile,
				},
			};
		}
		const { removed } = await unsetExtensionEndpoint(
			{ profile, name: args.name },
			serviceContext(ctx.logger),
		);
		return removed
			? {
					kind: "success",
					message: `Profile '${profile}' no longer has its own endpoint for extension '${args.name}'`,
				}
			: {
					kind: "info",
					message: `Profile '${profile}' has no endpoint for extension '${args.name}'`,
				};
	},
);

/**
 * Run `c8ctl <extension> <resource> <verb> …`. `words` are the tokens after
 * the extension name; `flags` the parsed flags (`--body`, query flags,
 * globals).
 *
 * The profile a call uses (`resolveExtensionCall`): the selected profile
 * (`--profile`, else the active one) when it has an endpoint entry for the
 * extension; otherwise, for a profile-relative extension, the selected
 * profile, else the one it was added with; for a URL or file extension,
 * `--profile`, else the one it was added with.
 */
export async function runExtensionCommand(
	extension: InstalledExtension,
	ctx: CommandContext,
	words: readonly string[],
	flags: Readonly<Record<string, unknown>>,
): Promise<void> {
	const name = extension.manifest.name;
	const operator = flags.operator === true;
	if (flags.help === true) {
		showExtensionHelp(ctx.logger, extension, { words, operator });
		return;
	}
	const svc = serviceContext(ctx.logger);
	let profile: string | undefined;
	let profileEndpoint = false;
	try {
		({ profile, profileEndpoint } = resolveExtensionCall(
			{
				extension,
				...(ctx.profile !== undefined && { profile: ctx.profile }),
				...(c8ctl.activeProfile !== undefined && {
					activeProfile: c8ctl.activeProfile,
				}),
			},
			svc,
		));
	} catch (error) {
		handleCommandError(ctx.logger ?? getLogger(), `Failed to ${name}`, error);
		return;
	}
	const call = (command: ApiCommand, parts: ApiInputParts) => ({
		extension,
		operation: command.operationId,
		method: command.method,
		path: command.path,
		input: parts.params,
		query: parts.query,
		...(parts.body !== undefined && { body: parts.body }),
		...(profile !== undefined && { profile }),
		profileEndpoint,
	});
	try {
		if (!operator) {
			// An operator-audience operation needs the deliberate opt-in its
			// spec asks for, as in d8ctl. Not authorization: the server still
			// decides.
			const match = extensionCatalog(extension, { operator: true }).find(words);
			if (match?.command.audience === "operator") {
				throw new C8ctlError(
					"invalid-input",
					`'c8ctl ${name} ${match.command.command.join(" ")}' is an operator command; pass --operator to run it.`,
					{ field: "operator" },
				);
			}
		}
		const result: CommandResult | undefined = await runApiCommand(
			name,
			{
				catalog: extensionCatalog(extension, { operator: true }),
				showHelp: (logger, options) =>
					showExtensionHelp(logger, extension, { ...options, operator }),
				// The preview is shown, not sent: mask secrets in its URL.
				preview: (_ctx, command, _input, parts) => {
					const req = callExtensionOperationRequest(call(command, parts), svc);
					const { auth } = extensionOperationRequest(call(command, parts), svc);
					return {
						...req,
						url: displayRequestUrl(req.url),
						// An extension can have another host than its profile.
						loginTarget: loginTargetOf({
							baseUrl: new URL(req.url).origin,
							userLogin: auth?.userLogin,
						}),
					};
				},
				send: (_ctx, command, _input, parts) =>
					callExtensionOperation(call(command, parts), svc),
			},
			ctx,
			words,
			flags,
		);
		if (result) await renderCommandResult(result, ctx);
	} catch (error) {
		handleCommandError(ctx.logger ?? getLogger(), `Failed to ${name}`, error);
	}
}
