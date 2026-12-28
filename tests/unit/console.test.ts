/**
 * `c8ctl console`: one generated command per Camunda Console API operation,
 * named by `@camunda8/console-api`'s spec metadata, built by the same
 * catalogue engine as `cluster-api` and `hub`, and sent through the
 * generated Console service.
 *
 * - Coverage: every Console SDK operation has exactly one command, whose
 *   client method is the SDK's operation name.
 * - Requests: the service sends what the preview says, with a Console API
 *   client token (env-only credentials, audience api.cloud.camunda.io).
 * - Errors: configuration, 401/403/404 and token failures map to the
 *   error contract and never carry the response body.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { operations } from "@camunda8/console-api/operations";
import { specMetadata } from "@camunda8/console-api/spec-metadata";
import {
	classifyConsoleError,
	consoleBaseUrl,
} from "../../src/core/console-client.ts";
import { isC8ctlError } from "../../src/core/index.ts";
import {
	callConsoleOperation,
	callConsoleOperationByName,
	callConsoleOperationRequest,
	createConsoleServiceClient,
	isConsoleOperation,
} from "../../src/services/console-operations.ts";
import { consoleApiCatalog } from "../../src/utils/command-local/console-api-catalog.ts";
import { c8WithOptions, parseJson } from "../utils/cli.ts";

const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-console-test-"));
after(() => rmSync(dataDir, { recursive: true, force: true }));

function c8Console(extraEnv: Record<string, string>, ...args: string[]) {
	return c8WithOptions(
		{
			isolatedEnv: true,
			env: { HOME: dataDir, C8CTL_DATA_DIR: dataDir, ...extraEnv },
		},
		"console",
		...args,
	);
}

const ENV = {
	CAMUNDA_CONSOLE_CLIENT_ID: "console-id",
	CAMUNDA_CONSOLE_CLIENT_SECRET: "console-secret",
	CAMUNDA_CONSOLE_BASE_URL: "https://console.example.com",
	CAMUNDA_CONSOLE_OAUTH_URL: "https://login.example.com/oauth/token",
	CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
};

interface Seen {
	method: string;
	url: string;
	body?: unknown;
	authorization?: string | null;
}

/** A fetch that answers the token endpoint and records Console requests. */
function fakeFetch(
	respond: (request: Seen) => Response = () => Response.json({ ok: true }),
) {
	const seen: Seen[] = [];
	const tokenBodies: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		if (request.url === ENV.CAMUNDA_CONSOLE_OAUTH_URL) {
			tokenBodies.push(await request.text());
			return Response.json({
				access_token: "the-token",
				token_type: "Bearer",
				expires_in: 3600,
			});
		}
		const text = await request.text();
		const entry: Seen = {
			method: request.method,
			url: request.url,
			authorization: request.headers.get("authorization"),
			...(text ? { body: JSON.parse(text) } : {}),
		};
		seen.push(entry);
		return respond(entry);
	};
	return { fetchImpl, seen, tokenBodies };
}

describe("console catalog", () => {
	test("every Console SDK operation has exactly one command", () => {
		const methods = consoleApiCatalog.commands().map((c) => c.clientMethod);
		assert.deepStrictEqual([...methods].sort(), Object.keys(operations).sort());
		assert.strictEqual(new Set(methods).size, methods.length);
		assert.deepStrictEqual(consoleApiCatalog.exclusions(), []);
	});

	test("commands are named by the SDK's cli block, positionals by its path params", () => {
		for (const op of specMetadata.operations) {
			const command = consoleApiCatalog
				.commands()
				.find((c) => c.operationId === op.operationId);
			assert.ok(command, op.operationId);
			assert.strictEqual(command.clientMethod, op.methodName);
			assert.deepStrictEqual(command.command, op.cli?.command);
			assert.deepStrictEqual(command.positionals, op.pathParams);
			assert.ok(isConsoleOperation(command.clientMethod));
		}
	});

	test("no two commands share a path", () => {
		const paths = consoleApiCatalog
			.commands()
			.flatMap((c) => [c.command, ...c.aliases].map((p) => p.join(" ")));
		assert.strictEqual(new Set(paths).size, paths.length);
	});
});

