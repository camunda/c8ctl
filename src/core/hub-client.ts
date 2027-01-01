/**
 * The Camunda Hub Public API client, and the mapping of its failures to the
 * error contract (`C8ctlError`).
 *
 * Configuration is the `@camunda8/hub-api` client's own: `CAMUNDA_HUB_ADDRESS`,
 * the Console credential set (`CAMUNDA_CONSOLE_CLIENT_ID`,
 * `CAMUNDA_CONSOLE_CLIENT_SECRET`, `CAMUNDA_CONSOLE_OAUTH_AUDIENCE`), used in
 * preference to `CAMUNDA_CLIENT_ID` / `CAMUNDA_CLIENT_SECRET`, and
 * `CAMUNDA_OAUTH_URL`, `CAMUNDA_HUB_TOKEN_AUDIENCE` and the other `CAMUNDA_*`
 * variables it reads. The SDK chooses the credential set; c8ctl does not.
 * Today Hub accepts API client tokens (OAuth client credentials). A signed-in
 * user's token plugs in through one seam: a `HubTokenProvider`.
 */

import type createHubClientFn from "@camunda8/hub-api";
import type { HubClient } from "@camunda8/hub-api";

/**
 * The Hub SDK's client factory. Loaded on first use (`loadHubSdk()`), so a
 * run that never talks to Hub never evaluates the Hub SDK.
 */
let hubClientFactory: typeof createHubClientFn | undefined;

/** Register the Hub SDK's client factory (tests may register a fake). */
export function registerHubSdk(factory: typeof createHubClientFn): void {
	hubClientFactory = factory;
}

/** Load the Hub SDK's client factory, once, so `createHubApiClient` can run. */
export async function loadHubSdk(): Promise<void> {
	if (hubClientFactory) return;
	const sdk = await import("@camunda8/hub-api");
	hubClientFactory ??= sdk.default;
}

import { C8ctlError, isC8ctlError } from "./c8ctl-error.ts";
import {
	type SdkLogLevel,
	sdkStderrLogTransport,
	withAbort,
} from "./client.ts";
import { classifyClusterError, problemOf } from "./cluster-errors.ts";
import { type C8ctlContext, cancelledError } from "./context.ts";
import { redactProblem } from "./redact.ts";

export type { HubClient };

/**
 * Supplies the bearer token sent to Hub on every request. When a client has
 * one, it sends `Authorization: Bearer <token>` and does not fetch an API
 * client token itself. This is the seam through which a SaaS user login
 * supplies its token.
 */
export type HubTokenProvider = () => Promise<string>;

export interface HubClientOptions {
	/** The environment the client reads its `CAMUNDA_*` configuration from. */
	readonly env: Readonly<Record<string, string | undefined>>;
	/** A bearer token source that replaces the configured authentication. */
	readonly tokenProvider?: HubTokenProvider;
	/** The fetch implementation (default: the global `fetch`). */
	readonly fetch?: typeof fetch;
	/** SDK log level; overrides `CAMUNDA_SDK_LOG_LEVEL` from `env`. */
	readonly logLevel?: SdkLogLevel;
}

/**
 * The bearer-token provider of the signed-in user, if any. The public Hub API
 * does not accept user tokens yet, so Hub requests authenticate with the API
 * client credentials from the environment.
 */
export function hubTokenProvider(): HubTokenProvider | undefined {
	return undefined;
}

/** Wrap `fetch` so every request carries the provider's bearer token. */
function withBearerToken(
	tokenProvider: HubTokenProvider,
	base: typeof fetch,
): typeof fetch {
	return async (input, init) => {
		const request = new Request(input, init);
		request.headers.set("authorization", `Bearer ${await tokenProvider()}`);
		// Keep the caller's signal in the init: a Request's own signal can
		// lose its link to the source after GC (undici keeps it through a WeakRef).
		return init?.signal
			? base(request, { signal: init.signal })
			: base(request);
	};
}

/** Create a Hub client from the given environment. */
export function createHubApiClient({
	env,
	tokenProvider,
	fetch: baseFetch,
	logLevel,
}: HubClientOptions): HubClient {
	const fetchImpl = baseFetch ?? ((input, init) => fetch(input, init));
	const effectiveFetch = tokenProvider
		? withBearerToken(tokenProvider, fetchImpl)
		: baseFetch;
	if (!hubClientFactory) {
		throw new Error("The Hub SDK is not loaded: await loadHubSdk() first");
	}
	const client = hubClientFactory({
		env: logLevel ? { ...env, CAMUNDA_SDK_LOG_LEVEL: logLevel } : { ...env },
		// SDK diagnostics go to stderr so they never corrupt `--json` stdout.
		log: { transport: sdkStderrLogTransport },
		...(tokenProvider && { config: { CAMUNDA_AUTH_STRATEGY: "NONE" } }),
		...(effectiveFetch && { fetch: effectiveFetch }),
	});
	if (effectiveFetch) hubFetches.set(client, effectiveFetch);
	return client;
}

/** The fetch each Hub client created here sends its requests with. */
const hubFetches = new WeakMap<HubClient, typeof fetch>();

/**
 * The fetch `client` sends its requests with, when c8ctl gave it one (the
 * bearer-token wrapper of a `tokenProvider`, or the host's fetch). A request
 * made outside the SDK for the same client (`rawRequest`) must use it, or it
 * goes out without the client's credentials.
 */
export function hubClientFetchOf(client: HubClient): typeof fetch | undefined {
	return hubFetches.get(client);
}

