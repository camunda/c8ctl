import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	causeChainNeedsRedaction,
	classifyClusterError,
	clusterErrorCode,
	displayUrl,
	isCredentialRejected,
	redactSecretAssignments,
	redactSecretText,
	redactUrlsInText,
} from "../../src/core/index.ts";
import { c8WithOptions } from "../utils/cli.ts";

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

	for (const name of ["AbortError", "TimeoutError"]) {
		test(`auth-wrapped OAuth deadline ${name} is connection-failed`, () => {
			const abort = new DOMException("The operation was aborted", name);
			// A wrapper code other than TOKEN_FETCH_FAILED, so the abort itself
			// decides the classification.
			assert.equal(
				clusterErrorCode(authSdkError(abort, "TOKEN_REQUEST_ABORTED")),
				"connection-failed",
			);
		});
	}

	test("a bare AbortError (no auth wrapper) stays unknown", () => {
		assert.equal(
			clusterErrorCode(new DOMException("aborted", "AbortError")),
			"unknown",
		);
	});

	test("an AbortError beside (not under) an auth wrapper stays unknown", () => {
		const authOnly = Object.assign(new Error("auth"), {
			name: "AuthSdkError",
			code: "SOME_AUTH_FAILURE",
		});
		const sibling = new AggregateError([
			authOnly,
			new DOMException("aborted", "AbortError"),
		]);
		assert.equal(clusterErrorCode(sibling), "unknown");
	});

	test("a 401 beside (not under) an auth wrapper is not credential-rejected", () => {
		const authOnly = Object.assign(new Error("auth"), {
			name: "AuthSdkError",
			code: "SOME_AUTH_FAILURE",
		});
		const sibling = new AggregateError([
			authOnly,
			Object.assign(new Error("http"), { status: 401 }),
		]);
		assert.equal(isCredentialRejected(sibling), false);
	});

	test("nested AggregateError with network codes is connection-failed", () => {
		const inner = new AggregateError(
			[
				Object.assign(new Error("v6"), { code: "ECONNREFUSED" }),
				Object.assign(new Error("v4"), { code: "ETIMEDOUT" }),
			],
			"inner",
		);
		const outer = new AggregateError([inner], "outer");
		const fetchError = Object.assign(new TypeError("fetch failed"), {
			cause: outer,
		});
		assert.equal(clusterErrorCode(fetchError), "connection-failed");
		assert.equal(
			clusterErrorCode(authSdkError(fetchError, "OTHER")),
			"connection-failed",
		);
	});

	test("an AggregateError without network codes stays unknown", () => {
		const agg = new AggregateError([new Error("a"), new Error("b")], "x");
		assert.equal(clusterErrorCode(agg), "unknown");
	});

	test("a cyclic cause chain terminates", () => {
		const a: Record<string, unknown> = { name: "Error" };
		const b: Record<string, unknown> = { name: "Error", cause: a };
		a.cause = b;
		a.errors = [b];
		assert.equal(clusterErrorCode(a), "unknown");
	});

	test("a duplicate-heavy AggregateError is scanned with bounded work", () => {
		const dup = new Error("same");
		const items: unknown[] = new Array(10_000).fill(dup);
		items[1] = Object.assign(new Error("v4"), { code: "ECONNREFUSED" });
		let reads = 0;
		const counted = new Proxy(items, {
			get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		const agg = new AggregateError([], "dual-stack");
		Object.defineProperty(agg, "errors", { value: counted });
		assert.equal(clusterErrorCode(agg), "connection-failed");
		assert.ok(reads <= 1_000, `scanned ${reads} aggregate entries`);
	});

	test("a huge AggregateError does not stall classification", () => {
		const items: unknown[] = Array.from(
			{ length: 100_000 },
			(_, i) => new Error(`e${i}`),
		);
		const agg = new AggregateError(items, "many");
		const started = performance.now();
		assert.equal(clusterErrorCode(agg), "unknown");
		assert.ok(performance.now() - started < 1_000);
	});

	test("a 400 problem without an auth error stays request-rejected", () => {
		assert.equal(
			clusterErrorCode({ status: 400, title: "INVALID_ARGUMENT" }),
			"request-rejected",
		);
	});
});

