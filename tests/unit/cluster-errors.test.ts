import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	classifyClusterError,
	clusterErrorCode,
	displayUrl,
	redactUrlsInText,
} from "../../src/core/index.ts";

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

describe("classifyClusterError: connection and configuration failures", () => {
	test("a TLS protocol mismatch or not-yet-valid certificate is connection-failed (#1288)", () => {
		for (const code of ["ERR_SSL_WRONG_VERSION_NUMBER", "CERT_NOT_YET_VALID"]) {
			const error = new TypeError("fetch failed", {
				cause: Object.assign(new Error(code), { code }),
			});
			assert.equal(clusterErrorCode(error), "connection-failed");
			assert.equal(classifyClusterError(error).code, "connection-failed");
		}
	});

	test("an incomplete configuration is invalid-connection (#1286)", () => {
		const error = Object.assign(
			new Error("CONFIG_MISSING_REQUIRED: Missing CAMUNDA_CLIENT_SECRET"),
			{ name: "CamundaConfigurationError", errors: [] },
		);
		assert.equal(classifyClusterError(error).code, "invalid-connection");
	});

	test("a base URL with userinfo is invalid-connection and redacted (#1287)", () => {
		const error = new TypeError(
			"Request cannot be constructed from a URL that includes credentials: http://user:s3cret@127.0.0.1:59999/v2/x",
		);
		const result = classifyClusterError(error);
		assert.equal(result.code, "invalid-connection");
		assert.equal(result.field, "baseUrl");
		assert.ok(!JSON.stringify(result.toJSON()).includes("s3cret"));
		assert.ok(!(result.stack ?? "").includes("s3cret"));
		assert.equal(result.cause, undefined);
	});

	test("other messages quoting a URL with credentials are redacted", () => {
		const result = classifyClusterError(
			new Error("boom at https://u:s3cret@host/path"),
		);
		assert.ok(!result.message.includes("s3cret"));
		assert.equal(result.cause, undefined);
	});
});

describe("URL redaction", () => {
	test("displayUrl redacts userinfo and fails closed on scheme-less userinfo", () => {
		assert.equal(
			displayUrl("http://u:pw@host:1/a?x=1"),
			"http://***@host:1/a?<redacted>",
		);
		assert.equal(displayUrl("user:pw@host"), "(invalid URL)");
	});

	test("redactUrlsInText redacts URLs inside free text", () => {
		assert.equal(
			redactUrlsInText("failed: http://u:pw@h/x and more"),
			"failed: http://***@h/x and more",
		);
	});
});
