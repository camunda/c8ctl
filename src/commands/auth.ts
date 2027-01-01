/**
 * `c8ctl auth login [<url>]` and `c8ctl auth logout [<url>]`.
 *
 * The work is in the auth services (`src/services/auth.ts`); this file
 * opens the browser, asks what a service cannot decide (which profile,
 * which client, whether to trust an issuer) and renders.
 */

import {
	type C8ctlContext,
	C8ctlError,
	type C8ctlErrorCode,
	displayRequestUrl,
	isRecord,
	type Logger,
	SilentError,
} from "../core/index.ts";
import {
	type CommandContext,
	confirm,
	defineCommand,
	isInteractive,
	PromptCancelledError,
	type SelectOption,
	select,
} from "../framework/index.ts";
import {
	type AuthLoginInput,
	type AuthTarget,
	type AuthTargetInput,
	authLogin,
	authLogout,
	authLogoutAll,
	noProfileForUrl,
	resolveAuthTarget,
	trustAuthHost,
} from "../services/index.ts";
import { openUrl, sanitizeTerminalText } from "../utils/index.ts";

function serviceContext(logger: Logger): C8ctlContext {
	const say = (message: string) =>
		logger.info(message, { essential: true, stream: "stderr" });
	return {
		onProgress: (event) => {
			if (event.type === "warning") {
				logger.warn(sanitizeTerminalText(event.message));
			}
		},
		// Printed too: the browser may be on another machine, or not open.
		openUrl: (url) => {
			say(`Opening the browser to log in. If it does not open, visit:\n${url}`);
			openUrl(url);
		},
	};
}

/** Questions go to a person at a terminal who reads text output. */
const canAsk = (ctx: CommandContext) =>
	ctx.logger.mode === "text" && isInteractive();

async function choose(
	message: string,
	options: SelectOption<string>[],
): Promise<string> {
	const result = await select({ message, options });
	if (result.cancelled || !result.interactive) {
		throw new PromptCancelledError(`Cancelled: ${message}`);
	}
	return result.value;
}

/** The entries of `details[key]` with the named string fields. */
function detailItems(
	error: C8ctlError,
	key: string,
): Record<string, unknown>[] {
	const items = error.details?.[key];
	return Array.isArray(items) ? items.filter(isRecord) : [];
}

const text = (value: unknown) =>
	typeof value === "string" ? sanitizeTerminalText(value) : "";

/**
 * Answer a `multiple-profiles` error: ask for the profile, or fail with
 * how to name it.
 */
async function chooseProfile(
	ctx: CommandContext,
	error: C8ctlError,
): Promise<string> {
	if (!canAsk(ctx)) {
		throw new C8ctlError(
			error.code,
			`${error.message} Select one with --profile <name>.`,
			{ field: error.field, details: error.details, cause: error },
		);
	}
	return choose(
		"Which profile do you want to use?",
		detailItems(error, "profiles").map((p) => ({
			label: text(p.name),
			value: String(p.ref),
		})),
	);
}

async function chooseClient(
	ctx: CommandContext,
	error: C8ctlError,
): Promise<string> {
	const clients = detailItems(error, "clients");
	if (!canAsk(ctx)) {
		const ids = clients.map((c) => text(c.discoveryClientId)).join(", ");
		throw new C8ctlError(
			error.code,
			`The component offers several login clients: ${ids}. Select one with --client <id>.`,
			{ field: "client", details: error.details, cause: error },
		);
	}
	return choose(
		"Which login client do you want to use?",
		clients.map((c) => ({
			label: text(c.name) || text(c.discoveryClientId),
			description: text(c.issuer),
			value: String(c.discoveryClientId),
		})),
	);
}

/**
 * Ask whether to trust the exact issuer and host of a `host-not-allowed`
 * error, and save the answer. `--yes` does not answer this question: only a
 * person who saw the pair does.
 */
async function trustHost(
	ctx: CommandContext,
	error: C8ctlError,
	service: C8ctlContext,
): Promise<void> {
	const { issuer, host, canTrust } = error.details ?? {};
	if (
		canTrust !== true ||
		typeof issuer !== "string" ||
		typeof host !== "string" ||
		!canAsk(ctx)
	) {
		throw error;
	}
	for (const line of [
		"This component asks you to log in with an issuer that c8ctl does not know:",
		`  Issuer:    ${sanitizeTerminalText(issuer)}`,
		`  Component: ${sanitizeTerminalText(host)}`,
		"If you continue, this component receives your access tokens of this issuer.",
	]) {
		ctx.logger.info(line, { essential: true, stream: "stderr" });
	}
	const answer = await confirm({
		message: "Do you trust this issuer and this component?",
		defaultValue: false,
	});
	if (answer.cancelled || !answer.value) {
		throw new PromptCancelledError("Cancelled: the issuer is not trusted.");
	}
	await trustAuthHost({ issuer, host }, service);
}

/**
 * Say how to fix a directory that other users can write to. A umask of 0002,
 * the default of some Linux distributions, creates the data directory so.
 */
function withPermissionHint(error: C8ctlError): C8ctlError {
	const { reason, path } = error.details ?? {};
	if (reason !== "writable-by-others" || typeof path !== "string") return error;
	return new C8ctlError(
		error.code,
		`The login was not saved, because other users can write to ${path}. Remove their write access (chmod go-w), then log in again.`,
		{ details: error.details, cause: error },
	);
}