describe("classifyClusterError: connection and configuration failures", () => {
	test("a cluster rejection mentioning an invalid URL stays request-rejected", () => {
		for (const detail of [
			"Invalid URL in connector property",
			"Failed to parse URL from variable",
			"cannot use https://user:pass@x as URL",
		]) {
			const error = Object.assign(new Error(detail), {
				status: 400,
				title: "INVALID_ARGUMENT",
				detail,
			});
			const result = classifyClusterError(error);
			assert.equal(result.code, "request-rejected", detail);
			assert.notEqual(result.field, "baseUrl");
			assert.ok(result.problem);
		}
	});

	test("a TLS protocol mismatch or not-yet-valid certificate is connection-failed", () => {
		for (const code of ["ERR_SSL_WRONG_VERSION_NUMBER", "CERT_NOT_YET_VALID"]) {
			const error = new TypeError("fetch failed", {
				cause: Object.assign(new Error(code), { code }),
			});
			assert.equal(clusterErrorCode(error), "connection-failed");
			assert.equal(classifyClusterError(error).code, "connection-failed");
		}
	});

	test("an incomplete configuration is invalid-connection", () => {
		const error = Object.assign(
			new Error("CONFIG_MISSING_REQUIRED: Missing CAMUNDA_CLIENT_SECRET"),
			{ name: "CamundaConfigurationError", errors: [] },
		);
		assert.equal(classifyClusterError(error).code, "invalid-connection");
	});

	test("a base URL with userinfo is invalid-connection and redacted", () => {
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

	test("a real Request error for a password with a raw @ or space leaks nothing", () => {
		for (const [url, secret] of [
			["http://user:first@s3cret@127.0.0.1:1/v2/x", "s3cret"],
			["http://user:my s3cret@127.0.0.1:1/v2/x", "s3cret"],
		] as const) {
			let caught: unknown;
			try {
				new Request(url);
			} catch (error) {
				caught = error;
			}
			assert.ok(caught, "Request must reject a URL with credentials");
			const result = classifyClusterError(caught);
			assert.equal(result.code, "invalid-connection");
			assert.ok(!result.message.includes(secret));
			assert.ok(!(result.stack ?? "").includes(secret));
			assert.ok(!JSON.stringify(result.toJSON()).includes(secret));
		}
	});

	test("a problem detail quoting a URL with credentials is redacted", () => {
		const error = Object.assign(new Error("rejected"), {
			status: 400,
			title: "INVALID_ARGUMENT",
			detail: "cannot fetch https://u:pw-s3cret@host/x",
			instance: "https://u:pw-s3cret@host/i",
		});
		const result = classifyClusterError(error);
		assert.equal(result.code, "request-rejected");
		assert.ok(!JSON.stringify(result.toJSON()).includes("s3cret"));
		assert.equal(result.cause, undefined);
	});

	test("an unparsable URL with credentials is invalid-connection and leaks nothing", () => {
		for (const [url, secret] of [
			["http://user:s3cret@[bad/v2/x", "s3cret"],
			["http://user:my s3cret@bad host/v2/x", "s3cret"],
		] as const) {
			let caught: unknown;
			try {
				new Request(url);
			} catch (error) {
				caught = error;
			}
			assert.ok(caught, "Request must reject the URL");
			const result = classifyClusterError(caught);
			assert.equal(result.code, "invalid-connection");
			assert.equal(result.cause, undefined);
			assert.ok(!result.message.includes(secret));
			assert.ok(!(result.stack ?? "").includes(secret));
			assert.ok(!JSON.stringify(result.toJSON()).includes(secret));
		}
	});

	test("problem fields with a raw @ or space in the password are redacted", () => {
		for (const url of [
			"http://u:first@s3cret@host/x",
			"http://u:my s3cret@host/x",
		]) {
			const error = Object.assign(new Error("rejected"), {
				status: 400,
				title: "INVALID_ARGUMENT",
				detail: `cannot fetch ${url} now`,
				instance: url,
			});
			const result = classifyClusterError(error);
			assert.ok(!JSON.stringify(result.toJSON()).includes("s3cret"), url);
			assert.ok(!result.message.includes("s3cret"));
		}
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

	test("redactUrlsInText redacts the canonical spelling of a known URL", () => {
		const known = "HTTP://u:pw@LOCALHOST:80/a/../b?tok=secret";
		const text = `bad: http://u:pw@localhost/b?tok=secret/v2 end`;
		const result = redactUrlsInText(text, [known]);
		assert.doesNotMatch(result, /secret|pw/);
		assert.equal(result, "bad: http://***@localhost/b?<redacted>/v2 end");
	});
});

describe("CLI: incomplete OAuth configuration", () => {
	test("list process-instances --json fails with invalid-connection before any request", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-oauth-config-"));
		try {
			const result = await c8WithOptions(
				{
					env: {
						C8CTL_DATA_DIR: dataDir,
						CAMUNDA_REST_ADDRESS: "http://127.0.0.1:1",
						CAMUNDA_AUTH_STRATEGY: "OAUTH",
						CAMUNDA_CLIENT_ID: "client-id",
						CAMUNDA_CLIENT_SECRET: undefined,
					},
				},
				"list",
				"process-instances",
				"--json",
			);
			assert.equal(result.status, 1, result.stdout + result.stderr);
			assert.match(result.stderr, /"code":"invalid-connection"/);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("credential redaction in nested causes and quoted values", () => {
	test("URL credentials are redacted before assignments can strip the @", () => {
		const out = redactSecretText(`GET http://user:p${SECRET}secret=x@host/x`);
		assert.ok(!out.includes(SECRET), out);
		assert.ok(!out.includes("user:p"), out);
	});

	test("bare values with punctuation inside or leading are fully redacted", () => {
		for (const value of [
			`ab,${SECRET}`,
			`ab)${SECRET}`,
			`;${SECRET}`,
			`&${SECRET}`,
			`]}${SECRET}`,
		]) {
			const out = redactSecretAssignments(
				`CAMUNDA_CLIENT_SECRET=${value} tail`,
			);
			assert.ok(!out.includes(SECRET), out);
			assert.match(out, /=\*\*\* tail$/);
		}
	});

	const SECRET = "s3cr3t-value";

	test("double-quoted values with escaped quotes are redacted", () => {
		const text = `config: clientSecret="a \\"${SECRET}\\" b" next`;
		const out = redactSecretAssignments(text);
		assert.equal(out, 'config: clientSecret="***" next');
	});

	test("single-quoted values with escaped quotes are redacted", () => {
		const out = redactSecretAssignments(`password='it\\'s ${SECRET}' tail`);
		assert.equal(out, "password='***' tail");
	});

	test("bare, JSON and environment-style values are redacted", () => {
		assert.equal(
			redactSecretAssignments(`CAMUNDA_CLIENT_SECRET=${SECRET} more`),
			"CAMUNDA_CLIENT_SECRET=*** more",
		);
		assert.equal(
			redactSecretAssignments(`{"clientSecret": "${SECRET}", "id": "x"}`),
			'{"clientSecret": "***", "id": "x"}',
		);
	});

	test("a bare value running into a quoted assignment hides all of it", () => {
		for (const text of [
			`{"password":x,"clientSecret":"${SECRET} tail"}`,
			`pwd=x,clientSecret="${SECRET} tail"`,
		]) {
			const out = redactSecretAssignments(text);
			assert.ok(!out.includes(SECRET), out);
			assert.ok(!out.includes("tail"), out);
		}
	});

	test("a URL running into a quoted assignment hides all of it", () => {
		const out = redactSecretText(
			`see http://h/a?x clientSecret="${SECRET} more" u@h`,
		);
		assert.ok(!out.includes(SECRET), out);
		assert.ok(!out.includes("more"), out);
	});

	test("compact JSON with a URL before a password with @ and spaces hides it", () => {
		for (const text of [
			`{"url":"http://h/a?q=1","password":"p@ss ${SECRET} tail"}`,
			`{"url":"https://h","password":"x@y ${SECRET} tail"}`,
			`{"a":"http://h/x","clientSecret":"a b@${SECRET} tail"}`,
		]) {
			const out = redactSecretText(text);
			assert.ok(!out.includes(SECRET), out);
			assert.ok(!out.includes("tail"), out);
		}
	});

	test("an unterminated quoted value is redacted to the end of the line", () => {
		const out = redactSecretAssignments(`secret="${SECRET} rest\nnext line`);
		assert.equal(out, 'secret="***"\nnext line');
	});

	test("text without secret assignments is unchanged", () => {
		const text = "Failed to fetch token: connect ECONNREFUSED 127.0.0.1:1";
		assert.equal(redactSecretText(text), text);
	});

	test("a secret in an Error.cause chain drops the cause", () => {
		const inner = new Error(`token request failed: client_secret="${SECRET}"`);
		const outer = new Error("Request failed", {
			cause: new Error("middle", { cause: inner }),
		});
		assert.equal(causeChainNeedsRedaction(outer), true);
		const result = classifyClusterError(outer);
		assert.equal(result.cause, undefined);
		assert.ok(!JSON.stringify(result.toJSON()).includes(SECRET));
		assert.ok(!(result.stack ?? "").includes(SECRET));
	});

	test("callable, numeric-keyed and iterator-overridden causes are inspected", () => {
		const pw = ["pass", "word"].join("");
		const fn = Object.assign(() => undefined, { [pw]: "opaque" });
		const nested = { callback: Object.assign(() => undefined, { [pw]: "x" }) };
		const numeric: unknown[] = [];
		Reflect.set(numeric, "4294967295", { [pw]: "opaque" });
		const silent: unknown[] = [new Error(`${pw}=CANARY`)];
		Object.defineProperty(silent, Symbol.iterator, {
			value: function* () {},
		});
		for (const [label, cause] of [
			["function", fn],
			["nested function", nested],
			["numeric non-index key", numeric],
			["overridden iterator", silent],
		] as const) {
			const outer = new Error("request failed", { cause });
			assert.equal(causeChainNeedsRedaction(outer), true, label);
			assert.equal(classifyClusterError(outer).cause, undefined, label);
		}
	});

	test("a non-enumerable credential-named property drops the cause", () => {
		for (const name of ["clientSecret", "Authorization"]) {
			const cause: Record<string, unknown> = {};
			Object.defineProperty(cause, name, {
				value: "opaque",
				enumerable: false,
			});
			const outer = new Error("request failed", { cause });
			assert.equal(causeChainNeedsRedaction(outer), true, name);
			assert.equal(classifyClusterError(outer).cause, undefined, name);
		}
	});

	test("credential-named metadata on an array or collection drops the cause", () => {
		const causes: unknown[] = [
			Object.assign([], { password: "opaque" }),
			Object.assign(new Map(), { password: "opaque" }),
			Object.assign(new Set(), { clientSecret: "opaque" }),
		];
		for (const cause of causes) {
			const outer = new Error("request failed", { cause });
			assert.equal(causeChainNeedsRedaction(outer), true);
			assert.equal(classifyClusterError(outer).cause, undefined);
		}
	});

	test("index-like or metadata keys on collections, URLs and responses drop the cause", () => {
		const secret = ["pass", "word"].join("");
		const causes: unknown[] = [
			Object.assign(new Map(), { 0: { [secret]: "x" } }),
			Object.assign(new Set(), { 0: { [secret]: "x" } }),
			Object.assign(new URL("https://h/"), { [secret]: "x" }),
			Object.assign(new Response(null), {
				config: { headers: { Authorization: "Bearer abcdefghijklmnop" } },
			}),
		];
		for (const cause of causes) {
			const outer = new Error("request failed", { cause });
			assert.equal(causeChainNeedsRedaction(outer), true);
			assert.equal(classifyClusterError(outer).cause, undefined);
		}
		const plain = new Error("request failed", {
			cause: new URL("https://h/"),
		});
		assert.equal(causeChainNeedsRedaction(plain), false);
	});

	test("symbol-keyed state holding a credential drops the cause", () => {
		const cause = { [Symbol("state")]: { password: "opaque" } };
		const outer = new Error("request failed", { cause });
		assert.equal(causeChainNeedsRedaction(outer), true);
		assert.equal(classifyClusterError(outer).cause, undefined);
		const plain = new Error("request failed", {
			cause: { [Symbol("state")]: { retries: 2 } },
		});
		assert.equal(causeChainNeedsRedaction(plain), false);
	});

	test("a binary view or buffer in a cause drops the cause without enumerating it", () => {
		for (const bytes of [
			Buffer.alloc(1_000_000),
			new Uint8Array(1_000_000),
			new DataView(new ArrayBuffer(16)),
			new ArrayBuffer(16),
		]) {
			const outer = new Error("request failed", { cause: { body: bytes } });
			assert.equal(causeChainNeedsRedaction(outer), true);
			assert.equal(classifyClusterError(outer).cause, undefined);
		}
	});

	test("a cause wider than the property budget drops the cause", () => {
		const wide: Record<string, unknown> = {};
		for (let i = 0; i < 5000; i++) wide[`k${i}`] = "x";
		const outer = new Error("request failed", { cause: wide });
		assert.equal(causeChainNeedsRedaction(outer), true);
		const narrow = new Error("request failed", { cause: { a: "x" } });
		assert.equal(causeChainNeedsRedaction(narrow), false);
	});

	test("a nested URL with userinfo drops the cause", () => {
		const outer = new Error("request failed", {
			cause: { requestUrl: new URL("https://user:pw@host.example/") },
		});
		assert.equal(causeChainNeedsRedaction(outer), true);
		const top = new Error("x", { cause: new URL("https://u:p@h.example/") });
		assert.equal(causeChainNeedsRedaction(top), true);
		const clean = new Error("x", {
			cause: { requestUrl: new URL("https://host.example/") },
		});
		assert.equal(causeChainNeedsRedaction(clean), false);
	});

	test("Headers, URLSearchParams, Map and Set entries are checked", () => {
		const wrap = (cause: unknown) => new Error("request failed", { cause });
		assert.equal(
			causeChainNeedsRedaction(
				wrap({ headers: new Headers({ authorization: "Bearer s3cr3t" }) }),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				wrap({ params: new URLSearchParams("client_secret=abc") }),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(wrap({ m: new Map([["password", "pw"]]) })),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				wrap({ s: new Set(["https://u:p@h.example/"]) }),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				wrap({
					headers: new Headers({ accept: "application/json" }),
					params: new URLSearchParams("page=1"),
				}),
			),
			false,
		);
	});

	test("object-valued Map keys are traversed", () => {
		const wrap = (cause: unknown) => new Error("request failed", { cause });
		assert.equal(
			causeChainNeedsRedaction(
				wrap({ m: new Map([[new URL("https://u:p@h.example/"), 1]]) }),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(wrap({ m: new Map([[{ password: "pw" }, 1]]) })),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(wrap({ m: new Map([[{ id: 1 }, 1]]) })),
			false,
		);
	});

	test("header tuples and native Request/Response causes are checked", () => {
		const wrap = (cause: unknown) => new Error("request failed", { cause });
		const token = ["Bearer", "CANARY"].join(" ");
		assert.equal(
			causeChainNeedsRedaction(wrap({ headers: [["Authorization", token]] })),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(wrap({ headers: [["Cookie", "a=b"]] })),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(wrap({ headers: [["accept", "json"]] })),
			false,
		);
		assert.equal(
			causeChainNeedsRedaction(
				wrap(
					new Request("http://localhost/", {
						headers: { Authorization: token },
					}),
				),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				new Error("x", {
					cause: new Request("http://localhost/?access_token=abc"),
				}),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				wrap(new Response(null, { headers: { "Set-Cookie": "s=1" } })),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(wrap(new Request("http://localhost/"))),
			false,
		);
	});

	test("throwing getters on credential-named properties fail closed", () => {
		for (const name of ["password", "Authorization", "cause", "errors"]) {
			const cause = {};
			Object.defineProperty(cause, name, {
				enumerable: true,
				get() {
					throw new Error("boom");
				},
			});
			assert.equal(
				causeChainNeedsRedaction(new Error("x", { cause })),
				true,
				name,
			);
		}
	});

	test("plain-object header records with a credential header drop the cause", () => {
		const wrap = (cause: unknown) => new Error("request failed", { cause });
		for (const name of [
			"Authorization",
			"proxy-authorization",
			"Cookie",
			"Set-Cookie",
			"X-API-Key",
		])
			assert.equal(
				causeChainNeedsRedaction(
					wrap({ config: { headers: { [name]: "v" } } }),
				),
				true,
				name,
			);
		assert.equal(
			causeChainNeedsRedaction(
				wrap({
					config: {
						headers: { Accept: "application/json", Authorization: "" },
					},
				}),
			),
			false,
		);
	});

	test("object-valued errors with a credential drop the cause", () => {
		const outer = new Error("request failed", {
			cause: { errors: { clientSecret: "abc" } },
		});
		assert.equal(causeChainNeedsRedaction(outer), true);
		const urlErr = new Error("request failed", {
			cause: { errors: { detail: "see https://u:p@h.example/" } },
		});
		assert.equal(causeChainNeedsRedaction(urlErr), true);
	});

	test("a credential-named property on a cause drops the cause", () => {
		const cause = Object.assign(new Error("token request failed"), {
			clientSecret: SECRET,
		});
		const outer = new Error("fetch failed", { cause });
		assert.equal(causeChainNeedsRedaction(outer), true);
		assert.equal(classifyClusterError(outer).cause, undefined);
	});

	test("a credential-named property on an aggregate member drops the cause", () => {
		const member = Object.assign(new Error("connect failed"), {
			password: SECRET,
		});
		const outer = new Error("fetch failed", {
			cause: new AggregateError([new Error("ok"), member], "all failed"),
		});
		assert.equal(causeChainNeedsRedaction(outer), true);
		assert.equal(classifyClusterError(outer).cause, undefined);
	});

	test("a non-credential property does not count", () => {
		const cause = Object.assign(new Error("boom"), { clientId: "abc" });
		assert.equal(causeChainNeedsRedaction(new Error("x", { cause })), false);
	});

	test("a credential URL in a nested AggregateError member drops the cause", () => {
		const member = new Error(`connect failed for http://u:${SECRET}@host:1/`);
		const outer = new Error("fetch failed", {
			cause: new AggregateError(
				[new Error("ok"), new AggregateError([member])],
				"all failed",
			),
		});
		assert.equal(causeChainNeedsRedaction(outer), true);
		const result = classifyClusterError(outer);
		assert.equal(result.cause, undefined);
		assert.ok(!JSON.stringify(result.toJSON()).includes(SECRET));
	});

	test("an unterminated quoted value ending in a backslash is redacted", () => {
		assert.equal(
			redactSecretAssignments(`secret="${SECRET}\\`),
			'secret="***"',
		);
		assert.equal(
			redactSecretAssignments(`secret='${SECRET}\\\nnext`),
			"secret='***'\nnext",
		);
	});

	test("direct type and instance fields of a cause are checked", () => {
		for (const field of ["type", "instance"]) {
			const inner = Object.assign(new Error("problem"), {
				[field]: `http://u:${SECRET}@host/x`,
			});
			assert.equal(
				causeChainNeedsRedaction(new Error("outer", { cause: inner })),
				true,
			);
		}
	});

	test("array-valued causes and nested arrays in errors are traversed", () => {
		const leaf = new Error(`password=${SECRET}`);
		assert.equal(
			causeChainNeedsRedaction(new Error("outer", { cause: [leaf] })),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				new Error("outer", { cause: [[`password=${SECRET}`]] }),
			),
			true,
		);
		const agg = Object.assign(new Error("agg"), { errors: [[leaf]] });
		assert.equal(
			causeChainNeedsRedaction(new Error("outer", { cause: agg })),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				new Error("outer", { cause: [new Error("fine")] }),
			),
			false,
		);
	});

	test("a native ERR_INVALID_URL keeps its rejected URL in input", () => {
		let inner: unknown;
		try {
			new URL(`http://u:${SECRET}@[bad`);
		} catch (e) {
			inner = e;
		}
		assert.ok(inner instanceof Error);
		assert.ok(!inner.message.includes(SECRET));
		assert.equal(
			causeChainNeedsRedaction(new Error("Request failed", { cause: inner })),
			true,
		);
	});

	test("a string cause and a string aggregate member are checked", () => {
		assert.equal(
			causeChainNeedsRedaction(
				new Error("outer", { cause: `password=${SECRET}` }),
			),
			true,
		);
		assert.equal(
			causeChainNeedsRedaction(
				new Error("outer", {
					cause: new AggregateError([`password=${SECRET}`], "x"),
				}),
			),
			true,
		);
	});

	test("a cause chain too large to inspect is dropped", () => {
		let deep: Error = new Error("leaf");
		for (let i = 0; i < 20; i++) deep = new Error(`l${i}`, { cause: deep });
		assert.equal(causeChainNeedsRedaction(deep), true);
		const wide = new AggregateError(
			Array.from({ length: 1000 }, () => new Error("x")),
			"x",
		);
		assert.equal(causeChainNeedsRedaction(wide), true);
	});

	test("a credential in any own string property drops the cause", () => {
		const withUrl = Object.assign(new Error("x"), {
			url: "http://user:pw@host/",
		});
		assert.equal(causeChainNeedsRedaction(withUrl), true);
		const withBody = Object.assign(new Error("x"), {
			body: "grant_type=x&client_secret=abc123",
		});
		assert.equal(causeChainNeedsRedaction(withBody), true);
	});

	test("a credential in a nested plain object drops the cause", () => {
		const nested = Object.assign(new Error("x"), {
			config: { auth: { clientSecret: "abc123" } },
		});
		assert.equal(causeChainNeedsRedaction(nested), true);
		const nestedUrl = new Error("outer", {
			cause: Object.assign(new Error("y"), {
				request: { href: "https://user:pw@host.example/" },
			}),
		});
		assert.equal(causeChainNeedsRedaction(nestedUrl), true);
	});

	test("a clean cause chain is kept", () => {
		const outer = new Error("fetch failed", {
			cause: new AggregateError([new Error("connect ECONNREFUSED")], "x"),
		});
		assert.equal(causeChainNeedsRedaction(outer), false);
		assert.equal(classifyClusterError(outer).cause, outer);
	});
});
