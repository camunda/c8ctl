/**
 * The Camunda Hub Public API client, and the mapping of its failures to the
 * error contract (`C8ctlError`).
 *
 * Configuration is the `@camunda8/hub-api` client's own: `CAMUNDA_HUB_ADDRESS`,
 * `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL`,
 * `CAMUNDA_HUB_TOKEN_AUDIENCE` and the other `CAMUNDA_*` variables it reads.
 * Today Hub accepts API client tokens (OAuth client credentials). A signed-in
 * user's token plugs in through one seam: a `HubTokenProvider`.
 */

import createHubClient, { type HubClient } from "@camunda8/hub-api";
import { C8ctlError, isC8ctlError } from "./c8ctl-error.ts";
import {
	callCluster,
	classifyClusterError,
	problemOf,
} from "./cluster-errors.ts";
import type { C8ctlContext } from "./context.ts";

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
}

/**
 * The bearer-token provider of the signed-in user, if any. There is no user
 * login yet, so Hub requests authenticate with the API client credentials
 * from the environment.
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
		return base(request);
	};
}

/** Create a Hub client from the given environment. */
export function createHubApiClient({
	env,
	tokenProvider,
	fetch: baseFetch,
}: HubClientOptions): HubClient {
	const fetchImpl = baseFetch ?? ((input, init) => fetch(input, init));
	return createHubClient({
		env: { ...env },
		...(tokenProvider
			? {
					config: { CAMUNDA_AUTH_STRATEGY: "NONE" },
					fetch: withBearerToken(tokenProvider, fetchImpl),
				}
			: baseFetch
				? { fetch: baseFetch }
				: {}),
	});
}

const CREDENTIALS_HINT =
	"Check CAMUNDA_CLIENT_ID, CAMUNDA_CLIENT_SECRET, CAMUNDA_OAUTH_URL and CAMUNDA_HUB_TOKEN_AUDIENCE: Hub needs an API client token for this Hub (set the credentials, or CAMUNDA_AUTH_STRATEGY=OAUTH if it is NONE).";

/**
 * A `C8ctlError` for a failed Hub request. A 401 or 403 names what is wrong
 * and what to do; no message ever contains a token.
 */
export function classifyHubError(error: unknown): C8ctlError {
	if (isC8ctlError(error)) return error;
	const classified = classifyClusterError(error);
	const problem = problemOf(error);
	const detail = problem?.detail ? ` (${problem.detail})` : "";
	const options = {
		cause: error,
		...(problem ? { problem } : {}),
	};
	switch (classified.code) {
		case "unauthorized":
			return new C8ctlError(
				"unauthorized",
				`Hub rejected the request as unauthenticated (HTTP 401)${detail}. ${CREDENTIALS_HINT}`,
				options,
			);
		case "forbidden":
			return new C8ctlError(
				"forbidden",
				`Hub denied the request (HTTP 403)${detail}. The API client is authenticated but lacks the permission: grant it access to Hub (and to the workspace or project) in Console, then try again.`,
				options,
			);
		case "connection-failed":
			return new C8ctlError(
				"connection-failed",
				`Cannot reach Hub: ${classified.message}. Check CAMUNDA_HUB_ADDRESS.`,
				options,
			);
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
	try {
		return await callCluster(request, ctx);
	} catch (error) {
		if (
			isC8ctlError(error) &&
			error.code !== "cancelled" &&
			error.cause !== undefined
		) {
			throw classifyHubError(error.cause);
		}
		throw error;
	}
}
