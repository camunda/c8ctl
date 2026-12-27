import { type Logger, redactRequestUrl } from "../../../core/index.ts";
import type { InstalledExtension } from "../../../services/index.ts";
import {
	type ApiCatalog,
	type ApiCommand,
	type ApiParamDoc,
	type ApiSchemaField,
	bodyFieldDisplay,
	bodyFieldVersionsForDisplay,
	bodyFlagValueHint,
	type CatalogOrigin,
	clusterApiCatalog,
	consoleApiCatalog,
	consoleSecretCommands,
	consoleSecretFields,
	describeCatalogOrigin,
	escapePointer,
	hubApiCatalog,
	isRefreshableApiCatalog,
	isVersionNewer,
	positionalLabels,
	sanitizeTerminalText,
	variadicBodyFlag,
} from "../../../utils/index.ts";
import {
	extensionCatalog,
	findInstalledExtension,
	installedExtensions,
} from "../../extensions.ts";
import { jsonHelpCommand } from "../help-levels.ts";
import { addedInLine, sinceText } from "./version.ts";

// ─── Generated API commands (cluster-api, hub) ───────────────────────────────

/** How the help of one generated API namespace is titled. */
interface ApiHelpText {
	/** e.g. "Call any Orchestration Cluster API operation". */
	readonly title: string;
	/** Where the commands come from (default "the SDK"). */
	readonly generatedFrom?: string;
	/** Extra explanation lines after the standard generated-commands text. */
	readonly notes?: readonly string[];
	/** Extra lines of one command's details (e.g. a flag only it takes). */
	readonly detailNotes?: (command: ApiCommand) => readonly string[];
}

/** A catalogue that may have been refreshed (`c8ctl <namespace> refresh`). */
function refreshInfo(catalog: ApiCatalog):
	| {
			origin: CatalogOrigin;
			/** Operation IDs the installed SDK does not know. */
			notInSdk: ReadonlySet<string>;
	  }
	| undefined {
	if (!isRefreshableApiCatalog(catalog)) return undefined;
	const refreshable = catalog;
	const origin = refreshable.origin();
	if (origin.kind !== "refreshed") return { origin, notInSdk: new Set() };
	const sdkIds = new Set(
		refreshable
			.sdk()
			.commands()
			.map((c) => c.operationId),
	);
	return {
		origin,
		notInSdk: new Set(
			refreshable
				.commands()
				.map((c) => c.operationId)
				.filter((id) => !sdkIds.has(id)),
		),
	};
}

function catalogJson(origin: CatalogOrigin) {
	if (origin.kind === "sdk") {
		return {
			source: "sdk" as const,
			...(origin.warning && { warning: origin.warning }),
		};
	}
	const m = origin.manifest;
	return {
		source: "refreshed" as const,
		from: m.source,
		fetchedAt: m.fetchedAt,
		specHash: m.specHash,
		sdk: m.sdk,
	};
}

/**
 * One command's catalog entry. `fieldVersions` adds the versions of its body
 * fields by dotted path (`bodyFieldsAddedInVersion`); the resource level
 * leaves them out to stay small, and an operation's detail lists them per
 * body field and nested ones in `nestedBodyFieldsAddedInVersion`.
 */
