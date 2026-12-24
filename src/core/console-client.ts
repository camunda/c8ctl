/**
 * The Camunda Console API client, and the mapping of its failures to the
 * error contract (`C8ctlError`).
 *
 * Configuration is the `@camunda8/console-api` client's own, read from the
 * environment only (there is no profile section for Console):
 * `CAMUNDA_CONSOLE_CLIENT_ID` and `CAMUNDA_CONSOLE_CLIENT_SECRET` (a Console
 * API client), `CAMUNDA_CONSOLE_BASE_URL` (default
 * `https://api.cloud.camunda.io`), `CAMUNDA_CONSOLE_OAUTH_AUDIENCE` (default
 * `api.cloud.camunda.io`) and `CAMUNDA_CONSOLE_OAUTH_URL` /
 * `CAMUNDA_OAUTH_URL`.
 *
 * Console responses can carry connector secret values, so no error built
 * here keeps the response body or the SDK error as its cause.
 */

import type {
	ConsoleClient,
	createConsoleClient as createConsoleClientFn,
} from "@camunda8/console-api";
import { C8ctlError, isC8ctlError } from "./c8ctl-error.ts";
import type { SdkLogLevel } from "./client.ts";
import { type C8ctlContext, cancelledError } from "./context.ts";
import { isRecord } from "./logger.ts";
import { redactText } from "./redact.ts";

export type { ConsoleClient };

/** The Console API address when `CAMUNDA_CONSOLE_BASE_URL` is not set. */
export const DEFAULT_CONSOLE_BASE_URL = "https://api.cloud.camunda.io";

/**
 * The Console SDK's client factory. Loaded on first use
 * (`loadConsoleSdk()`), so a run that never talks to Console never
 * evaluates the Console SDK.
 */
let consoleClientFactory: typeof createConsoleClientFn | undefined;

/** Register the Console SDK's client factory (tests may register a fake). */
export function registerConsoleSdk(
	factory: typeof createConsoleClientFn,
): void {
	consoleClientFactory = factory;
}

/** Load the Console SDK's client factory, once. */
export async function loadConsoleSdk(): Promise<void> {
	if (consoleClientFactory) return;
	const sdk = await import("@camunda8/console-api");
	consoleClientFactory ??= sdk.createConsoleClient;
}

export interface ConsoleClientOptions {
	/** The environment the client reads its `CAMUNDA_CONSOLE_*` configuration from. */
	readonly env: Readonly<Record<string, string | undefined>>;
	/** The fetch implementation (default: the global `fetch`). */
	readonly fetch?: typeof fetch;
	/** SDK log level; overrides `CAMUNDA_SDK_LOG_LEVEL` from `env`. */
	readonly logLevel?: SdkLogLevel;
}

/** SDK diagnostics go to stderr so they never corrupt `--json` stdout. */
function stderrLogger(rawLevel: string) {
	// The SDK accepts any case (e.g. `Silent`); normalise before filtering.
	const level = rawLevel.trim().toLowerCase();
	const log =
		(name: string) =>
		(message: string): void => {
			process.stderr.write(`[console-api] ${name}: ${redactText(message)}\n`);
		};
	const order = ["silly", "trace", "debug", "info", "warn", "error"];
	const min = order.indexOf(level);
	const at = (name: string) =>
		level === "silent" || (min >= 0 && order.indexOf(name) < min)
			? () => {}
			: log(name);
	return {
		error: at("error"),
		warn: at("warn"),
		info: at("info"),
		debug: at("debug"),
		trace: at("trace"),
		silly: at("silly"),
	};
}

/** Create a Console client from the given environment. */
export function createConsoleApiClient({
	env,
	fetch: baseFetch,
	logLevel,
}: ConsoleClientOptions): ConsoleClient {
	if (!consoleClientFactory) {
		throw new Error(
			"The Console SDK is not loaded: await loadConsoleSdk() first",
		);
	}
	const effectiveEnv: Record<string, string | undefined> = logLevel
		? { ...env, CAMUNDA_SDK_LOG_LEVEL: logLevel }
		: { ...env };
	// One resolver for the preview and the live request.
	effectiveEnv.CAMUNDA_CONSOLE_BASE_URL = consoleBaseUrl(env);
	return consoleClientFactory({
		env: effectiveEnv,
		logger: stderrLogger(effectiveEnv.CAMUNDA_SDK_LOG_LEVEL ?? "error"),
		...(baseFetch && { fetch: baseFetch }),
	});
}