describe("console services", () => {
	test("the preview needs no credentials and uses the configured address", () => {
		const preview = callConsoleOperationRequest(
			{ operation: "getCluster", input: { clusterUuid: "c1" } },
			undefined,
			{ env: { CAMUNDA_CONSOLE_BASE_URL: "https://console.example.com/" } },
		);
		assert.deepStrictEqual(
			{ method: preview.method, url: preview.url },
			{ method: "GET", url: "https://console.example.com/clusters/c1" },
		);
		const defaulted = callConsoleOperationRequest({
			operation: "getClusters",
			input: {},
		});
		assert.strictEqual(defaulted.url, "https://api.cloud.camunda.io/clusters");
	});

	test("an unknown operation or a dot-segment path parameter is invalid input", () => {
		for (const call of [
			() => callConsoleOperationRequest({ operation: "nope", input: {} }),
			() =>
				callConsoleOperationRequest({
					operation: "getCluster",
					input: { clusterUuid: ".." },
				}),
		]) {
			assert.throws(
				call,
				(e: unknown) => isC8ctlError(e) && e.code === "invalid-input",
			);
		}
	});

	test("an invalid base URL names its setting on live calls too", async () => {
		for (const base of [" ", "not a url"]) {
			await assert.rejects(
				createConsoleServiceClient({
					env: {
						CAMUNDA_CONSOLE_CLIENT_ID: "id",
						CAMUNDA_CONSOLE_CLIENT_SECRET: "secret",
						CAMUNDA_CONSOLE_BASE_URL: base,
					},
				}),
				(e: unknown) =>
					isC8ctlError(e) && e.field === "CAMUNDA_CONSOLE_BASE_URL",
			);
		}
	});

	test("sends the previewed request with a Console API client token", async () => {
		const { fetchImpl, seen, tokenBodies } = fakeFetch();
		const input = {
			clusterUuid: "c1",
			clientName: "my-client",
			permissions: ["Zeebe"],
		};
		await callConsoleOperationByName(
			{ operation: "createClient", input },
			{ env: ENV, fetch: fetchImpl },
		);
		const preview = callConsoleOperationRequest(
			{ operation: "createClient", input },
			undefined,
			{ env: ENV },
		);
		assert.strictEqual(seen.length, 1);
		assert.strictEqual(seen[0].method, preview.method);
		assert.strictEqual(seen[0].url, preview.url);
		assert.deepStrictEqual(seen[0].body, preview.body);
		assert.strictEqual(seen[0].authorization, "Bearer the-token");
		assert.match(tokenBodies[0] ?? "", /api\.cloud\.camunda\.io/);
	});

	test("an operation without parameters is called without input", async () => {
		const { fetchImpl, seen } = fakeFetch(() => Response.json([]));
		const result = await callConsoleOperation(
			{ operation: "getClusters" },
			{ env: ENV, fetch: fetchImpl },
		);
		assert.deepStrictEqual(result, []);
		assert.strictEqual(seen[0].url, "https://console.example.com/clusters");
	});

	test("missing credentials are an invalid connection", async () => {
		await assert.rejects(
			callConsoleOperation({ operation: "getClusters" }, { env: {} }),
			(e: unknown) =>
				isC8ctlError(e) &&
				e.code === "invalid-connection" &&
				/CAMUNDA_CONSOLE_CLIENT_ID/.test(e.message),
		);
	});

	for (const [status, code] of [
		[401, "unauthorized"],
		[403, "forbidden"],
		[404, "not-found"],
		[400, "request-rejected"],
	] as const) {
		test(`HTTP ${status} is ${code} and never carries the response body`, async () => {
			const { fetchImpl } = fakeFetch(() =>
				Response.json({ secret: "do-not-print" }, { status }),
			);
			await assert.rejects(
				callConsoleOperation(
					{ operation: "getCluster", input: { clusterUuid: "c1" } },
					{ env: ENV, fetch: fetchImpl },
				),
				(e: unknown) =>
					isC8ctlError(e) &&
					e.code === code &&
					!JSON.stringify({ ...e.toJSON(), cause: e.cause }).includes(
						"do-not-print",
					),
			);
		});
	}

	for (const [name, error] of [
		[
			"a dropped connection",
			Object.assign(new Error("fetch failed"), { name: "NetworkSdkError" }),
		],
		[
			"HTTP 502",
			Object.assign(new Error("HTTP 502"), {
				name: "HttpSdkError",
				status: 502,
			}),
		],
		[
			"HTTP 500",
			Object.assign(new Error("HTTP 500"), {
				name: "HttpSdkError",
				status: 500,
			}),
		],
		[
			"HTTP 503",
			Object.assign(new Error("HTTP 503"), {
				name: "HttpSdkError",
				status: 503,
			}),
		],
		[
			"a response the SDK rejects",
			Object.assign(new Error("bad shape"), {
				name: "ValidationSdkError",
				side: "response",
			}),
		],
		[
			"HTTP 504",
			Object.assign(new Error("HTTP 504"), {
				name: "HttpSdkError",
				status: 504,
			}),
		],
	] as const) {
		test(`${name} on a write is outcome-unknown, on a read is not`, () => {
			assert.strictEqual(
				classifyConsoleError(error, "POST").code,
				"outcome-unknown",
			);
			assert.strictEqual(
				classifyConsoleError(error, "DELETE").code,
				"outcome-unknown",
			);
			assert.notStrictEqual(
				classifyConsoleError(error, "GET").code,
				"outcome-unknown",
			);
		});
	}

	test("a token failure on a write is never outcome-unknown", () => {
		const error = Object.assign(new Error("token"), {
			name: "AuthSdkError",
			status: 502,
		});
		assert.strictEqual(
			classifyConsoleError(error, "POST").code,
			"connection-failed",
		);
	});

	test("the base URL resolver: trimmed, no trailing slash, empty is invalid", () => {
		assert.strictEqual(consoleBaseUrl({}), "https://api.cloud.camunda.io");
		assert.strictEqual(
			consoleBaseUrl({ CAMUNDA_CONSOLE_BASE_URL: "" }),
			"https://api.cloud.camunda.io",
		);
		assert.strictEqual(
			consoleBaseUrl({
				CAMUNDA_CONSOLE_BASE_URL: " https://x.example.com/proxy/ ",
			}),
			"https://x.example.com/proxy",
		);
		for (const value of [
			"   ",
			"/",
			" // ",
			"https:",
			"https:/",
			"http:///api",
			"api.example.com",
			"/relative/path",
			"ftp://console.example.com",
			"https://x.example.com/proxy?mode=normal",
			"https://x.example.com/proxy#section",
			"https://x.example.com/proxy?",
		]) {
			assert.throws(
				() => consoleBaseUrl({ CAMUNDA_CONSOLE_BASE_URL: value }),
				(e: unknown) => isC8ctlError(e) && e.code === "invalid-connection",
			);
		}
	});

	test("the live request goes where the preview says, even with padding", async () => {
		const { fetchImpl, seen } = fakeFetch();
		const env = {
			...ENV,
			CAMUNDA_CONSOLE_BASE_URL: " https://console.example.com/proxy/ ",
		};
		const input = { clusterUuid: "c1" };
		await callConsoleOperation(
			{ operation: "getCluster", input },
			{ env, fetch: fetchImpl },
		);
		const preview = callConsoleOperationRequest(
			{ operation: "getCluster", input },
			undefined,
			{ env },
		);
		assert.strictEqual(seen[0].url, preview.url);
		assert.strictEqual(
			seen[0].url,
			"https://console.example.com/proxy/clusters/c1",
		);
	});

	test("an HTTP error keeps only its status, never the response detail", () => {
		const error = Object.assign(new Error("HTTP 400: plain-dummy-value"), {
			name: "HttpSdkError",
			status: 400,
			title: "Bad plain-dummy-value",
			detail: "secret plain-dummy-value is invalid",
		});
		const classified = classifyConsoleError(error);
		assert.strictEqual(classified.code, "request-rejected");
		assert.deepStrictEqual(classified.problem, { status: 400 });
		assert.ok(
			!JSON.stringify({
				...classified.toJSON(),
				m: classified.message,
			}).includes("plain-dummy-value"),
		);
	});

	for (const status of [404, 429]) {
		test(`a token endpoint HTTP ${status} is not a credentials rejection`, () => {
			const error = Object.assign(new Error("token failed"), {
				name: "AuthSdkError",
				status,
			});
			assert.strictEqual(classifyConsoleError(error).code, "connection-failed");
		});
	}

	test("an unexpected response shape is not invalid input", () => {
		const response = Object.assign(new Error("bad shape"), {
			name: "ValidationSdkError",
			side: "response",
		});
		const classified = classifyConsoleError(response);
		assert.strictEqual(classified.code, "unknown");
		assert.match(classified.message, /before retrying/);
		const request = Object.assign(new Error("bad input"), {
			name: "ValidationSdkError",
			side: "request",
		});
		assert.strictEqual(classifyConsoleError(request).code, "invalid-input");
	});

	test("an abort after dispatch awaits the actual result", async () => {
		const controller = new AbortController();
		const { fetchImpl, seen } = fakeFetch();
		const slowToken: typeof fetch = async (input, init) => {
			if (new Request(input, init).url === ENV.CAMUNDA_CONSOLE_OAUTH_URL) {
				controller.abort();
				await new Promise((r) => setTimeout(r, 10));
			}
			return fetchImpl(input, init);
		};
		const result = await callConsoleOperation(
			{ operation: "getClusters" },
			{ env: ENV, fetch: slowToken, signal: controller.signal },
		);
		assert.deepStrictEqual(result, { ok: true });
		assert.strictEqual(seen.length, 1);
	});

	test("a rejected token request is unauthorized", () => {
		const error = Object.assign(new Error("token failed"), {
			name: "AuthSdkError",
			status: 401,
		});
		const classified = classifyConsoleError(error);
		assert.strictEqual(classified.code, "unauthorized");
		assert.match(classified.message, /CAMUNDA_CONSOLE_CLIENT_ID/);
	});

	test("an abort cancels the request", async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			callConsoleOperation(
				{ operation: "getClusters" },
				{ env: ENV, signal: controller.signal },
			),
			(e: unknown) => isC8ctlError(e) && e.code === "cancelled",
		);
	});
});

