import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clusterErrorCode } from "../../src/core/index.ts";

/** The SDK's shape for an auth failure: AuthSdkError → CamundaAuthError → cause. */
function authSdkError(cause: unknown, code = "TOKEN_FETCH_FAILED"): Error {
	const inner = Object.assign(new Error(`${code}: failed`), {
		name: "CamundaAuthError",
		code,
		cause,
	});
	return Object.assign(new Error(inner.message), {
		name: "AuthSdkError",
		status: undefined,
		cause: inner,
	});
}

function tokenRequestError(status: number): Error {
	return Object.assign(new Error(`HTTP ${status}`), { status });
}

describe("clusterErrorCode for SDK auth failures", () => {
	for (const status of [400, 401, 403]) {
		test(`token endpoint ${status} is unauthorized`, () => {
			assert.equal(
				clusterErrorCode(authSdkError(tokenRequestError(status))),
				"unauthorized",
			);
		});
	}

	for (const code of [
		"OAUTH_CONFIG_MISSING",
		"BASIC_CREDENTIALS_MISSING",
		"BEARER_TOKEN_MISSING",
	]) {
		test(`${code} is unauthorized`, () => {
			assert.equal(
				clusterErrorCode(authSdkError(undefined, code)),
				"unauthorized",
			);
		});
	}

	test("unreachable token endpoint is connection-failed", () => {
		const fetchError = Object.assign(new TypeError("fetch failed"), {
			cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
		});
		assert.equal(
			clusterErrorCode(authSdkError(fetchError)),
			"connection-failed",
		);
	});

	for (const code of [
		"UND_ERR_CONNECT_TIMEOUT",
		"CERT_HAS_EXPIRED",
		"UND_ERR_SOCKET",
		"EAI_AGAIN",
	]) {
		test(`${code} under an auth error is connection-failed`, () => {
			const fetchError = Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("transport"), { code }),
			});
			assert.equal(
				clusterErrorCode(authSdkError(fetchError)),
				"connection-failed",
			);
		});

		test(`${code} without an auth wrapper is connection-failed`, () => {
			const fetchError = Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("transport"), { code }),
			});
			assert.equal(clusterErrorCode(fetchError), "connection-failed");
		});
	}

	test("an unknown transport code without an auth wrapper is not connection-failed", () => {
		const fetchError = Object.assign(new TypeError("fetch failed"), {
			cause: Object.assign(new Error("transport"), {
				code: "E_NOT_A_NETWORK_CODE",
			}),
		});
		assert.notEqual(clusterErrorCode(fetchError), "connection-failed");
	});

	test("NetworkSdkError nested in the cause chain is connection-failed", () => {
		const wrapped = Object.assign(new Error("auth"), {
			name: "AuthSdkError",
			cause: Object.assign(new Error("net"), { name: "NetworkSdkError" }),
		});
		assert.equal(clusterErrorCode(wrapped), "connection-failed");
	});

	test("token endpoint server error is a connection failure, not unauthorized", () => {
		assert.equal(
			clusterErrorCode(authSdkError(tokenRequestError(503))),
			"connection-failed",
		);
	});

	test("a 400 problem without an auth error stays request-rejected", () => {
		assert.equal(
			clusterErrorCode({ status: 400, title: "INVALID_ARGUMENT" }),
			"request-rejected",
		);
	});
});