export function apiEntryJson(
	catalog: ApiCatalog,
	c: ApiCommand,
	{ fieldVersions = false }: { fieldVersions?: boolean } = {},
) {
	return {
		command: [catalog.namespace, ...c.command].join(" "),
		aliases: c.aliases.map((a) => [catalog.namespace, ...a].join(" ")),
		operationId: c.operationId,
		method: c.method,
		path: c.path,
		summary: c.summary,
		positionals: c.positionals,
		...(c.variadic && { variadic: true }),
		flags: [
			...c.queryFlags.map((q) => {
				const added = c.params.find(
					(p) => p.name === q.param && p.in === "query",
				)?.addedInVersion;
				return {
					name: q.flag,
					queryParam: q.param,
					required: q.required,
					...(added && { addedInVersion: added }),
				};
			}),
			...(c.hasBody
				? [{ name: "body", required: false, multipart: c.multipart }]
				: []),
			...c.fileFields.map((f) => ({
				name: f.flag,
				required: true,
				multiple: f.multiple,
				bodyField: f.name,
			})),
			...(catalog.namespace === "console" &&
			consoleSecretFields(c.clientMethod).length > 0
				? [
						{
							name: "secret-file",
							required: true,
							requiredFor: "live calls (not --dry-run)",
							secretFields: consoleSecretFields(c.clientMethod),
						},
					]
				: []),
		],
		audience: c.audience,
		...(c.addedInVersion && { addedInVersion: c.addedInVersion }),
		...(fieldVersions &&
			c.bodyFieldVersions && {
				bodyFieldsAddedInVersion: bodyFieldVersionsForDisplay(
					c.bodyFieldVersions,
				),
			}),
	};
}

/**
 * The body field versions `bodyFields` cannot show: nested fields (and any
 * top-level field without a flag), as `nestedBodyFieldsAddedInVersion`.
 * A field no newer than its parent (or its operation) is left out.
 */
function nestedFieldPointers(c: ApiCommand): [string, string][] {
	const versions = c.bodyFieldVersions ?? {};
	const shown = new Set(
		c.bodyFlags
			.filter((f) => f.addedInVersion)
			.map((f) => `/${escapePointer(f.field)}`),
	);
	// The version a field inherits: its nearest versioned parent's, else the
	// operation's. A field no newer than that says nothing new.
	const inherited = (path: string): string | undefined => {
		for (
			let i = path.lastIndexOf("/");
			i > 0;
			i = path.lastIndexOf("/", i - 1)
		) {
			const v = versions[path.slice(0, i)];
			if (v) return v;
		}
		return c.addedInVersion;
	};
	const rest = Object.entries(versions).filter(([path, v]) => {
		if (shown.has(path)) return false;
		const floor = inherited(path);
		return !floor || isVersionNewer(v, floor) !== false;
	});
	return rest;
}

/** `nestedFieldPointers` for JSON help, keyed by the displayed path. */
function nestedFieldVersions(c: ApiCommand) {
	const rest = nestedFieldPointers(c);
	return rest.length > 0
		? {
				nestedBodyFieldsAddedInVersion: bodyFieldVersionsForDisplay(
					Object.fromEntries(rest),
				),
			}
		: {};
}

/** A positional's parameter: a path parameter, else a query parameter it binds. */
function positionalDoc(c: ApiCommand, name: string) {
	return (
		c.params.find((p) => p.name === name && p.in === "path") ??
		c.params.find((p) => p.name === name && p.in === "query")
	);
}

/** The query flags not already bound to a positional. */
function queryFlagsOf(c: ApiCommand) {
	return c.queryFlags.filter(
		(q) =>
			!c.positionals.includes(q.param) ||
			positionalDoc(c, q.param)?.in === "path",
	);
}

/** The full operation detail for `--help --json` on one command. */
export function apiDetailJson(c: ApiCommand) {
	return {
		parameters: c.positionals
			.map((name) => {
				const doc = positionalDoc(c, name);
				return {
					name,
					in: doc?.in ?? "path",
					required: true,
					...docFields(doc),
				};
			})
			.concat(
				queryFlagsOf(c).map((q) => {
					const doc = c.params.find(
						(p) => p.name === q.param && p.in === "query",
					);
					return {
						name: q.param,
						in: "query",
						flag: q.flag,
						required: q.required,
						...docFields(doc),
					};
				}),
			),
		bodyFields: c.bodyFlags.map((f) => ({
			name: f.field,
			flag: f.flag,
			type: f.type,
			required: f.required,
			json: f.json,
			...(f.description && { description: f.description }),
			...(f.addedInVersion && { addedInVersion: f.addedInVersion }),
		})),
		...nestedFieldVersions(c),
		...(c.response && { response: c.response }),
		bodyPrecedence: "--body wins over body field flags on conflict",
		fields:
			"--fields=a,b.c selects response fields; dotted paths keep nesting and apply to each element of an array",
	};
}