/**
 * The Console API address requests go to: `CAMUNDA_CONSOLE_BASE_URL`
 * trimmed and without trailing slashes, else (unset or empty) the SaaS
 * Console API. Both the preview and the live client use it. Needs no
 * credentials, so `--dry-run` previews without them.
 *
 * @throws {C8ctlError} `invalid-connection` for an override that is only
 *   whitespace or slashes.
 */
export function consoleBaseUrl(
	env: Readonly<Record<string, string | undefined>>,
): string {
	const configured = env.CAMUNDA_CONSOLE_BASE_URL;
	if (configured === undefined || configured === "") {
		return DEFAULT_CONSOLE_BASE_URL;
	}
	// A linear scan, not /\/+$/: that regex is polynomial on long slash runs.
	let normalized = configured.trim();
	let end = normalized.length;
	while (end > 0 && normalized[end - 1] === "/") end--;
	normalized = normalized.slice(0, end);
	if (!normalized) {
		throw new C8ctlError(
			"invalid-connection",
			"CAMUNDA_CONSOLE_BASE_URL is set but empty: unset it to use the SaaS Console API, or set it to the Console API address.",
			{ field: "CAMUNDA_CONSOLE_BASE_URL" },
		);
	}
	// The SDK appends the operation path before parsing the URL, so an
	// address without a scheme or host would let part of that path become
	// the host and receive the bearer token. Require an absolute HTTP(S) URL.
	let parsed: URL | undefined;
	try {
		parsed = new URL(normalized);
	} catch {
		parsed = undefined;
	}
	if (
		!parsed ||
		(parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
		!parsed.hostname ||
		!/^https?:\/\/[^/?#]/i.test(normalized)
	) {
		throw new C8ctlError(
			"invalid-connection",
			"CAMUNDA_CONSOLE_BASE_URL must be an absolute http(s) URL with a host, e.g. https://api.cloud.camunda.io.",
			{ field: "CAMUNDA_CONSOLE_BASE_URL" },
		);
	}
	// The SDK appends the operation path to the base string, so a query or
	// fragment would swallow it (`/proxy?x` + `/clusters`). Path prefixes stay.
	if (normalized.includes("?") || normalized.includes("#")) {
		throw new C8ctlError(
			"invalid-connection",
			"CAMUNDA_CONSOLE_BASE_URL must not contain a query (?) or fragment (#); a path prefix such as https://proxy.example.com/console is supported.",
			{ field: "CAMUNDA_CONSOLE_BASE_URL" },
		);
	}
	return normalized;
}

/** What to set so Console gets an API client token. */
export const CONSOLE_CREDENTIALS_HINT =
	"Set CAMUNDA_CONSOLE_CLIENT_ID and CAMUNDA_CONSOLE_CLIENT_SECRET to a Console API client (Console > Organization > Administration API); the token audience is api.cloud.camunda.io (CAMUNDA_CONSOLE_OAUTH_AUDIENCE).";

function sdkErrorName(error: unknown): string | undefined {
	if (!(error instanceof Error)) return undefined;
	return error.name;
}

function statusOf(error: unknown): number | undefined {
	if (!isRecord(error)) return undefined;
	return typeof error.status === "number" ? error.status : undefined;
}

/**
 * The problem of an SDK HTTP error: its status only. The response's
 * `title`/`detail` can echo a plain connector secret that pattern-based
 * redaction cannot recognise, so none of the response text is kept.
 */
function problemFields(error: unknown) {
	const status = statusOf(error);
	return status === undefined ? undefined : { status };
}

/**
 * A `C8ctlError` for a failed Console request. It never keeps the SDK
 * error, the response body or the request: a Console response can carry
 * secret values.
 */
export function classifyConsoleError(
	error: unknown,
	method?: string,
): C8ctlError {
	if (isC8ctlError(error)) return error;
	// A write whose answer was lost (dropped connection, 500/502/503/504:
	// Console can fail with 500 after applying a rotation) or
	// could not be read (a response the SDK rejects) may have
	// been applied: never report it as a connection failure.
	const isWrite = method !== undefined && method.toUpperCase() !== "GET";
	const lostStatus = statusOf(error);
	if (
		isWrite &&
		(sdkErrorName(error) === "NetworkSdkError" ||
			(sdkErrorName(error) === "HttpSdkError" &&
				(lostStatus === 500 ||
					lostStatus === 502 ||
					lostStatus === 503 ||
					lostStatus === 504)) ||
			(sdkErrorName(error) === "ValidationSdkError" &&
				isRecord(error) &&
				error.side === "response"))
	) {
		return new C8ctlError(
			"outcome-unknown",
			`The Console request was sent but its answer was lost${lostStatus === undefined ? "" : ` (HTTP ${lostStatus})`}: it may have been applied. Check its result before retrying.`,
			lostStatus === undefined ? {} : { problem: { status: lostStatus } },
		);
	}
	const message = error instanceof Error ? error.message : String(error);
	switch (sdkErrorName(error)) {
		case "AuthSdkError": {
			const status = statusOf(error);
			if (status !== 400 && status !== 401 && status !== 403) {
				return new C8ctlError(
					"connection-failed",
					status === undefined
						? "Cannot reach the OAuth token endpoint to authenticate with Console. Check CAMUNDA_CONSOLE_OAUTH_URL (or CAMUNDA_OAUTH_URL)."
						: `The OAuth token endpoint failed (HTTP ${status}). Check CAMUNDA_CONSOLE_OAUTH_URL (or CAMUNDA_OAUTH_URL), then try again.`,
					{ field: "oAuthUrl" },
				);
			}
			return new C8ctlError(
				"unauthorized",
				`The OAuth token endpoint rejected the Console API client credentials (HTTP ${status}). ${CONSOLE_CREDENTIALS_HINT}`,
			);
		}
		case "NetworkSdkError":
			return new C8ctlError(
				"connection-failed",
				`Cannot reach the Console API: ${message}. Check CAMUNDA_CONSOLE_BASE_URL.`,
			);
		case "ValidationSdkError":
			if (isRecord(error) && error.side === "response") {
				// The request may have been applied: never report invalid input.
				return new C8ctlError(
					"unknown",
					"Console returned a response of an unexpected shape. The request may have been applied: check its result before retrying.",
				);
			}
			return new C8ctlError("invalid-input", message, {
				...(isRecord(error) && error.issues !== undefined
					? { details: { issues: error.issues } }
					: {}),
			});
		case "CancelSdkError":
			return cancelledError(undefined);
		case "HttpSdkError": {
			const status = statusOf(error);
			const problem = problemFields(error);
			const withProblem = problem ? { problem } : {};
			if (status === 401) {
				return new C8ctlError(
					"unauthorized",
					`Console rejected the request as unauthenticated (HTTP 401). ${CONSOLE_CREDENTIALS_HINT}`,
				);
			}
			if (status === 403) {
				return new C8ctlError(
					"forbidden",
					"Console denied the request (HTTP 403). The API client is authenticated but lacks the scope: grant it the needed scope in Console, then try again.",
				);
			}
			// Locally generated text only: the SDK's message can carry the
			// response's detail.
			const text = `Console ${status !== undefined && status >= 500 ? "failed" : "rejected the request"} (HTTP ${status ?? "unknown"}).`;
			if (status === 404) {
				return new C8ctlError("not-found", text, withProblem);
			}
			if (status === 413) {
				return new C8ctlError("payload-too-large", text, withProblem);
			}
			if (status !== undefined && status >= 500) {
				return new C8ctlError("unknown", text, withProblem);
			}
			return new C8ctlError("request-rejected", text, withProblem);
		}
		default:
			return new C8ctlError("unknown", message);
	}
}

/**
 * Run a Console request; a failure becomes a `C8ctlError` (see
 * `classifyConsoleError`). `ctx.signal` is honoured only before dispatch:
 * the Console SDK takes no per-call signal, so once the request is handed
 * to it (it may still be fetching a token) the actual outcome is awaited,
 * never reported as `cancelled` while a write could still be sent.
 */
export async function callConsole<T>(
	request: (signal: AbortSignal | undefined) => Promise<T>,
	ctx: Pick<C8ctlContext, "signal">,
	method?: string,
): Promise<T> {
	const { signal } = ctx;
	if (signal?.aborted) throw cancelledError(signal.reason);
	try {
		return await request(signal);
	} catch (error) {
		throw classifyConsoleError(error, method);
	}
}
