/**
 * Map errors of cluster requests to the error contract (`C8ctlError`).
 * Shared by every service that talks to a cluster.
 */

import {
	C8CTL_ERROR_CODES,
	C8ctlError,
	type C8ctlErrorCode,
	isC8ctlError,
	type ProblemDetail,
} from "./c8ctl-error.ts";
import { invalidConnection, withAbort } from "./client.ts";
import { type C8ctlContext, cancelledError } from "./context.ts";
import { normalizeToError } from "./errors.ts";
import { isRecord } from "./logger.ts";
import { redactError, redactProblem, redactText } from "./redact.ts";

const NETWORK_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EHOSTUNREACH",
	"ECONNRESET",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"EPIPE",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"CERT_HAS_EXPIRED",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_SSL_WRONG_VERSION_NUMBER",
	"CERT_NOT_YET_VALID",
]);

/** undici's message for a request URL with userinfo (`user:pw@host`). */
const CREDENTIALS_IN_URL = /URL that includes credentials/i;

/** fetch's message for a request URL it cannot parse; it quotes the URL. */
const UNPARSABLE_URL = /Failed to parse URL from|Invalid URL/i;

/**
 * The error and its `cause` chain, outermost first (bounded: the SDK
 * nests a few levels, e.g. AuthSdkError → CamundaAuthError →
 * TokenRequestError → the fetch error).
 */
function causeChain(error: unknown): Record<string, unknown>[] {
	// Breadth-first over `cause` and an `AggregateError`'s `errors` (Node
	// reports a failed dual-stack connect as one, possibly nested), bounded
	// in size and guarded against cycles.
	// Both the retained records and the work are bounded: a value is
	// enqueued only once (seen-on-enqueue) and at most MAX_LINKS values are
	// ever enqueued or scanned, so a duplicate-heavy or huge aggregate
	// cannot stall classification.
	const MAX_LINKS = 32;
	const MAX_DEPTH = 8;
	const seen = new Set<unknown>();
	const queue: { value: Record<string, unknown>; depth: number }[] = [];
	const enqueue = (value: unknown, depth: number): boolean => {
		if (queue.length >= MAX_LINKS) return false;
		if (!isRecord(value) || seen.has(value) || depth >= MAX_DEPTH) return true;
		seen.add(value);
		queue.push({ value, depth });
		return true;
	};
	enqueue(error, 0);
	for (let i = 0; i < queue.length; i++) {
		const { value, depth } = queue[i];
		if (!enqueue(value.cause, depth + 1)) break;
		if (Array.isArray(value.errors)) {
			const errors: unknown[] = value.errors;
			const scan = Math.min(errors.length, MAX_LINKS * 4);
			for (let j = 0; j < scan; j++) {
				if (!enqueue(errors[j], depth + 1)) break;
			}
		}
	}
	const chain = queue.map((entry) => entry.value);
	return chain;
}

function isAuthWrapper(link: Record<string, unknown>): boolean {
	return link.name === "AuthSdkError" || link.name === "CamundaAuthError";
}

/**
 * Whether a link matching `test` sits under an SDK auth wrapper (the
 * wrapper itself or its descendants). A sibling branch of an aggregate
 * that is not under the wrapper does not count.
 */
function someUnderAuthWrapper(
	chain: Record<string, unknown>[],
	test: (link: Record<string, unknown>) => boolean,
): boolean {
	return chain
		.filter(isAuthWrapper)
		.some((wrapper) => causeChain(wrapper).some(test));
}

/**
 * Whether a request timed out: a `TimeoutError` (e.g. `AbortSignal.timeout`)
 * anywhere in the chain, or an `AbortError` under the auth wrapper (the
 * token request's deadline). A caller's own cancellation is handled before
 * classification (`callCluster` checks its signal first).
 */
function isDeadlineAbort(error: unknown): boolean {
	const chain = causeChain(error);
	if (chain.some((link) => link.name === "TimeoutError")) return true;
	return someUnderAuthWrapper(chain, (link) => link.name === "AbortError");
}

/**
 * The first Node.js network error code in the error's `cause` chain. Other
 * codes (e.g. the SDK's `TOKEN_FETCH_FAILED`) are skipped, so a network
 * failure under an auth wrapper is still found.
 */
function networkCodeOf(error: unknown): string | undefined {
	for (const link of causeChain(error)) {
		if (typeof link.code === "string" && NETWORK_ERROR_CODES.has(link.code))
			return link.code;
	}
	return undefined;
}

/**
 * A failed OAuth token request: the HTTP status of the token endpoint, or
 * `undefined` when it was not reached (or timed out). The cluster SDK
 * reports it as an `AuthSdkError` whose cause is a `CamundaAuthError` with
 * code `TOKEN_FETCH_FAILED`; its cause carries the `status`.
 */