function docFields(doc: ApiParamDoc | undefined) {
	return {
		...(doc?.type && { type: doc.type }),
		...(doc?.description && { description: doc.description }),
		...(doc?.example !== undefined && { example: doc.example }),
		...(doc?.addedInVersion && { addedInVersion: doc.addedInVersion }),
	};
}

function exampleText(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** The lines of a schema field tree, indented by depth. */
function fieldTreeLines(
	catalog: ApiCatalog,
	fields: readonly ApiSchemaField[],
	indent: string,
): string[] {
	return fields.flatMap((f) => [
		`${indent}${f.name}${f.required ? "*" : ""}  ${f.type}${sinceText(catalog, f.addedInVersion)}${f.description ? `  ${firstLine(f.description)}` : ""}`,
		...(f.fields ? fieldTreeLines(catalog, f.fields, `${indent}  `) : []),
	]);
}

/** The versions `--help` lists under body field `field`, by dotted path. */
function nestedVersionsOf(c: ApiCommand, field: string): [string, string][] {
	const prefix = `/${escapePointer(field)}/`;
	return nestedFieldPointers(c)
		.filter(([path]) => path.startsWith(prefix))
		.map(([path, v]) => [bodyFieldDisplay(path), v]);
}

function firstLine(text: string): string {
	return text.split("\n")[0]?.trim() ?? "";
}

function apiDetail(catalog: ApiCatalog, c: ApiCommand): string[] {
	const lines = [
		`c8ctl ${catalog.usage(c)}`,
		"",
		`  ${c.summary || c.operationId}`,
		`  ${c.method} ${c.path}  (operation ${c.operationId})`,
	];
	if (c.addedInVersion)
		lines.push(`  ${addedInLine(catalog, c.addedInVersion)}`);
	if (c.audience === "operator") lines.push("  Operator command");
	for (const alias of c.aliases) {
		lines.push(`  Alias: c8ctl ${catalog.namespace} ${alias.join(" ")}`);
	}
	if (c.description) {
		lines.push(
			"",
			...c.description
				.trim()
				.split("\n")
				.map((l) => `  ${l}`),
		);
	}
	const altFlag = variadicBodyFlag(c);
	const params = [
		...c.positionals.map((name, i) => ({
			label: positionalLabels(c)[i],
			doc: positionalDoc(c, name),
			requiredText:
				altFlag !== undefined && i === c.positionals.length - 1
					? ` (required unless --${altFlag} is given)`
					: " (required)",
		})),
		...queryFlagsOf(c).map((q) => ({
			label: `--${q.flag}`,
			doc: c.params.find((p) => p.name === q.param && p.in === "query"),
			requiredText: q.required ? " (required)" : "",
		})),
	];
	if (params.length > 0) {
		lines.push("", "  Parameters:");
		for (const p of params) {
			lines.push(
				`    ${p.label}${p.requiredText}${p.doc?.type ? `  ${p.doc.type}` : ""}${sinceText(catalog, p.doc?.addedInVersion)}${p.doc?.description ? `  ${firstLine(p.doc.description)}` : ""}`,
			);
			if (p.doc?.example !== undefined) {
				lines.push(`        Example: ${exampleText(p.doc.example)}`);
			}
		}
	}
	if (c.bodyFlags.length > 0) {
		lines.push(
			"",
			"  Body fields (merged into the request body; --body wins on conflict):",
		);
		for (const f of c.bodyFlags) {
			lines.push(
				`    --${f.flag} <${bodyFlagValueHint(f)}>${f.flag === altFlag ? ` (or ${positionalLabels(c).at(-1)})` : f.required ? " (required)" : ""}  ${f.type}${sinceText(catalog, f.addedInVersion)}${f.description ? `  ${firstLine(f.description)}` : ""}`,
			);
			for (const [path, version] of nestedVersionsOf(c, f.field)) {
				lines.push(`        ${path}${sinceText(catalog, version)}`);
			}
		}
	}
	if (c.hasBody) {
		lines.push("", "  --body <json|@file>: the request body as a JSON object.");
	}
	for (const f of c.fileFields) {
		lines.push(
			f.multiple
				? `  --${f.flag} <path>: a file to upload as '${f.name}'; repeat for several files.`
				: `  --${f.flag} <path>: the file to upload as '${f.name}'.`,
		);
	}
	if (c.response) {
		lines.push("", `  Response (${c.response.type}; * = required):`);
		if (c.response.fields)
			lines.push(...fieldTreeLines(catalog, c.response.fields, "    "));
	}
	lines.push(
		"",
		"  --fields=a,b.c selects response fields; dotted paths keep nesting and",
		"  apply to each element of an array (e.g. --fields=items.key keeps 'page').",
	);
	return lines;
}

/**
 * Help for a generated API namespace: the command list, one command's
 * details, or (with `json`, or in JSON output mode) the catalog for agents.
 */
export function showApiHelp(
	logger: Logger,
	catalog: ApiCatalog,
	text: ApiHelpText,
	{
		words = [],
		json = false,
		linkFlags = [],
	}: {
		words?: readonly string[];
		json?: boolean;
		/** Flags the `next` links keep (e.g. `--operator`), so following them sees the same catalog. */
		linkFlags?: readonly string[];
	} = {},
): void {
	const ns = catalog.namespace;
	const link = (w: readonly string[]) =>
		[jsonHelpCommand(w), ...linkFlags].join(" ");
	const refreshed = refreshInfo(catalog);
	const match = words.length > 0 ? catalog.find(words) : undefined;
	const commands = match
		? [match.command]
		: words.length > 0
			? catalog.commandsFor(words[0])
			: catalog.commands();
	if (json || logger.mode === "json") {
		// The level below: a namespace's resources, a resource's operations;
		// an operation is a leaf (#1194).
		const next = match
			? []
			: words.length > 0
				? commands.map((c) => link([ns, ...c.command]))
				: [...new Set(commands.map((c) => c.command[0]))].map((resource) =>
						link([ns, resource]),
					);
		logger.json({
			level: match ? "operation" : words.length > 0 ? "resource" : "verb",
			command: ["c8ctl", ns, ...(match ? match.command.command : words)].join(
				" ",
			),
			usage: match
				? `c8ctl ${catalog.usage(match.command)}`
				: words.length > 0
					? `c8ctl ${ns} ${words[0]} <operation> [flags]`
					: `c8ctl ${ns} <resource> <operation> [flags]`,
			description: match
				? (match.command.summary ?? "")
				: `${ns} API commands${words.length > 0 ? ` for ${words[0]}` : ""}`,
			namespace: ns,
			next,
			...(refreshed && { catalog: catalogJson(refreshed.origin) }),
			...(words.length > 0 && !match && { resource: words[0] }),
			commands: commands.map((c) => ({
				...apiEntryJson(catalog, c, { fieldVersions: words.length === 0 }),
				...(match && apiDetailJson(c)),
				...(refreshed?.notInSdk.has(c.operationId) && { inSdk: false }),
			})),
			...(words.length === 0 && {
				excluded: catalog.exclusions().map((e) => e.operationId),
			}),
			...(words.length === 0 && text.notes && { notes: text.notes }),
		});
		return;
	}
	if (refreshed?.origin.kind === "sdk" && refreshed.origin.warning) {
		logger.warn(refreshed.origin.warning);
	}
	if (match) {
		const lines = [
			...apiDetail(catalog, match.command),
			...(text.detailNotes?.(match.command) ?? []),
		];
		if (refreshed?.notInSdk.has(match.command.operationId)) {
			lines.push(
				"",
				"  From the refreshed catalog: the installed SDK does not know this",
				"  operation, so c8ctl sends it as a plain HTTP request.",
			);
		}
		console.log(sanitizeTerminalText(`\n${lines.join("\n")}`));
		return;
	}
	const width =
		Math.max(...commands.map((c) => c.command.join(" ").length)) + 2;
	if (words.length > 0) {
		if (commands.length === 0) {
			console.log(
				`\nNo ${ns} commands for '${words.join(" ")}'. Run 'c8ctl ${ns} --help' for the list.`,
			);
			return;
		}
		const resourceLines = [
			`c8ctl ${ns} ${words[0]} - ${commands.length} command${commands.length === 1 ? "" : "s"}`,
			"",
			...commands.flatMap((c) => [
				`  ${c.command.join(" ").padEnd(width)}${c.summary}${c.audience === "operator" ? " [operator]" : ""}${refreshed?.notInSdk.has(c.operationId) ? " (new)" : ""}`,
				`  ${"".padEnd(width)}${c.method} ${c.path}${c.addedInVersion ? `  (${addedInLine(catalog, c.addedInVersion)})` : ""}`,
			]),
			"",
			`Details: c8ctl ${ns} <resource> <verb> --help`,
		];
		console.log(sanitizeTerminalText(`\n${resourceLines.join("\n")}`));
		return;
	}
	const lines = [
		`c8ctl ${ns} - ${text.title}`,
		"",
		`Usage: c8ctl ${ns} <resource> <verb> [positionals] [flags]`,
		"",
		`Commands are generated from ${text.generatedFrom ?? "the SDK"}. Path parameters are positionals,`,
		"query parameters are flags, and --body takes the request body as JSON",
		"(or @file). Output is JSON. --dry-run previews the request.",
		...(text.notes ? ["", ...text.notes] : []),
		...(refreshed
			? [
					"",
					`Catalog: ${describeCatalogOrigin(refreshed.origin)}.`,
					refreshed.origin.kind === "refreshed"
						? `Operations marked (new) are not in the installed SDK. Restore the SDK catalog: c8ctl ${ns} refresh --reset`
						: `Pick up operations of a newer API spec: c8ctl ${ns} refresh${ns === "hub" ? " --spec <file|url>" : " [--ref <git ref>]"}`,
				]
			: []),
		"",
		"Commands:",
		...commands.map(
			(c) =>
				`  ${c.command.join(" ").padEnd(width)}${c.summary}${c.audience === "operator" ? " [operator]" : ""}${refreshed?.notInSdk.has(c.operationId) ? " (new)" : ""}`,
		),
		"",
		`Details: c8ctl ${ns} <resource> <verb> --help`,
		`Catalog for agents: c8ctl ${ns} catalog (JSON)`,
	];
	console.log(sanitizeTerminalText(`\n${lines.join("\n")}`));
}

/** Help for `c8ctl cluster-api` (see `showApiHelp`). */
export function showClusterApiHelp(
	logger: Logger,
	options: { words?: readonly string[]; json?: boolean } = {},
): void {
	showApiHelp(
		logger,
		clusterApiCatalog,
		{ title: "Call any Orchestration Cluster API operation" },
		options,
	);
}

/** Help for `c8ctl hub` (see `showApiHelp`). */
export function showHubHelp(
	logger: Logger,
	options: { words?: readonly string[]; json?: boolean } = {},
): void {
	showApiHelp(
		logger,
		hubApiCatalog,
		{
			title: "Call any Camunda Hub Public API operation",
			notes: [
				"Hub is configured by environment variables: CAMUNDA_HUB_ADDRESS",
				"(SaaS: https://hub.camunda.io) and an organization API client. Paste",
				"the block from Console's Organization > API page:",
				"CAMUNDA_CONSOLE_CLIENT_ID, CAMUNDA_CONSOLE_CLIENT_SECRET,",
				"CAMUNDA_OAUTH_URL, CAMUNDA_CONSOLE_OAUTH_AUDIENCE. It is used in",
				"preference to CAMUNDA_CLIENT_ID/SECRET (with CAMUNDA_HUB_TOKEN_AUDIENCE),",
				"which cluster commands keep using. CAMUNDA_CONSOLE_BASE_URL is the",
				"Console API, not Hub. --verbose names the credential set used.",
			],
		},
		options,
	);
}

/** Help for `c8ctl console` (see `showApiHelp`). */
export function showConsoleHelp(
	logger: Logger,
	options: { words?: readonly string[]; json?: boolean } = {},
): void {
	showApiHelp(
		logger,
		consoleApiCatalog,
		{
			title: "Call any Camunda Console API operation",
			notes: [
				"Console is configured by environment variables only (no profile):",
				"CAMUNDA_CONSOLE_CLIENT_ID and CAMUNDA_CONSOLE_CLIENT_SECRET, a Console",
				"API client from Console > Organization > Administration API (token",
				"audience api.cloud.camunda.io). CAMUNDA_CONSOLE_BASE_URL overrides the",
				"Console API address (default https://api.cloud.camunda.io).",
				"",
				`${consoleSecretCommands().join(", ")} return a one-time secret:`,
				"they require --secret-file <path>, a new file that receives it (mode",
				"0600; on Windows the directory's permissions apply). The secret is",
				"never printed. --dry-run needs no --secret-file.",
				"--dry-run does not validate the input: the live call checks the body",
				"against the Console API schema first and may reject what it previewed.",
			],
			detailNotes: (c) => {
				const fields = consoleSecretFields(c.clientMethod);
				return fields.length === 0
					? []
					: [
							"",
							`  --secret-file <path> (required): the response's ${fields.join(", ")} is a`,
							"  one-time secret. c8ctl creates <path> (mode 0600; it must not exist)",
							"  before sending, writes the secret to it, and prints the response with",
							"  the secret redacted and the file named in 'secretFile'. On Windows",
							"  the file's permissions come from its directory.",
						];
			},
		},
		options,
	);
}

// ─── Runtime extensions ──────────────────────────────────────────────────────

/** Installed extensions that dispatch (a built-in or plugin command wins). */
export function reachableExtensions(): InstalledExtension[] {
	return installedExtensions().filter((e) =>
		findInstalledExtension(e.manifest.name),
	);
}

export function extensionDescription(extension: InstalledExtension): string {
	const n = extensionCatalog(extension).commands().length;
	return `Extension (${n} command${n === 1 ? "" : "s"}) from ${extension.manifest.spec}`;
}

/** Help for an extension namespace, `c8ctl <name>` (see `showApiHelp`). */
export function showExtensionHelp(
	logger: Logger,
	extension: InstalledExtension,
	options: {
		words?: readonly string[];
		json?: boolean;
		/** List operator-audience operations too (`--operator`). */
		operator?: boolean;
	} = {},
): void {
	const m = extension.manifest;
	const { operator, ...rest } = options;
	const hiddenOperator = operator
		? 0
		: extension.operations.filter((op) => op.cli?.audience === "operator")
				.length;
	showApiHelp(
		logger,
		extensionCatalog(extension, { operator }),
		{
			title: `Extension from ${m.spec}`,
			generatedFrom: "the extension's OpenAPI spec",
			notes: [
				m.source === "relative"
					? `API: ${redactRequestUrl(m.baseUrl || "/")} on the selected profile's host.`
					: `API: ${redactRequestUrl(m.baseUrl)}`,
				m.profile
					? `Auth: profile '${m.profile}' (override with --profile).`
					: "Auth: none (pass --profile <name> to use a profile's credentials).",
				`Refresh: c8ctl extension update ${m.name}`,
				...(hiddenOperator > 0
					? [
							`Operator commands: ${hiddenOperator} hidden; pass --operator to list and run them.`,
						]
					: []),
			],
		},
		{ ...rest, ...(operator && { linkFlags: ["--operator"] }) },
	);
}