/** Log in, answering each question that a service error asks, once each. */
async function loginWithQuestions(
	ctx: CommandContext,
	first: AuthLoginInput,
	service: C8ctlContext,
) {
	let input = first;
	const asked = new Set<string>();
	for (;;) {
		try {
			return await authLogin(input, service);
		} catch (error) {
			if (!(error instanceof C8ctlError) || asked.has(error.code)) throw error;
			asked.add(error.code);
			switch (error.code) {
				case "multiple-profiles":
					input = { ...input, profile: await chooseProfile(ctx, error) };
					break;
				case "multiple-clients":
					input = {
						...input,
						discoveryClientId: await chooseClient(ctx, error),
					};
					break;
				case "host-not-allowed":
					await trustHost(ctx, error, service);
					break;
				case "insecure-url":
					throw new C8ctlError(
						error.code,
						`${error.message} Use https, or pass --insecure to allow http.`,
						{ details: error.details, cause: error },
					);
				case "auth-storage-failed":
					throw withPermissionHint(error);
				default:
					throw error;
			}
		}
	}
}

/** Resolve the target, asking when several profiles match. */
async function targetWithQuestions(
	ctx: CommandContext,
	input: AuthTargetInput,
	service: C8ctlContext,
): Promise<{ input: AuthTargetInput; target: AuthTarget }> {
	try {
		return { input, target: await resolveAuthTarget(input, service) };
	} catch (error) {
		if (!(error instanceof C8ctlError) || error.code !== "multiple-profiles") {
			throw error;
		}
		const chosen = { ...input, profile: await chooseProfile(ctx, error) };
		return { input: chosen, target: await resolveAuthTarget(chosen, service) };
	}
}

const nameOf = (target: AuthTarget) =>
	target.kind === "hub"
		? `Hub (${displayRequestUrl(target.url)})`
		: `profile '${target.profile}' (${displayRequestUrl(target.url)})`;

/** The port of `--port`; the service rejects a value that is not a number. */
const portOf = (value: string) =>
	/^\d+$/.test(value) ? Number(value) : Number.NaN;

export const authLoginCommand = defineCommand(
	"auth",
	"login",
	async (ctx, flags, args) => {
		const service = serviceContext(ctx.logger);
		const input: AuthLoginInput = {
			...(args.url !== undefined && { url: args.url }),
			...(ctx.profile !== undefined && { profile: ctx.profile }),
			...(flags.client !== undefined && { discoveryClientId: flags.client }),
			...(flags.insecure && { allowHttp: true }),
			...(flags.port !== undefined && { port: portOf(flags.port) }),
		};
		if (ctx.isDryRun) {
			const { target } = await targetWithQuestions(ctx, input, service);
			return {
				kind: "dryRun",
				info: { dryRun: true, command: "auth login", ...target },
			};
		}
		const result = await loginWithQuestions(ctx, input, service);
		if (result.create) {
			ctx.logger.success(`Profile '${result.profile}' created`);
		}
		const user = result.identity.username ?? result.identity.subject;
		return {
			kind: "success",
			message: `Logged in to ${nameOf(result)} as ${sanitizeTerminalText(user)}`,
		};
	},
);

export const authLogoutCommand = defineCommand(
	"auth",
	"logout",
	async (ctx, _flags, args) => {
		const service = serviceContext(ctx.logger);
		if (args.url === undefined && ctx.profile === undefined) {
			if (ctx.isDryRun) {
				return {
					kind: "dryRun",
					info: { dryRun: true, command: "auth logout", all: true },
				};
			}
			return logoutAll(ctx, service);
		}
		const { input, target } = await targetWithQuestions(
			ctx,
			{
				...(args.url !== undefined && { url: args.url }),
				...(ctx.profile !== undefined && { profile: ctx.profile }),
			},
			service,
		);
		if (ctx.isDryRun) {
			// The service would resolve the target again and could then find a
			// profile that another process just saved.
			if (target.create) throw noProfileForUrl(target.url);
			return {
				kind: "dryRun",
				info: { dryRun: true, command: "auth logout", ...target },
			};
		}
		const result = await authLogout(input, service);
		return result.status === "logged-out"
			? { kind: "success", message: `Logged out of ${nameOf(result)}` }
			: { kind: "info", message: `Not logged in to ${nameOf(result)}` };
	},
);

async function logoutAll(ctx: CommandContext, service: C8ctlContext) {
	const { entries } = await authLogoutAll({}, service);
	const done = entries.filter((e) => e.status === "logged-out").length;
	let failed = 0;
	for (const entry of entries) {
		if (entry.status === "logged-out") continue;
		failed++;
		const [message, code]: [string, C8ctlErrorCode] =
			entry.status === "failed"
				? [`A login was not removed: ${entry.error.message}`, entry.error.code]
				: [
						`The login file ${entry.fileHash}.json in the auth directory cannot be read, so it was kept. Delete it to remove the login.`,
						"auth-storage-failed",
					];
		ctx.logger.error(message, undefined, { code });
	}
	if (failed > 0) {
		throw new SilentError(`${failed} logins were not removed`);
	}
	return done === 0
		? { kind: "info" as const, message: "There are no logins" }
		: {
				kind: "success" as const,
				message: `Logged out of ${done} ${done === 1 ? "login" : "logins"}`,
			};
}