export function tokenFetchFailureOf(
	error: unknown,
): { readonly status: number | undefined } | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && isRecord(current); depth++) {
		if (current.code === "TOKEN_FETCH_FAILED") {
			const cause = current.cause;
			return {
				status:
					isRecord(cause) && typeof cause.status === "number"
						? cause.status
						: undefined,
			};
		}
		current = current.cause;
	}
	return undefined;
}

/** Whether a token endpoint status means the credentials were rejected. */
function rejectsCredentials(status: number | undefined): boolean {
	return status === 400 || status === 401 || status === 403;
}

/** Statuses of a token endpoint that mean the credentials were rejected. */
const REJECTED_TOKEN_STATUSES = new Set([400, 401, 403]);

/** SDK auth error codes that mean credentials are missing or unusable. */
const CREDENTIAL_ERROR_CODES = new Set([
	"OAUTH_CONFIG_MISSING",
	"BASIC_CREDENTIALS_MISSING",
	"BEARER_TOKEN_MISSING",
]);

/**
 * Whether the SDK failed to authenticate because the credentials were
 * rejected or missing. The SDK raises this as an `AuthSdkError` without a
 * top-level HTTP status; the token endpoint's status sits in its `cause`
 * chain.
 */
export function isCredentialRejected(error: unknown): boolean {
	const chain = causeChain(error);
	return someUnderAuthWrapper(
		chain,
		(link) =>
			(typeof link.status === "number" &&
				REJECTED_TOKEN_STATUSES.has(link.status)) ||
			(typeof link.code === "string" && CREDENTIAL_ERROR_CODES.has(link.code)),
	);
}

/** Whether the cluster could not be reached (the SDK wraps this deeply). */
export function isClusterUnreachable(error: unknown): boolean {
	const code = networkCodeOf(error);
	if (code !== undefined) return true;
	if (isDeadlineAbort(error)) return true;
	// Other fetch failures (connect timeout, TLS) have codes of their own.
	return causeChain(error).some((link) => link.name === "NetworkSdkError");
}

/**
 * The SDK's `OutcomeUnknownSdkError`: a non-idempotent create
 * (`createDeployment`, `createProcessInstance`, `publishMessage`,
 * `broadcastSignal`) was sent, but its answer was lost (HTTP 502/504 or a
 * transport error after sending), so it may have been applied. Matched on
 * `name`, like the other SDK errors. Returns its `operationId` and
 * `attempts` (when present) for `details`.
 */
export function outcomeUnknownOf(
	error: unknown,
): { operationId?: string; attempts?: number } | undefined {
	if (!isRecord(error) || error.name !== "OutcomeUnknownSdkError")
		return undefined;
	return {
		...(typeof error.operationId === "string"
			? { operationId: error.operationId }
			: {}),
		...(typeof error.attempts === "number" ? { attempts: error.attempts } : {}),
	};
}

/** The RFC 9457 problem detail of a failed request, if it has one. */
export function problemOf(error: unknown): ProblemDetail | undefined {
	if (!isRecord(error)) return undefined;
	const status = typeof error.status === "number" ? error.status : undefined;
	const title = typeof error.title === "string" ? error.title : undefined;
	if (status === undefined && title === undefined) return undefined;
	return {
		...(typeof error.type === "string" ? { type: error.type } : {}),
		...(title === undefined ? {} : { title }),
		...(status === undefined ? {} : { status }),
		...(typeof error.detail === "string" ? { detail: error.detail } : {}),
		...(typeof error.instance === "string" ? { instance: error.instance } : {}),
	};
}

/**
 * The contract code of a failed cluster request. `rejected` is the code
 * for a request the cluster answered with a problem detail (e.g.
 * `deployment-rejected`).
 */
export function clusterErrorCode(
	error: unknown,
	rejected: C8ctlErrorCode = "request-rejected",
): C8ctlErrorCode {
	// First: a create whose outcome is unknown may carry a 502/504 status
	// or a network code, but the request may have been applied.
	if (outcomeUnknownOf(error)) return "outcome-unknown";
	// Before the network check: an unreachable token endpoint carries a
	// network code too, but the cluster itself was never contacted.
	const token = tokenFetchFailureOf(error);
	if (token) {
		return rejectsCredentials(token.status)
			? "unauthorized"
			: "connection-failed";
	}
	if (isClusterUnreachable(error)) return "connection-failed";
	if (isCredentialRejected(error)) return "unauthorized";
	const problem = problemOf(error);
	const status = problem?.status;
	const title = problem?.title;
	if (status === 401 || title === "UNAUTHENTICATED") return "unauthorized";
	if (status === 403 || title === "PERMISSION_DENIED") return "forbidden";
	if (status === 404 || title === "NOT_FOUND") return "not-found";
	if (status === 413) return "payload-too-large";
	if (problem) return rejected;
	return "unknown";
}