describe("c8ctl console", () => {
	test("--help lists the generated commands and the env-only configuration", async () => {
		const r = await c8Console({}, "--help");
		assert.strictEqual(r.status, 0, r.stderr);
		assert.match(r.stdout, /cluster get/);
		assert.match(r.stdout, /CAMUNDA_CONSOLE_CLIENT_ID/);
		assert.match(r.stdout, /--dry-run does not validate the input/);
	});

	test("--dry-run previews the request without credentials", async () => {
		const r = await c8Console(
			{},
			"cluster",
			"get",
			"c1",
			"--dry-run",
			"--json",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		const preview = parseJson(r);
		assert.deepStrictEqual(preview, {
			dryRun: true,
			command: "console cluster get",
			method: "GET",
			url: "https://api.cloud.camunda.io/clusters/c1",
		});
	});

	test("--dry-run masks secret values, from flags and --body", async () => {
		for (const args of [
			["--secretName", "n", "--secretValue", "plain-dummy-value"],
			["--body", '{"secretName":"n","secretValue":"plain-dummy-value"}'],
		]) {
			const r = await c8Console(
				{},
				"secret",
				"create",
				"c1",
				...args,
				"--dry-run",
				"--json",
			);
			assert.strictEqual(r.status, 0, r.stderr);
			assert.ok(!r.stdout.includes("plain-dummy-value"), r.stdout);
			assert.deepStrictEqual(parseJson(r).body, {
				secretName: "n",
				secretValue: "***",
			});
		}
	});

	test("an authenticated CLI request matches its dry-run preview", async () => {
		const seen: {
			method?: string;
			url?: string;
			body?: unknown;
			auth?: string;
		}[] = [];
		const server = createServer((req, res) => {
			let text = "";
			req.on("data", (c) => {
				text += c;
			});
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				if (req.url === "/oauth/token") {
					res.end(
						JSON.stringify({
							access_token: "the-token",
							token_type: "Bearer",
							expires_in: 3600,
						}),
					);
					return;
				}
				seen.push({
					method: req.method,
					url: req.url,
					auth: req.headers.authorization,
					...(text ? { body: JSON.parse(text) } : {}),
				});
				res.end(JSON.stringify({ name: "s" }));
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		try {
			const address = server.address();
			assert.ok(address && typeof address === "object");
			const base = `http://127.0.0.1:${address.port}`;
			const env = {
				...ENV,
				CAMUNDA_CONSOLE_BASE_URL: base,
				CAMUNDA_CONSOLE_OAUTH_URL: `${base}/oauth/token`,
			};
			const args = [
				"secret",
				"create",
				"c1",
				"--secretName",
				"n",
				"--secretValue",
				"v",
			];
			const dry = await c8Console(env, ...args, "--dry-run", "--json");
			assert.strictEqual(dry.status, 0, dry.stderr);
			const preview = parseJson(dry);
			const live = await c8Console(env, ...args, "--json");
			assert.strictEqual(live.status, 0, live.stderr);
			assert.strictEqual(seen.length, 1);
			assert.strictEqual(seen[0].method, preview.method);
			assert.strictEqual(`${base}${seen[0].url}`, preview.url);
			assert.deepStrictEqual(seen[0].body, {
				secretName: "n",
				secretValue: "v",
			});
			assert.strictEqual(seen[0].auth, "Bearer the-token");
		} finally {
			server.close();
		}
	});

	test("a lost answer to a write gets a Console hint, not a cluster one", async () => {
		const server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				if (req.url === "/oauth/token") {
					res.end(
						JSON.stringify({
							access_token: "the-token",
							token_type: "Bearer",
							expires_in: 3600,
						}),
					);
					return;
				}
				res.statusCode = 504;
				res.end("{}");
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		try {
			const address = server.address();
			assert.ok(address && typeof address === "object");
			const base = `http://127.0.0.1:${address.port}`;
			const r = await c8Console(
				{
					...ENV,
					CAMUNDA_CONSOLE_BASE_URL: base,
					CAMUNDA_CONSOLE_OAUTH_URL: `${base}/oauth/token`,
				},
				"secret",
				"create",
				"c1",
				"--secretName",
				"n",
				"--secretValue",
				"v",
			);
			assert.notStrictEqual(r.status, 0);
			assert.match(r.stderr, /Console's answer was lost/);
			assert.doesNotMatch(r.stderr, /cluster/i);
		} finally {
			server.close();
		}
	});

	test("without credentials it names the variables to set", async () => {
		const r = await c8Console({}, "clusters", "get");
		assert.notStrictEqual(r.status, 0);
		assert.match(r.stderr, /CAMUNDA_CONSOLE_CLIENT_SECRET/);
	});
});
