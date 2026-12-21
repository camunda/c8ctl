/**
 * The raw HTTP transport (`src/services/raw-request.ts`): its services
 * contract, driven through `ctx.fetch` so no server is needed —
 * authentication (basic, OAuth, custom headers), the retry policy,
 * cancellation, HTTP error classification and the response-size limit.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	C8ctlError,
	redactRequestUrl as redactUrl,
	redactText as redactUrls,
} from "../../src/core/index.ts";
import { rawRequest, rawResponse } from "../../src/services/raw-request.ts";

interface Call {
	url: string;
	method: string;
	headers: Headers;
	body?: string;
	redirect?: RequestInit["redirect"];
}

function mockFetch(respond: (call: Call, n: number) => Response) {
	const calls: Call[] = [];
	const fetch = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			...(init?.redirect && { redirect: init.redirect }),
			...(typeof init?.body === "string" && { body: init.body }),
		};
		calls.push(call);
		return respond(call, calls.length);
	};
	return { calls, fetch };
}

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function code(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof C8ctlError, String(error));
		return error.code;
	}
	assert.fail("expected a C8ctlError");
}

const URL_ = "http://api.test/things";

describe("rawRequest: authentication", () => {
	test("basic auth and custom headers are sent", async () => {
		const { calls, fetch } = mockFetch(() => json({ ok: true }));
		const result = await rawRequest(
			{
				method: "GET",
				url: URL_,
				auth: {
					baseUrl: "http://ignored.test",
					username: "u",
					password: "p",
					headers: { "x-tenant": "t1" },
				},
			},
			{ fetch },
		);
		assert.deepStrictEqual(result, { ok: true });
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(
			calls[0].headers.get("authorization"),
			`Basic ${Buffer.from("u:p").toString("base64")}`,
		);
		assert.strictEqual(calls[0].headers.get("x-tenant"), "t1");
		assert.strictEqual(calls[0].url, URL_);
	});

	test("a profile Content-Type is kept with basic or OAuth auth", async () => {
		for (const credentials of [
			{ username: "u", password: "p" },
			{
				clientId: "id",
				clientSecret: "s",
				oAuthUrl: "http://auth.test/token",
			},
		]) {
			const { calls, fetch } = mockFetch((call) =>
				call.url === "http://auth.test/token"
					? json({ access_token: "tok", expires_in: 300 })
					: json({ ok: true }),
			);
			await rawRequest(
				{
					method: "PATCH",
					url: URL_,
					body: { a: 1 },
					auth: {
						baseUrl: "http://ignored.test",
						...credentials,
						headers: { "Content-Type": "application/merge-patch+json" },
					},
				},
				{ fetch },
			);
			const api = calls.find((c) => c.url === URL_);
			assert.strictEqual(
				api?.headers.get("content-type"),
				"application/merge-patch+json",
			);
		}
	});

	test("custom headers are sent without credentials", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		await rawRequest(
			{
				method: "GET",
				url: URL_,
				auth: { baseUrl: "http://x.test", headers: { "x-key": "k" } },
			},
			{ fetch },
		);
		assert.strictEqual(calls[0].headers.get("x-key"), "k");
		assert.strictEqual(calls[0].headers.get("authorization"), null);
	});

	test("a request with credentials does not follow a redirect", async () => {
		const { calls, fetch } = mockFetch(
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "http://evil.test/x" },
				}),
		);
		assert.strictEqual(
			await code(
				rawRequest(
					{
						method: "GET",
						url: URL_,
						auth: { baseUrl: "http://x.test", headers: { "x-key": "k" } },
					},
					{ fetch },
				),
			),
			"request-rejected",
		);
		assert.strictEqual(calls.length, 1);
	});

	test("caller-supplied headers do not follow a redirect", async () => {
		const { calls, fetch } = mockFetch(
			() =>
				new Response(null, {
					status: 307,
					headers: { location: "http://evil.test/x" },
				}),
		);
		assert.strictEqual(
			await code(
				rawRequest(
					{ method: "GET", url: URL_, headers: { "X-API-Key": "k" } },
					{ fetch },
				),
			),
			"request-rejected",
		);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].redirect, "manual");
	});

	test("accept and if-none-match headers follow a redirect", async () => {
		const { calls, fetch } = mockFetch(() => {
			const res = json({ ok: true });
			Object.defineProperty(res, "url", { value: "http://other.test/final" });
			return res;
		});
		const res = await rawResponse(
			{
				method: "GET",
				url: URL_,
				headers: { Accept: "application/yaml", "if-none-match": '"e1"' },
			},
			{ fetch },
		);
		assert.strictEqual(calls[0].redirect, undefined);
		assert.strictEqual(res.url, "http://other.test/final");
	});

	test("credentialed: true still refuses a redirect with only accept", async () => {
		const { calls, fetch } = mockFetch(
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "http://other.test/x" },
				}),
		);
		assert.strictEqual(
			await code(
				rawRequest(
					{
						method: "GET",
						url: URL_,
						headers: { accept: "application/json" },
						credentialed: true,
					},
					{ fetch },
				),
			),
			"request-rejected",
		);
		assert.strictEqual(calls[0].redirect, "manual");
	});

	test("the OAuth token request does not follow a redirect", async () => {
		const { calls, fetch } = mockFetch(
			() =>
				new Response(null, {
					status: 308,
					headers: { location: "http://evil.test/token" },
				}),
		);
		assert.notStrictEqual(
			await code(
				rawRequest(
					{
						method: "GET",
						url: URL_,
						auth: {
							baseUrl: "http://x.test",
							clientId: "id",
							clientSecret: "secret",
							oAuthUrl: "http://idp.test/token",
						},
					},
					{ fetch },
				),
			),
			undefined,
		);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].redirect, "manual");
	});

	test("OAuth client credentials fetch a token and send it as bearer", async () => {
		const { calls, fetch } = mockFetch((call) =>
			new URL(call.url).host === "idp.test"
				? json({ access_token: "tok", expires_in: 300, token_type: "Bearer" })
				: json({}),
		);
		await rawRequest(
			{
				method: "GET",
				url: URL_,
				auth: {
					baseUrl: "http://x.test",
					clientId: "id",
					clientSecret: "secret",
					oAuthUrl: "http://idp.test/token",
					audience: "aud",
				},
			},
			{ fetch },
		);
		const api = calls.find((c) => c.url === URL_);
		assert.ok(api, "the API was called");
		assert.strictEqual(api.headers.get("authorization"), "Bearer tok");
	});

	test("no auth sends no authorization header", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		await rawRequest({ method: "GET", url: URL_ }, { fetch });
		assert.strictEqual(calls[0].headers.get("authorization"), null);
	});
});

describe("rawRequest: bodies", () => {
	test("an empty JSON object is sent as JSON", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		await rawRequest({ method: "POST", url: URL_, body: {} }, { fetch });
		assert.strictEqual(calls[0].body, "{}");
		assert.strictEqual(
			calls[0].headers.get("content-type"),
			"application/json",
		);
	});
});

describe("rawRequest: retries", () => {
	test("a GET is retried on 503 up to its attempts", async () => {
		const { calls, fetch } = mockFetch((_c, n) =>
			n < 2 ? json({ title: "busy" }, 503) : json({ ok: 1 }),
		);
		const result = await rawRequest(
			{ method: "GET", url: URL_, attempts: 3 },
			{ fetch },
		);
		assert.deepStrictEqual(result, { ok: 1 });
		assert.strictEqual(calls.length, 2);
	});

	test("a POST is never retried", async () => {
		const { calls, fetch } = mockFetch(() => json({}, 503));
		await code(
			rawRequest(
				{ method: "POST", url: URL_, body: {}, attempts: 3 },
				{ fetch },
			),
		);
		assert.strictEqual(calls.length, 1);
	});

	test("a 4xx is not retried", async () => {
		const { calls, fetch } = mockFetch(() => json({}, 400));
		await code(
			rawRequest({ method: "GET", url: URL_, attempts: 3 }, { fetch }),
		);
		assert.strictEqual(calls.length, 1);
	});
});

describe("rawRequest: errors", () => {
	for (const [status, expected] of [
		[401, "unauthorized"],
		[403, "forbidden"],
		[404, "not-found"],
	] as const) {
		test(`HTTP ${status} is ${expected}`, async () => {
			const { fetch } = mockFetch(() =>
				json({ title: "x", detail: "y" }, status),
			);
			assert.strictEqual(
				await code(rawRequest({ method: "GET", url: URL_ }, { fetch })),
				expected,
			);
		});
	}

	test("a connection failure is connection-failed and names the server", async () => {
		const fetch = async (): Promise<Response> => {
			// What undici throws when nothing listens on the port.
			throw new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			});
		};
		try {
			await rawRequest({ method: "GET", url: URL_ }, { fetch });
			assert.fail("expected a failure");
		} catch (error) {
			assert.ok(error instanceof C8ctlError);
			assert.strictEqual(error.code, "connection-failed");
			assert.match(error.message, /api\.test/);
		}
	});

	test("a bad URL is invalid-input and sends nothing", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		assert.strictEqual(
			await code(rawRequest({ method: "GET", url: "file:///etc" }, { fetch })),
			"invalid-input",
		);
		assert.strictEqual(calls.length, 0);
	});
});

describe("rawRequest: cancellation and limits", () => {
	test("an aborted signal sends nothing", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		const controller = new AbortController();
		controller.abort();
		assert.strictEqual(
			await code(
				rawRequest(
					{ method: "GET", url: URL_ },
					{ fetch, signal: controller.signal },
				),
			),
			"cancelled",
		);
		assert.strictEqual(calls.length, 0);
	});

	test("a response over maxResponseBytes is response-too-large", async () => {
		const { fetch } = mockFetch(
			() =>
				new Response("x".repeat(100), {
					headers: { "content-type": "text/plain" },
				}),
		);
		assert.strictEqual(
			await code(
				rawResponse(
					{ method: "GET", url: URL_, maxResponseBytes: 10 },
					{ fetch },
				),
			),
			"response-too-large",
		);
	});
});

describe("rawRequest: refuseDowngradeRedirects", () => {
	const hops = (statuses: number[]) => {
		const seen: {
			url: string;
			method?: string;
			body?: unknown;
			redirect?: string;
		}[] = [];
		let cancelled = 0;
		const fetch: typeof globalThis.fetch = async (input, init) => {
			seen.push({
				url: String(input),
				method: init?.method,
				body: init?.body,
				redirect: init?.redirect,
			});
			const status = statuses[seen.length - 1];
			if (status === undefined) return new Response("{}", { status: 200 });
			const body = new ReadableStream({
				cancel: () => {
					cancelled++;
				},
			});
			const headers: Record<string, string> =
				status === 0 ? {} : { location: "http://evil.example/x" };
			return new Response(body, { status: status || 302, headers });
		};
		return { fetch, seen, cancelled: () => cancelled };
	};

	for (const status of [301, 302, 303]) {
		test(`a POST that gets ${status} continues as a GET without a body`, async () => {
			const h = hops([status]);
			await rawRequest(
				{
					method: "POST",
					url: "http://example.com/a",
					body: { a: 1 },
					refuseDowngradeRedirects: true,
				},
				{ fetch: h.fetch },
			);
			assert.strictEqual(h.seen[1].method, "GET");
			assert.strictEqual(h.seen[1].body, undefined);
		});
	}

	test("a POST that gets 307 keeps its method and body", async () => {
		const h = hops([307]);
		await rawRequest(
			{
				method: "POST",
				url: "http://example.com/a",
				body: { a: 1 },
				refuseDowngradeRedirects: true,
			},
			{ fetch: h.fetch },
		);
		assert.strictEqual(h.seen[1].method, "POST");
		assert.notStrictEqual(h.seen[1].body, undefined);
	});

	for (const status of [300, 305, 306]) {
		test(`a ${status} is not followed, like fetch`, async () => {
			const seen: string[] = [];
			const fetch: typeof globalThis.fetch = async (input) => {
				seen.push(String(input));
				return seen.length === 1
					? new Response("", {
							status,
							headers: { location: "http://example.com/b" },
						})
					: new Response("{}", { status: 200 });
			};
			await assert.rejects(
				rawRequest(
					{
						method: "GET",
						url: "http://example.com/a",
						refuseDowngradeRedirects: true,
					},
					{ fetch },
				),
			);
			assert.deepStrictEqual(seen, ["http://example.com/a"]);
		});
	}

	for (const target of [
		"data:application/json,{}",
		"file:///etc/passwd",
		"blob:http://example.com/x",
		"ftp://example.com/x",
	]) {
		test(`refuses an http redirect to ${target.split(":")[0]}:`, async () => {
			const seen: string[] = [];
			const fetch: typeof globalThis.fetch = async (input) => {
				seen.push(String(input));
				return seen.length === 1
					? new Response("", { status: 302, headers: { location: target } })
					: new Response("{}", { status: 200 });
			};
			await assert.rejects(
				rawRequest(
					{
						method: "GET",
						url: "http://example.com/a",
						refuseDowngradeRedirects: true,
						redirectErrorField: "spec",
					},
					{ fetch },
				),
				(error: unknown) =>
					error instanceof C8ctlError &&
					error.code === "request-rejected" &&
					error.field === "spec",
			);
			assert.deepStrictEqual(seen, ["http://example.com/a"]);
		});
	}

	test("a malformed Location is request-rejected and is not followed", async () => {
		const seen: string[] = [];
		const fetch: typeof globalThis.fetch = async (input) => {
			seen.push(String(input));
			return seen.length === 1
				? new Response("", {
						status: 302,
						headers: { location: "http://[not-a-host/x" },
					})
				: new Response("{}", { status: 200 });
		};
		await assert.rejects(
			rawRequest(
				{
					method: "GET",
					url: "http://example.com/a",
					refuseDowngradeRedirects: true,
					redirectErrorField: "spec",
				},
				{ fetch },
			),
			(error: unknown) =>
				error instanceof C8ctlError &&
				error.code === "request-rejected" &&
				error.field === "spec" &&
				error.message.includes("http://[not-a-host/x"),
		);
		assert.deepStrictEqual(seen, ["http://example.com/a"]);
	});

	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		test(`a ${method} that gets 303 continues as a GET without a body or Content-Type`, async () => {
			const seen: { method?: string; body?: unknown; headers: Headers }[] = [];
			const fetch: typeof globalThis.fetch = async (_input, init) => {
				seen.push({
					method: init?.method,
					body: init?.body,
					headers: new Headers(init?.headers),
				});
				return seen.length === 1
					? new Response("", {
							status: 303,
							headers: { location: "/b" },
						})
					: new Response("{}", { status: 200 });
			};
			await rawRequest(
				{
					method,
					url: "http://example.com/a",
					body: { a: 1 },
					refuseDowngradeRedirects: true,
				},
				{ fetch },
			);
			assert.strictEqual(seen.length, 2);
			assert.strictEqual(
				seen[0].headers.get("content-type"),
				"application/json",
			);
			assert.strictEqual(seen[1].method, "GET");
			assert.strictEqual(seen[1].body, undefined);
			assert.strictEqual(seen[1].headers.get("content-type"), null);
		});
	}

	test("cancels a rejected redirect's body", async () => {
		for (const [url, statuses] of [
			["https://example.com/a", [302]],
			["http://example.com/a", [0]],
		] as const) {
			const h = hops([...statuses]);
			await assert.rejects(
				rawRequest(
					{ method: "GET", url, refuseDowngradeRedirects: true },
					{ fetch: h.fetch },
				),
			);
			assert.strictEqual(h.cancelled(), 1);
			assert.strictEqual(h.seen[0].redirect, "manual");
		}
	});
});

describe("redactUrls: query redaction", () => {
	test("redacts a secret parameter and keeps the others", () => {
		assert.strictEqual(
			redactUrls("see ?a=1&token=abc;b=2"),
			"see ?a=1&token=***;b=2",
		);
	});

	test("runs in linear time on many delimiters without '='", () => {
		const input = `&${";!".repeat(200_000)}`;
		const started = Date.now();
		assert.strictEqual(redactUrls(input), input);
		assert.ok(Date.now() - started < 1000);
	});
});

describe("redactUrl / redactUrls: robust userinfo redaction", () => {
	test("a parseable URL has its userinfo stripped via the URL API", () => {
		assert.strictEqual(
			redactUrl("https://user:pass@host.example/a?b=1"),
			"https://***@host.example/a?b=***",
		);
	});

	test("a password with a slash is redacted textually, host kept", () => {
		const out = redactUrl("https://u:p/w@host.example/x");
		assert.ok(!out.includes("p/w"), out);
		assert.ok(out.includes("@host.example"), out);
	});

	test("a semicolon-separated list masks every userinfo", () => {
		// Fail closed: the first password may run on to the last `@`, so
		// the hosts before it are masked too; the later ones stay.
		const out = redactUrls(
			"https://a:s1@h1.example;https://c:s2;x@h2.example/p;https://h3.example",
		);
		assert.ok(!/s1|s2/.test(out), out);
		assert.ok(out.includes("h2.example"), out);
		assert.ok(out.includes("https://h3.example"), out);
	});

	test("whitespace and quotes around and inside the URL", () => {
		const out = redactUrls(
			`failed: "https://user:pa ss'q@host.example/x" then 'other text'`,
		);
		assert.ok(!/pa ss|q@|user/.test(out.replace("@host", "")), out);
		assert.ok(out.startsWith('failed: "https://***@host.example/x"'), out);
		assert.ok(out.endsWith("then 'other text'"), out);
	});

	test("an @ after the authority does not swallow surrounding text", () => {
		const out = redactUrls(
			"GET https://host.example/a fails; mail me@x.example",
		);
		assert.strictEqual(
			out,
			"GET https://host.example/a fails; mail me@x.example",
		);
	});

	test("an '@' after whitespace in the authority fails closed (#1493)", () => {
		// The free-text rule cannot tell a password with a space from a URL
		// followed by prose with an email, so it masks: over-redacting prose
		// is safe, leaking `alice:123 456` is not. A path ends the URL first.
		for (const input of [
			"GET https://host:8080 failed; contact ops@corp.com",
			"GET https://host failed; contact ops@corp.com",
		]) {
			assert.strictEqual(redactUrls(input), "GET https://***@corp.com");
		}
		assert.strictEqual(
			redactUrls("GET https://host/x failed; contact ops@corp.com"),
			"GET https://host/x failed; contact ops@corp.com",
		);
	});

	test("free text without a scheme containing an email is left as is", () => {
		for (const input of ["Maintained by team@camunda.com", "user:pw@host"]) {
			assert.strictEqual(redactUrls(input), input);
		}
	});

	test("a single value without a scheme is still redacted by redactUrl", () => {
		assert.strictEqual(redactUrl("user:pw@host.example"), "***@host.example");
	});

	test("a secret parameter of a single URL is masked past whitespace", () => {
		for (const [input, leaked] of [
			["https://api.example/spec?auth=Bearer secret-suffix", "secret-suffix"],
			["/api;token=alpha beta", "beta"],
			["/api?x=1&key=a b c#frag", "b c"],
		] as const) {
			const out = redactUrl(input);
			assert.ok(!out.includes(leaked), `${input} -> ${out}`);
			assert.ok(out.includes("=***"), `${input} -> ${out}`);
		}
	});

	test("token-like query parameters are masked in text", () => {
		assert.strictEqual(
			redactUrls("see https://h.example/p?access_token=abc;x=1"),
			"see https://h.example/p?access_token=***;x=1",
		);
	});
});

describe("redirect errors redact credentials in Location", () => {
	for (const location of [
		"http://user:s3cret@evil.example/x",
		"http://[bad:s3cret@host/x",
		"http://u:s3 cr;et@evil.example/x",
	]) {
		test(`Location ${JSON.stringify(location)} never leaks its password`, async () => {
			const fetch: typeof globalThis.fetch = async () =>
				new Response("", { status: 302, headers: { location } });
			await assert.rejects(
				rawRequest(
					{
						method: "GET",
						url: "https://example.com/a",
						refuseDowngradeRedirects: true,
					},
					{ fetch },
				),
				(error: unknown) =>
					error instanceof C8ctlError &&
					error.code === "request-rejected" &&
					!error.message.includes("s3") &&
					!error.message.includes("cr;et"),
			);
		});
	}
});

describe("rawRequest: URLs, bodies and response decoding", () => {
	test("a relative URL is invalid-input and sends nothing", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		assert.strictEqual(
			await code(rawRequest({ method: "GET", url: "/things" }, { fetch })),
			"invalid-input",
		);
		assert.strictEqual(calls.length, 0);
	});

	test("a GET with a binary body is invalid-input and sends nothing", async () => {
		const { calls, fetch } = mockFetch(() => json({}));
		assert.strictEqual(
			await code(
				rawRequest(
					{ method: "GET", url: URL_, body: new Uint8Array([1, 2]) },
					{ fetch },
				),
			),
			"invalid-input",
		);
		assert.strictEqual(calls.length, 0);
	});

	test("binary, Blob and text bodies get their content type", async () => {
		const bodies: Array<[unknown, string]> = [
			[new Uint8Array([1, 2]), "application/octet-stream"],
			[new Blob(["x"], { type: "text/csv" }), "text/csv"],
			[new Blob(["x"]), "application/octet-stream"],
			["plain", "text/plain"],
		];
		for (const [body, type] of bodies) {
			const { calls, fetch } = mockFetch(() => new Response(null));
			await rawRequest({ method: "POST", url: URL_, body }, { fetch });
			assert.strictEqual(calls[0]?.headers.get("content-type"), type);
		}
	});

	test("a JSON response that does not parse is returned as text", async () => {
		const { fetch } = mockFetch(
			() =>
				new Response("{not json", {
					headers: { "content-type": "application/json" },
				}),
		);
		assert.strictEqual(
			await rawRequest({ method: "GET", url: URL_ }, { fetch }),
			"{not json",
		);
	});

	test("a text response is returned as a string, other types as bytes", async () => {
		const text = mockFetch(
			() => new Response("<a/>", { headers: { "content-type": "text/xml" } }),
		);
		assert.strictEqual(
			await rawRequest({ method: "GET", url: URL_ }, { fetch: text.fetch }),
			"<a/>",
		);
		const bin = mockFetch(
			() =>
				new Response(new Uint8Array([7]), {
					headers: { "content-type": "application/octet-stream" },
				}),
		);
		const bytes = await rawRequest(
			{ method: "GET", url: URL_ },
			{ fetch: bin.fetch },
		);
		assert.ok(bytes instanceof Uint8Array);
		assert.deepStrictEqual([...bytes], [7]);
	});

	test("a failed request with a non-JSON or malformed body is still classified", async () => {
		for (const [text, type] of [
			["oops", "text/plain"],
			["{bad", "application/problem+json"],
			["[1]", "application/json"],
		]) {
			const { fetch } = mockFetch(
				() =>
					new Response(text, {
						status: 400,
						headers: { "content-type": type },
					}),
			);
			assert.strictEqual(
				await code(rawRequest({ method: "POST", url: URL_ }, { fetch })),
				"request-rejected",
			);
		}
	});
});