/**
 * Whether a classified error says that the login of the profile gave no
 * token, so the request was not sent. It is not a failure of the cluster or
 * of what the request carried.
 */
export function isUserLoginFailure(error: unknown): boolean {
	return isC8ctlError(error) && error.details?.userLogin === true;
}

function isErrorCode(code: unknown): code is C8ctlErrorCode {
	return typeof code === "string" && Object.hasOwn(C8CTL_ERROR_CODES, code);
}

/**
 * A `C8ctlError` for a failed cluster request. The message is the one the
 * CLI showed before (`normalizeToError`); the original error is the
 * `cause`.
 */
export function classifyClusterError(error: unknown): C8ctlError {
	if (isC8ctlError(error)) return error;
	// A user login that gives no token: the SDK wraps the error of the hook.
	// The code of a create that may have been applied comes first.
	if (!outcomeUnknownOf(error)) {
		for (const cause of causeChain(error)) {
			if (isC8ctlError(cause)) return cause;
			// After a 401 the SDK keeps only a copy of the error, without its
			// details. Only the hook of a user login throws one there.
			if (cause.name === "C8ctlError" && isErrorCode(cause.code)) {
				return new C8ctlError(cause.code, String(cause.message), {
					details: { userLogin: true },
					cause: redactError(error),
				});
			}
		}
	}
	const configError = invalidConnection(error);
	if (isC8ctlError(configError)) return configError;
	// A create whose answer was lost stays outcome-unknown even when a later
	// retry failed to get a token: the first attempt may have been applied.
	const token = outcomeUnknownOf(error)
		? undefined
		: tokenFetchFailureOf(error);
	if (token) return tokenError(token.status);
	const message = normalizeToError(
		error,
		"Request to the cluster failed",
	).message;
	const rawProblem = problemOf(error);
	// A base URL with userinfo: fetch refuses it and quotes the URL, password
	// included. Report it as a configuration error, without the original
	// error (its message and stack carry the password).
	if (rawProblem === undefined && CREDENTIALS_IN_URL.test(message)) {
		// The quoted URL is left out: a raw `@` or space in the password
		// defeats any pattern-based redaction of it.
		return new C8ctlError(
			"invalid-connection",
			"The cluster URL must not contain credentials. Remove the user name and password from the URL and configure authentication separately.",
			{ field: "baseUrl" },
		);
	}
	// A URL fetch cannot parse: its message quotes the URL, which may carry
	// a password (raw `@` or space). Report it without the URL or the cause.
	// Only for a local failure: a cluster rejection (problem detail) that
	// mentions an invalid URL stays a cluster rejection.
	if (rawProblem === undefined && UNPARSABLE_URL.test(message)) {
		return new C8ctlError(
			"invalid-connection",
			"The cluster URL is not a valid URL. Check the cluster URL; credentials belong in the authentication settings, not in the URL.",
			{ field: "baseUrl" },
		);
	}
	const problem = rawProblem ? redactProblem(rawProblem) : undefined;
	const outcome = outcomeUnknownOf(error);
	// The cause is an allow-listed, redacted copy of the original error:
	// hosts and `--verbose` output serialize it.
	return new C8ctlError(clusterErrorCode(error), redactText(message), {
		cause: redactError(error),
		...(problem ? { problem } : {}),
		...(outcome && Object.keys(outcome).length > 0 ? { details: outcome } : {}),
	});
}

/**
 * The error for a failed OAuth token request. `field` names the OAuth URL
 * when the token endpoint could not be used, so a host can tell it from an
 * unreachable cluster. Like the Hub errors, it carries no cause: a token
 * response may echo credentials.
 */
function tokenError(status: number | undefined): C8ctlError {
	if (rejectsCredentials(status)) {
		return new C8ctlError(
			"unauthorized",
			`The OAuth token endpoint rejected the client credentials (HTTP ${status}). Check the client ID and secret.`,
		);
	}
	return new C8ctlError(
		"connection-failed",
		status === undefined
			? "Cannot reach the OAuth token endpoint. Check the OAuth URL."
			: `The OAuth token endpoint failed (HTTP ${status}). Check the OAuth URL, then try again.`,
		{
			field: "oAuthUrl",
			...(status === undefined ? {} : { details: { status } }),
		},
	);
}

/**
 * Run a cluster request; a failure becomes a `C8ctlError`. `ctx.signal`
 * cancels the request (code `cancelled`); a request that pages passes the
 * signal it gets on to `fetchAllPages`.
 */
export async function callCluster<T>(
	request: (signal: AbortSignal | undefined) => Promise<T>,
	ctx: Pick<C8ctlContext, "signal">,
): Promise<T> {
	const { signal } = ctx;
	try {
		return await withAbort(() => request(signal), signal);
	} catch (error) {
		if (signal?.aborted) throw cancelledError(signal.reason);
		throw classifyClusterError(error);
	}
}
