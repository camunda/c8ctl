/**
 * Failed OAuth token requests of the cluster SDK. Since
 * `@camunda8/orchestration-cluster-api` 11.0.0-alpha.35 the SDK fails the
 * request instead of sending it without credentials: an `AuthSdkError` whose
 * cause is the `CamundaAuthError` with code `TOKEN_FETCH_FAILED`, which in
 * turn carries the token endpoint's error (`status`, or the transport error).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	classifyClusterError,
	clusterErrorCode,
} from "../../src/core/cluster-errors.ts";

/** The cluster SDK's error for a failed token request. */
function tokenFetchFailed(cause: Error): Error {
	const authError = new Error(`TOKEN_FETCH_FAILED: ${cause.message}`, {
		cause,
	});
	Object.assign(authError, {
		name: "CamundaAuthError",
		code: "TOKEN_FETCH_FAILED",
	});
	const sdkError = new Error(authError.message, { cause: authError });
	sdkError.name = "AuthSdkError";
	return sdkError;
}

/** The token endpoint's HTTP error, as the SDK reports it. */
function httpError(status: number): Error {
	return Object.assign(new Error(`HTTP ${status}`), { status });
}

describe("cluster token request failures", () => {
	for (const status of [400, 401, 403]) {
		test(`a token endpoint ${status} is unauthorized`, () => {
			const error = classifyClusterError(tokenFetchFailed(httpError(status)));

			assert.strictEqual(error.code, "unauthorized");
			assert.match(error.message, new RegExp(`HTTP ${status}`));
			assert.strictEqual(error.field, undefined);
			assert.strictEqual(error.cause, undefined);
		});
	}

	for (const [description, cause] of [
		["a token endpoint 500", httpError(500)],
		[
			"an unreachable token endpoint",
			Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			}),
		],
		[
			"a token request that timed out",
			Object.assign(new Error("This operation was aborted"), {
				name: "AbortError",
			}),
		],
	] as const) {
		test(`${description} is a connection failure of the OAuth URL`, () => {
			const error = classifyClusterError(tokenFetchFailed(cause));

			assert.strictEqual(error.code, "connection-failed");
			assert.strictEqual(error.field, "oAuthUrl");
			assert.match(error.message, /OAuth token endpoint/);
			assert.strictEqual(error.cause, undefined);
		});
	}

	test("a failed token request names the token endpoint's status", () => {
		const error = classifyClusterError(tokenFetchFailed(httpError(500)));

		assert.deepStrictEqual(error.details, { status: 500 });
	});

	test("a deployment reports the token error, not a rejected deployment", () => {
		const code = clusterErrorCode(
			tokenFetchFailed(httpError(401)),
			"deployment-rejected",
		);

		assert.strictEqual(code, "unauthorized");
	});

	test("an unreachable cluster stays a connection failure without a field", () => {
		const error = classifyClusterError(
			Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			}),
		);

		assert.strictEqual(error.code, "connection-failed");
		assert.strictEqual(error.field, undefined);
	});
});