/** What to set so Hub gets an API client token: both credential sets. */
export const HUB_CREDENTIALS_HINT =
	"Set CAMUNDA_CONSOLE_CLIENT_ID and CAMUNDA_CONSOLE_CLIENT_SECRET from Console's Organization > API page, or CAMUNDA_CLIENT_ID/SECRET (with CAMUNDA_HUB_TOKEN_AUDIENCE), and CAMUNDA_OAUTH_URL; set CAMUNDA_AUTH_STRATEGY=OAUTH if it is NONE.";

const CREDENTIALS_HINT = `Hub needs an organization-level API client token. ${HUB_CREDENTIALS_HINT}`;

/**
 * Which credential set a Hub client authenticates with, as the SDK chose it:
 * none when its auth strategy is `NONE` (the SDK sends no credentials then,
 * whatever credential variables are set), else the Console set or
 * `CAMUNDA_CLIENT_*`. Never a value.
 */
export function hubCredentialSetName(client: HubClient): string {
	const config = client.getConfig();
	if (config.auth.strategy === "NONE") {
		return "none (CAMUNDA_AUTH_STRATEGY=NONE: no authentication is used)";
	}
	return config.oauth.credentialSet === "console"
		? "the Console set (CAMUNDA_CONSOLE_CLIENT_*)"
		: "CAMUNDA_CLIENT_*";
}

/**
 * The HTTP status of a failed OAuth token request, or `undefined` when the
 * token endpoint was not reached. The Hub SDK reports a token failure as an
 * error with code `TOKEN_FETCH_FAILED`. Up to 0.5 that error's cause was a
 * plain `Error("HTTP <status>")` or the transport error; from 0.6 it wraps
 * another `TOKEN_FETCH_FAILED` error and carries a numeric `status`. Walk the
 * cause chain (bounded) and take the first status found either way.
 */
function tokenFetchFailure(
	error: unknown,
): { readonly status: number | undefined } | undefined {
	if (!(error instanceof Error)) return undefined;
	if (Reflect.get(error, "code") !== "TOKEN_FETCH_FAILED") return undefined;
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
		const status: unknown = Reflect.get(current, "status");
		if (typeof status === "number" && Number.isInteger(status)) {
			return { status };
		}
		if (Reflect.get(current, "code") !== "TOKEN_FETCH_FAILED") {
			const match = /^HTTP (\d{3})$/.exec(current.message);
			return { status: match ? Number(match[1]) : undefined };
		}
		current = current.cause;
	}
	return { status: undefined };
}

/**
 * A `C8ctlError` for a failed Hub request. A 401 or 403 names what is wrong
 * and what to do. Authentication errors carry no response detail, problem or
 * cause: a response may echo the bearer token, and none of it may reach the
 * output (text, JSON or `--verbose`).
 */
/**
 * A Hub 401/403 error. It never carries the response or its cause: a Hub
 * error response can echo the bearer token.
 */
function hubAuthError(code: "unauthorized" | "forbidden"): C8ctlError {
	return code === "unauthorized"
		? new C8ctlError(
				"unauthorized",
				`Hub rejected the request as unauthenticated (HTTP 401). On SaaS, a cluster API client does not work for Hub: use an organization API client. ${CREDENTIALS_HINT}`,
			)
		: new C8ctlError(
				"forbidden",
				"Hub denied the request (HTTP 403). The API client is authenticated but lacks the permission: grant it access to Hub (and to the workspace or project) in Console, then try again.",
			);
}

/**
 * `classifyHubError` for an error that is already a `C8ctlError` (e.g. from
 * `rawRequest`): a 401/403 becomes the Hub error, without the response
 * detail, problem or cause that may echo the bearer token.
 */
export function toHubAuthError(error: unknown): unknown {
	if (
		isC8ctlError(error) &&
		(error.code === "unauthorized" || error.code === "forbidden")
	) {
		return hubAuthError(error.code);
	}
	return error;
}

export function classifyHubError(error: unknown): C8ctlError {
	if (isC8ctlError(error)) return error;
	const token = tokenFetchFailure(error);
	if (token) {
		const { status } = token;
		if (status === 400 || status === 401 || status === 403) {
			return new C8ctlError(
				"unauthorized",
				`The OAuth token endpoint rejected the API client credentials (HTTP ${status}). ${CREDENTIALS_HINT}`,
			);
		}
		return new C8ctlError(
			"connection-failed",
			status === undefined
				? "Cannot reach the OAuth token endpoint to authenticate with Hub. Check CAMUNDA_OAUTH_URL."
				: `The OAuth token endpoint failed (HTTP ${status}). Check CAMUNDA_OAUTH_URL, then try again.`,
		);
	}
	const classified = classifyClusterError(error);
	switch (classified.code) {
		case "unauthorized":
		case "forbidden":
			return hubAuthError(classified.code);
		case "connection-failed": {
			const problem = problemOf(error);
			return new C8ctlError(
				"connection-failed",
				`Cannot reach Hub: ${classified.message}. Check CAMUNDA_HUB_ADDRESS.`,
				// The classified error's cause is already a redacted copy.
				{
					cause: classified.cause,
					...(problem ? { problem: redactProblem(problem) } : {}),
				},
			);
		}
		default:
			return classified;
	}
}

/**
 * Run a Hub request; a failure becomes a `C8ctlError` (see
 * `classifyHubError`) and `ctx.signal` cancels it.
 */
export async function callHub<T>(
	request: (signal: AbortSignal | undefined) => Promise<T>,
	ctx: Pick<C8ctlContext, "signal">,
): Promise<T> {
	// Classify the original failure here rather than through `callCluster`:
	// the cluster classifier drops the cause of a token failure, which would
	// hide the Hub token status (e.g. HTTP 401) from `classifyHubError`.
	const { signal } = ctx;
	try {
		return await withAbort(() => request(signal), signal);
	} catch (error) {
		if (signal?.aborted) throw cancelledError(signal.reason);
		throw classifyHubError(error);
	}
}
