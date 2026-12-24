/**
 * `c8ctl hub`: one generated command per Camunda Hub Public API operation,
 * named by `@camunda8/hub-api`'s spec metadata and built by the same
 * catalogue engine as `cluster-api`.
 *
 * - Coverage: every Hub SDK operation has exactly one command, named by its
 *   `cli` block; no two commands share a path.
 * - Dry run: for every operation, the `--dry-run` preview is the request the
 *   SDK then sends to a capturing HTTP server (method, URL, body).
 * - Auth: a 401 or 403 (from Hub or the token endpoint) says what is wrong
 *   and what to do, and never prints the token — even when the response
 *   echoes it. A bearer-token provider replaces the configured credentials.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { HubClient } from "@camunda8/hub-api";
import { operations } from "@camunda8/hub-api/operations";
import { specMetadata } from "@camunda8/hub-api/spec-metadata";
import {
	callHub,
	classifyHubError,
	createHubApiClient,
	hubClientFetchOf,
	hubCredentialSetName,
	hubTokenProvider,
	loadHubSdk,
	toHubAuthError,
} from "../../src/core/hub-client.ts";
import { C8ctlError, displayRequestUrl } from "../../src/core/index.ts";
import { createHubServiceClient } from "../../src/services/index.ts";
import {
	type ApiCatalog,
	createApiCatalog,
} from "../../src/utils/command-local/api-catalog.ts";
import { clusterApiCatalog } from "../../src/utils/command-local/cluster-api-catalog.ts";
import { hubApiCatalog } from "../../src/utils/command-local/hub-api-catalog.ts";
import { c8WithOptions, parseJson } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

// Every subprocess here starts from an isolated env: a fixture controls exactly
// which Hub, Console and cluster settings exist, so variables exported in the
// developer's shell (Console credentials, a Hub address) cannot leak in.
const hubTestDataDir = mkdtempSync(join(tmpdir(), "c8ctl-hub-test-"));
after(() => rmSync(hubTestDataDir, { recursive: true, force: true }));
function c8WithEnv(extraEnv: Record<string, string>, ...args: string[]) {
	return c8WithOptions(
		{
			isolatedEnv: true,
			env: {
				HOME: hubTestDataDir,
				C8CTL_DATA_DIR: hubTestDataDir,
				...extraEnv,
			},
		},
		...args,
	);
}

/** Every command and alias path of a catalog, with the operation it runs. */
function commandPaths(catalog: ApiCatalog): [string, string][] {
	return catalog
		.commands()
		.flatMap((c) =>
			[c.command, ...c.aliases].map((p): [string, string] => [
				p.join(" "),
				c.operationId,
			]),
		);
}

describe("hub coverage", () => {
	test("every Hub SDK operation has exactly one hub command", () => {
		const ids = hubApiCatalog.commands().map((c) => c.operationId);
		assert.strictEqual(new Set(ids).size, ids.length);
		const expected = specMetadata.operations
			.filter((op) => op.cli)
			.map((op) => op.operationId)
			.sort();
		assert.deepStrictEqual([...ids].sort(), expected);
		assert.deepStrictEqual(
			hubApiCatalog.exclusions().map((e) => e.operationId),
			specMetadata.operations
				.filter((op) => !op.cli)
				.map((op) => op.operationId),
		);
	});

	test("every operation in the Hub SDK's operation map has a hub command", () => {
		const methods = new Set(
			hubApiCatalog.commands().map((c) => c.clientMethod),
		);
		assert.deepStrictEqual(
			Object.keys(operations).filter((op) => !methods.has(op)),
			[],
		);
	});

	test("every hub command calls an existing HubClient method", () => {
		const missing = hubApiCatalog
			.commands()
			.map((c) => c.clientMethod)
			.filter((m) => typeof Reflect.get(HubClient.prototype, m) !== "function");
		assert.deepStrictEqual(missing, []);
	});

	test("command names come verbatim from the metadata's cli block", () => {
		for (const op of specMetadata.operations) {
			if (!op.cli) continue;
			const command = hubApiCatalog
				.commands()
				.find((c) => c.operationId === op.operationId);
			assert.ok(command, op.operationId);
			assert.deepStrictEqual(command.command, op.cli.command);
			assert.deepStrictEqual(command.aliases, op.cli.aliases);
			assert.deepStrictEqual(command.positionals, op.cli.positional);
		}
	});

	for (const catalog of [hubApiCatalog, clusterApiCatalog]) {
		test(`no two ${catalog.namespace} commands share a command path`, () => {
			const owners = new Map<string, string>();
			const clashes: string[] = [];
			for (const [path, operationId] of commandPaths(catalog)) {
				const owner = owners.get(path);
				if (owner && owner !== operationId) {
					clashes.push(`${path}: ${owner}, ${operationId}`);
				}
				owners.set(path, operationId);
			}
			assert.deepStrictEqual(clashes, []);
		});
	}

	test("every hub command path resolves to its own operation", () => {
		for (const command of hubApiCatalog.commands()) {
			for (const path of [command.command, ...command.aliases]) {
				const args = command.positionals.map(() => "k");
				const match = hubApiCatalog.find([...path, ...args]);
				assert.strictEqual(match?.command.operationId, command.operationId);
				assert.deepStrictEqual(match?.args, args);
			}
		}
	});

	test("command paths of any length resolve (no fixed number of words)", () => {
		const catalog = createApiCatalog({
			namespace: "x",
			operations: [
				{
					operationId: "deepOp",
					path: "/a/{k}",
					method: "get",
					eventuallyConsistent: false,
					hasRequestBody: false,
					queryParams: [],
					optionalTenantIdInBody: false,
					optionalTenantIdsInBody: false,
					requestBodyContentTypes: [],
					cli: {
						resource: "one two three",
						verb: "four",
						command: ["one", "two", "three", "four"],
						aliases: [["o", "t", "th", "f", "five"]],
						audience: "public",
						positional: ["k"],
					},
				},
			],
		});
		assert.deepStrictEqual(
			catalog.find(["one", "two", "three", "four", "1"])?.args,
			["1"],
		);
		assert.deepStrictEqual(
			catalog.find(["o", "t", "th", "f", "five", "2"])?.args,
			["2"],
		);
		assert.strictEqual(catalog.find(["one", "two", "three"]), undefined);
	});

	test("a prefixed query flag never takes another query parameter's name", () => {
		const catalog = createApiCatalog({
			namespace: "x",
			operations: [
				{
					operationId: "op",
					path: "/a",
					method: "get",
					eventuallyConsistent: false,
					hasRequestBody: false,
					queryParams: [
						{ name: "__proto__", required: false },
						{ name: "query-__proto__", required: false },
						{ name: "verbose", required: false },
						{ name: "query-verbose", required: false },
						{ name: "query-query-verbose", required: false },
					],
					optionalTenantIdInBody: false,
					optionalTenantIdsInBody: false,
					requestBodyContentTypes: [],
					cli: {
						resource: "a",
						verb: "get",
						command: ["a", "get"],
						aliases: [],
						audience: "public",
						positional: [],
					},
				},
			],
		});
		const flags = catalog.find(["a", "get"])?.command.queryFlags;
		assert.deepStrictEqual(
			flags?.map((q) => [q.param, q.flag]),
			[
				["__proto__", "query-query-__proto__"],
				["query-__proto__", "query-__proto__"],
				["verbose", "query-query-query-verbose"],
				["query-verbose", "query-verbose"],
				["query-query-verbose", "query-query-verbose"],
			],
		);
	});
});

interface CapturedRequest {
	method: string;
	url: string;
	body: string;
	contentType?: string;
	authorization?: string;
}

const SECRET_TOKEN = "hub-secret-token-must-not-leak";
const requests: CapturedRequest[] = [];
/** The form bodies the token endpoint received. */
const tokenRequests: URLSearchParams[] = [];
let server: Server;
let origin = "";
/** The status the Hub capture server answers with (0: the success stub). */
let failWith = 0;
/** The status the token endpoint answers with (0: a token). */
let tokenFailWith = 0;
/** Answer 401 to a request without an `authorization` header. */
let failUnauthenticated = false;
/** Upload fixtures for multipart commands. */
const uploadDir = mkdtempSync(join(tmpdir(), "c8ctl-hub-upload-"));
const uploads: Readonly<Record<string, readonly string[]>> = {
	readme: ["a.md", "b.md"],
	template: ["a.json", "b.json"],
};
for (const name of Object.values(uploads).flat()) {
	writeFileSync(join(uploadDir, name), `content of ${name}`);
}
after(() => rmSync(uploadDir, { recursive: true, force: true }));

// The Hub client tests below create clients directly.
before(() => loadHubSdk());

before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			body += chunk;
		});
		req.on("end", () => {
			if (req.url === "/oauth/token") {
				tokenRequests.push(new URLSearchParams(body));
				if (tokenFailWith) {
					res.statusCode = tokenFailWith;
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify({ error: "invalid_client" }));
					return;
				}
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						access_token: SECRET_TOKEN,
						token_type: "Bearer",
						expires_in: 3600,
					}),
				);
				return;
			}
			requests.push({
				method: req.method ?? "",
				url: req.url ?? "",
				body,
				...(req.headers["content-type"] && {
					contentType: req.headers["content-type"],
				}),
				...(req.headers.authorization && {
					authorization: req.headers.authorization,
				}),
			});
			const status =
				failWith ||
				(failUnauthenticated && !req.headers.authorization ? 401 : 0);
			if (status) {
				res.statusCode = status;
				res.setHeader("content-type", "application/problem+json");
				res.end(
					JSON.stringify({
						type: "about:blank",
						title: status === 401 ? "Unauthorized" : "Forbidden",
						status,
						// A response that echoes the token must not leak it.
						detail: `rejected token ${SECRET_TOKEN}`,
					}),
				);
				return;
			}
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ captured: true }));
		});
	});
	const port = await listenOnLoopback(server);
	origin = `http://127.0.0.1:${port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function env(extra: Record<string, string> = {}): Record<string, string> {
	return {
		CAMUNDA_HUB_ADDRESS: origin,
		CAMUNDA_AUTH_STRATEGY: "NONE",
		CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
		// The capture server answers every operation with the same stub body.
		CAMUNDA_SDK_VALIDATION: "none",
		...extra,
	};
}

/** Whether the operation sends its body as `multipart/form-data`. */
function isMultipart(operationId: string): boolean {
	return specMetadata.operations.some(
		(op) =>
			op.operationId === operationId &&
			op.requestBodyContentTypes.some((t) => t === "multipart/form-data"),
	);
}

/** The body a capture server received, as the object the dry run shows. */
async function sentBody(request: CapturedRequest): Promise<unknown> {
	if (request.body === "") return undefined;
	if (request.contentType?.startsWith("multipart/form-data")) {
		const form = await new Response(request.body, {
			headers: { "content-type": request.contentType },
		}).formData();
		// Files show as the dry run shows them (name and size), one array per
		// part name; text fields stay strings.
		const body: Record<string, unknown> = {};
		for (const [k, v] of form.entries()) {
			if (typeof v === "string") body[k] = v;
			else {
				const files = body[k];
				const entry = { file: v.name, size: v.size };
				body[k] = Array.isArray(files) ? [...files, entry] : [entry];
			}
		}
		return body;
	}
	return JSON.parse(request.body);
}

/** CLI arguments that call a hub command with every required input. */
function argsFor(operationId: string): string[] {
	const command = hubApiCatalog
		.commands()
		.find((c) => c.operationId === operationId);
	assert.ok(command, operationId);
	return [
		"hub",
		...command.command,
		...command.positionals.map((p) => `${p}-value`),
		...command.queryFlags.flatMap((q) => [`--${q.flag}`, `${q.param}-v`]),
		...command.fileFields.flatMap((f) =>
			(uploads[f.flag] ?? []).flatMap((name) => [
				`--${f.flag}`,
				join(uploadDir, name),
			]),
		),
		...(command.hasBody
			? [
					"--body",
					isMultipart(operationId)
						? '{"source":"s"}'
						: '{"name":"n","page":{"limit":5}}',
				]
			: []),
	];
}

describe("hub multipart coverage", () => {
	test("every multipart operation names its file parts and flags", () => {
		const commands = hubApiCatalog.commands();
		for (const c of commands.filter((c) => c.multipart)) {
			assert.ok(c.fileFields.length > 0, `${c.operationId} has no file flags`);
		}
		for (const c of commands.filter((c) => !c.multipart)) {
			assert.deepStrictEqual(c.fileFields, [], c.operationId);
		}
	});
});

describe("hub dry run equals the request the SDK sends", () => {
	for (const command of hubApiCatalog.commands()) {
		test(`hub ${command.command.join(" ")}`, async () => {
			const args = argsFor(command.operationId);
			requests.length = 0;
			const dry = await c8WithEnv(env(), ...args, "--dry-run");
			assert.strictEqual(dry.status, 0, `dry-run stderr: ${dry.stderr}`);
			const preview = parseJson(dry);
			assert.strictEqual(preview.command, `hub ${command.command.join(" ")}`);
			const real = await c8WithEnv(env(), ...args, "--json");
			assert.strictEqual(real.status, 0, `stderr: ${real.stderr}`);
			const sent = requests.filter((r) => r.method === preview.method);
			assert.strictEqual(requests.length, 1, "exactly one request is sent");
			assert.strictEqual(sent.length, 1);
			assert.deepStrictEqual(
				{ method: preview.method, url: preview.url },
				{
					method: sent[0].method,
					url: displayRequestUrl(`${origin}${sent[0].url}`),
				},
			);
			assert.deepStrictEqual(preview.body, await sentBody(sent[0]));
		});
	}
});

describe("hub address", () => {
	test("names the fallback address on stderr when CAMUNDA_HUB_ADDRESS is not set", async () => {
		const result = await c8WithEnv(
			{ CAMUNDA_HUB_ADDRESS: "" },
			"hub",
			"workspaces",
			"search",
			"--body",
			"{}",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(
			result.stderr,
			/CAMUNDA_HUB_ADDRESS is not set; using http:\/\/localhost:8088\/api\/v2/,
		);
	});

	test("stays quiet about the address when CAMUNDA_HUB_ADDRESS is set", async () => {
		const result = await c8WithEnv(
			{ CAMUNDA_HUB_ADDRESS: "https://hub.example.com" },
			"hub",
			"workspaces",
			"search",
			"--body",
			"{}",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.doesNotMatch(result.stderr, /CAMUNDA_HUB_ADDRESS is not set/);
	});
});

describe("hub input", () => {
	test("search --help lists body field flags and the response tree from the SDK schemas", async () => {
		const text = await c8WithEnv(
			{ ...env(), C8CTL_OUTPUT_MODE: "text" },
			"hub",
			"catalog-assets",
			"search",
			"--help",
		);
		assert.strictEqual(text.status, 0, text.stderr);
		for (const flag of ["--filter", "--page", "--sort"]) {
			assert.match(text.stdout, new RegExp(`${flag} <json>`));
		}
		assert.match(text.stdout, /Response \(object/);
		assert.match(text.stdout, /items\*\s+array<object>/);

		const json = await c8WithEnv(
			env(),
			"hub",
			"catalog-assets",
			"search",
			"--help",
			"--json",
		);
		assert.strictEqual(json.status, 0, json.stderr);
		const help: {
			commands: Array<{
				bodyFields: Array<{ name: string }>;
				response: { type: string };
			}>;
		} = JSON.parse(json.stdout);
		const [search] = help.commands;
		const names = search.bodyFields.map((f: { name: string }) => f.name);
		for (const name of ["filter", "page", "sort"]) {
			assert.ok(names.includes(name), `bodyFields has ${name}`);
		}
		assert.strictEqual(search.response.type, "object");
	});

	test("a body field flag is merged into the --dry-run body", async () => {
		const result = await c8WithEnv(
			env(),
			"hub",
			"catalog-assets",
			"search",
			'--filter={"name":"x"}',
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(JSON.parse(result.stdout).body, {
			filter: { name: "x" },
		});
	});

	test("a missing positional names the parameter", async () => {
		const result = await c8WithEnv(env(), "hub", "workspace", "get");
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /Missing <workspaceKey>/);
	});

	test("a query flag of another operation is rejected", async () => {
		const result = await c8WithEnv(
			env(),
			"hub",
			"workspace",
			"get",
			"k",
			"--start",
			"x",
		);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /does not take --start/);
	});

	test("catalog-assets ingest requires --readme and --template", async () => {
		const readme = await c8WithEnv(
			env(),
			"hub",
			"catalog-assets",
			"ingest",
			"--template",
			join(uploadDir, "a.json"),
		);
		assert.notStrictEqual(readme.status, 0);
		assert.match(readme.stderr, /--readme is required/);
		const template = await c8WithEnv(
			env(),
			"hub",
			"catalog-assets",
			"ingest",
			"--readme",
			join(uploadDir, "a.md"),
		);
		assert.notStrictEqual(template.status, 0);
		assert.match(template.stderr, /--template is required/);
	});

	test("a file flag of another operation is rejected", async () => {
		const result = await c8WithEnv(
			env(),
			"hub",
			"info",
			"get",
			"--readme",
			join(uploadDir, "a.md"),
		);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /does not take --readme/);
	});

	test("an unknown command points to the command list", async () => {
		const result = await c8WithEnv(env(), "hub", "nope", "nothing");
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /Unknown hub command.*c8ctl hub --help/);
	});
});

describe("hub authentication errors", () => {
	const oauthEnv = () =>
		env({
			CAMUNDA_AUTH_STRATEGY: "OAUTH",
			CAMUNDA_CLIENT_ID: "client-id",
			CAMUNDA_CLIENT_SECRET: "client-secret-must-not-leak",
			CAMUNDA_OAUTH_URL: `${origin}/oauth/token`,
		});

	after(() => {
		failWith = 0;
	});

	test("the API client token is sent as a bearer token", async () => {
		failWith = 0;
		requests.length = 0;
		const result = await c8WithEnv(oauthEnv(), "hub", "info", "get", "--json");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(requests[0]?.authorization, `Bearer ${SECRET_TOKEN}`);
	});

	for (const [status, pattern] of [
		[401, /HTTP 401.*CAMUNDA_CLIENT_ID/s],
		[403, /HTTP 403.*lacks the permission/s],
	] as const) {
		for (const verbose of [false, true]) {
			test(`a ${status} says what to do and prints no token${verbose ? " (--verbose)" : ""}`, async () => {
				failWith = status;
				const result = await c8WithEnv(
					oauthEnv(),
					"hub",
					"info",
					"get",
					...(verbose ? ["--verbose"] : []),
				);
				failWith = 0;
				assert.notStrictEqual(result.status, 0);
				const output = result.stdout + result.stderr;
				assert.match(output, pattern);
				assert.ok(!output.includes(SECRET_TOKEN), output);
				assert.ok(!output.includes("client-secret-must-not-leak"), output);
			});
		}
	}

	for (const status of [401, 403]) {
		test(`--json reports a ${status} without the response or the token`, async () => {
			failWith = status;
			const result = await c8WithEnv(
				oauthEnv(),
				"hub",
				"info",
				"get",
				"--json",
				"--verbose",
			);
			failWith = 0;
			assert.notStrictEqual(result.status, 0);
			const output = result.stdout + result.stderr;
			assert.match(output, status === 401 ? /unauthorized/ : /forbidden/);
			assert.ok(!output.includes(SECRET_TOKEN), output);
			assert.ok(!output.includes("rejected token"), output);
		});
	}

	for (const status of [400, 401, 403]) {
		test(`a token endpoint ${status} reports rejected credentials`, async () => {
			// The SDK (0.6+) fails the request when the token request fails,
			// without sending it to Hub; the hint names the credentials.
			tokenFailWith = status;
			failUnauthenticated = true;
			// Keep the SDK's token retries but shrink their backoff: the test
			// checks the final outcome, not the retry schedule.
			const result = await c8WithEnv(
				{ ...oauthEnv(), CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: "1" },
				"hub",
				"info",
				"get",
			);
			tokenFailWith = 0;
			failUnauthenticated = false;
			assert.notStrictEqual(result.status, 0);
			const output = result.stdout + result.stderr;
			assert.match(
				output,
				new RegExp(
					`rejected the API client credentials \\(HTTP ${status}\\).*CAMUNDA_CLIENT_ID`,
					"s",
				),
			);
			assert.ok(!output.includes("client-secret-must-not-leak"), output);
		});
	}
});

describe("hub Console credential set", () => {
	const CONSOLE_SECRET = "console-secret-must-not-leak";
	const CLUSTER_SECRET = "cluster-secret-must-not-leak";
	const consoleBlock = () => ({
		CAMUNDA_CONSOLE_CLIENT_ID: "console-id",
		CAMUNDA_CONSOLE_CLIENT_SECRET: CONSOLE_SECRET,
		CAMUNDA_OAUTH_URL: `${origin}/oauth/token`,
		CAMUNDA_CONSOLE_BASE_URL: "https://api.cloud.camunda.io",
		CAMUNDA_CONSOLE_OAUTH_AUDIENCE: "api.cloud.camunda.io",
	});
	const clusterClient = () => ({
		CAMUNDA_CLIENT_ID: "cluster-id",
		CAMUNDA_CLIENT_SECRET: CLUSTER_SECRET,
	});
	/** Hub env without an explicit auth strategy: credentials select OAUTH. */
	function hubEnv(extra: Record<string, string>): Record<string, string> {
		const { CAMUNDA_AUTH_STRATEGY: _, ...base } = env();
		return { ...base, ...extra };
	}

	async function hubInfo(extra: Record<string, string>, ...flags: string[]) {
		tokenRequests.length = 0;
		requests.length = 0;
		return c8WithEnv(hubEnv(extra), "hub", "info", "get", ...flags);
	}

	test("the Console block alone authenticates with the Console client and audience", async () => {
		const result = await hubInfo(consoleBlock());
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(tokenRequests[0]?.get("client_id"), "console-id");
		assert.strictEqual(
			tokenRequests[0]?.get("audience"),
			"api.cloud.camunda.io",
		);
		assert.strictEqual(requests[0]?.authorization, `Bearer ${SECRET_TOKEN}`);
	});

	test("with a cluster client too, hub uses the Console set", async () => {
		const result = await hubInfo({ ...consoleBlock(), ...clusterClient() });
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.deepStrictEqual(
			tokenRequests.map((t) => t.get("client_id")),
			["console-id"],
		);
	});

	test("with a Console set too, cluster commands use CAMUNDA_CLIENT_*", async () => {
		tokenRequests.length = 0;
		await c8WithEnv(
			{
				...consoleBlock(),
				...clusterClient(),
				CAMUNDA_BASE_URL: `${origin}/v2`,
				CAMUNDA_AUTH_STRATEGY: "OAUTH",
				CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
			},
			"get",
			"topology",
		);
		assert.ok(tokenRequests.length > 0, "no token request");
		assert.deepStrictEqual(
			[...new Set(tokenRequests.map((t) => t.get("client_id")))],
			["cluster-id"],
		);
	});

	test("with only CAMUNDA_CLIENT_*, hub uses it and CAMUNDA_HUB_TOKEN_AUDIENCE", async () => {
		const result = await hubInfo({
			...clusterClient(),
			CAMUNDA_OAUTH_URL: `${origin}/oauth/token`,
			CAMUNDA_HUB_TOKEN_AUDIENCE: "hub-audience",
		});
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(tokenRequests[0]?.get("client_id"), "cluster-id");
		assert.strictEqual(tokenRequests[0]?.get("audience"), "hub-audience");
	});

	for (const [set, extra] of [
		["Console", () => ({ ...consoleBlock(), ...clusterClient() })],
		[
			"CAMUNDA_CLIENT_*",
			() => ({
				...clusterClient(),
				CAMUNDA_OAUTH_URL: `${origin}/oauth/token`,
			}),
		],
	] as const) {
		test(`--verbose names the ${set} set and no secret`, async () => {
			const result = await hubInfo(extra(), "--verbose");
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const output = result.stdout + result.stderr;
			assert.match(
				result.stderr,
				set === "Console"
					? /Hub credentials: the Console set \(CAMUNDA_CONSOLE_CLIENT_\*\)/
					: /Hub credentials: CAMUNDA_CLIENT_\*/,
			);
			assert.ok(!output.includes(CONSOLE_SECRET), output);
			assert.ok(!output.includes(CLUSTER_SECRET), output);
		});
	}

	for (const [set, extra] of [
		["Console", () => ({ ...consoleBlock(), ...clusterClient() })],
		["CAMUNDA_CLIENT_*", () => clusterClient()],
		["no", () => ({})],
	] as const) {
		test(`--verbose with CAMUNDA_AUTH_STRATEGY=NONE and the ${set} set says no authentication is used`, async () => {
			const result = await hubInfo(
				{
					...extra(),
					CAMUNDA_OAUTH_URL: `${origin}/oauth/token`,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
				"--verbose",
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const output = result.stdout + result.stderr;
			assert.match(
				result.stderr,
				/Hub credentials: none \(CAMUNDA_AUTH_STRATEGY=NONE: no authentication is used\)/,
			);
			assert.doesNotMatch(output, /Hub credentials: the Console set/);
			assert.doesNotMatch(output, /Hub credentials: CAMUNDA_CLIENT_\*/);
			assert.ok(!output.includes(CONSOLE_SECRET), output);
			assert.ok(!output.includes(CLUSTER_SECRET), output);
			assert.strictEqual(tokenRequests.length, 0);
		});
	}

	for (const json of [false, true]) {
		test(`half a Console pair is a configuration error with the hint, and no secret${json ? " (--json)" : ""}`, async () => {
			const { CAMUNDA_CONSOLE_CLIENT_ID: _, ...half } = consoleBlock();
			const result = await hubInfo(
				{ ...half, ...clusterClient() },
				"--verbose",
				...(json ? ["--json"] : []),
			);
			assert.notStrictEqual(result.status, 0);
			const output = result.stdout + result.stderr;
			assert.match(output, /Incomplete Console credential set/);
			assert.match(output, /Organization > API page/);
			assert.ok(!output.includes(CONSOLE_SECRET), output);
			assert.ok(!output.includes(CLUSTER_SECRET), output);
			assert.strictEqual(tokenRequests.length, 0);
		});
	}

	test("CAMUNDA_CONSOLE_BASE_URL without CAMUNDA_HUB_ADDRESS says it is not Hub", async () => {
		const { CAMUNDA_HUB_ADDRESS: _, ...rest } = hubEnv(consoleBlock());
		tokenRequests.length = 0;
		const result = await c8WithEnv(rest, "hub", "info", "get");
		assert.notStrictEqual(result.status, 0);
		assert.match(
			result.stderr,
			/CAMUNDA_CONSOLE_BASE_URL is the Console API, not Hub/,
		);
		assert.match(result.stderr, /SaaS Hub is https:\/\/hub\.camunda\.io/);
		assert.strictEqual(tokenRequests.length, 0);
	});

	test("the 401 hint names both sets and says a cluster client does not work", async () => {
		failWith = 401;
		const result = await hubInfo(consoleBlock());
		failWith = 0;
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /cluster API client does not work for Hub/);
		assert.match(result.stderr, /CAMUNDA_CONSOLE_CLIENT_ID/);
		assert.match(result.stderr, /CAMUNDA_CLIENT_ID/);
	});
});

describe("hub configuration errors", () => {
	for (const dryRun of [false, true]) {
		test(`an invalid configuration is invalid-connection${dryRun ? " (--dry-run)" : ""}`, async () => {
			const result = await c8WithEnv(
				env({ CAMUNDA_AUTH_STRATEGY: "BOGUS" }),
				"hub",
				"workspace",
				"get",
				"k",
				"--json",
				...(dryRun ? ["--dry-run"] : []),
			);
			assert.notStrictEqual(result.status, 0);
			const output = result.stdout + result.stderr;
			assert.match(output, /"code":"invalid-connection"/);
			assert.match(output, /The Hub configuration is invalid/);
		});
	}
});

describe("hub token request failures", () => {
	/** The Hub SDK's token failure: `CamundaAuthError` with the HTTP error as cause. */
	function tokenFetchFailed(cause: Error): Error {
		const error = new Error(`TOKEN_FETCH_FAILED: ${cause.message}`, { cause });
		Object.assign(error, { code: "TOKEN_FETCH_FAILED" });
		return error;
	}

	for (const status of [400, 401, 403]) {
		test(`a token endpoint ${status} is unauthorized with the credentials hint`, () => {
			const error = classifyHubError(
				tokenFetchFailed(new Error(`HTTP ${status}`)),
			);
			assert.strictEqual(error.code, "unauthorized");
			assert.match(
				error.message,
				new RegExp(`HTTP ${status}.*CAMUNDA_CLIENT_ID`, "s"),
			);
			assert.strictEqual(error.cause, undefined);
		});
	}

	/** The 0.6 shape: an outer error with `status`, wrapping the 0.5 shape. */
	function nestedTokenFetchFailed(status: number): Error {
		const inner = tokenFetchFailed(
			Object.assign(new Error(`HTTP ${status}`), { status }),
		);
		Object.assign(inner, { status });
		const outer = new Error("TOKEN_FETCH_FAILED: wrapped", { cause: inner });
		Object.assign(outer, { code: "TOKEN_FETCH_FAILED", status });
		return outer;
	}

	for (const status of [400, 401, 403]) {
		test(`a nested token endpoint ${status} is unauthorized with the credentials hint`, () => {
			const error = classifyHubError(nestedTokenFetchFailed(status));
			assert.strictEqual(error.code, "unauthorized");
			assert.match(
				error.message,
				new RegExp(`HTTP ${status}.*CAMUNDA_CLIENT_ID`, "s"),
			);
			assert.strictEqual(error.cause, undefined);
		});
	}

	test("a nested token failure without a status is connection-failed", () => {
		const inner = tokenFetchFailed(new Error("ECONNREFUSED"));
		const outer = new Error("TOKEN_FETCH_FAILED: wrapped", { cause: inner });
		Object.assign(outer, { code: "TOKEN_FETCH_FAILED" });
		assert.strictEqual(classifyHubError(outer).code, "connection-failed");
	});

	for (const status of [400, 401, 403]) {
		test(`callHub reports a token endpoint ${status} as unauthorized`, async () => {
			await assert.rejects(
				callHub(
					() => Promise.reject(tokenFetchFailed(new Error(`HTTP ${status}`))),
					{},
				),
				(error: unknown) => {
					assert.ok(error instanceof Error);
					assert.strictEqual(Reflect.get(error, "code"), "unauthorized");
					assert.match(error.message, /CAMUNDA_CLIENT_ID/);
					assert.strictEqual(error.cause, undefined);
					return true;
				},
			);
		});
	}

	test("callHub reports a cancelled request as cancelled", async () => {
		const controller = new AbortController();
		await assert.rejects(
			callHub(
				() => {
					controller.abort();
					return Promise.reject(tokenFetchFailed(new Error("HTTP 401")));
				},
				{ signal: controller.signal },
			),
			(error: unknown) => Reflect.get(Object(error), "code") === "cancelled",
		);
	});

	test("a token endpoint 500 is not reported as rejected credentials", () => {
		const error = classifyHubError(tokenFetchFailed(new Error("HTTP 500")));
		assert.strictEqual(error.code, "connection-failed");
		assert.match(
			error.message,
			/token endpoint failed \(HTTP 500\).*CAMUNDA_OAUTH_URL/s,
		);
	});

	test("an unreachable token endpoint is a connection failure", () => {
		const error = classifyHubError(
			tokenFetchFailed(new TypeError("fetch failed")),
		);
		assert.strictEqual(error.code, "connection-failed");
		assert.match(
			error.message,
			/Cannot reach the OAuth token endpoint.*CAMUNDA_OAUTH_URL/s,
		);
	});
});

describe("hub request failures", () => {
	for (const [status, code] of [
		[401, "unauthorized"],
		[403, "forbidden"],
	] as const) {
		test(`a Hub ${status} is ${code} without response detail`, () => {
			const error = classifyHubError(
				Object.assign(new Error("http"), {
					status,
					detail: "Bearer secret-token",
				}),
			);
			assert.strictEqual(error.code, code);
			assert.match(error.message, new RegExp(`HTTP ${status}`));
			assert.strictEqual(error.cause, undefined);
			assert.strictEqual(error.problem, undefined);
		});

		test(`toHubAuthError turns a ${code} C8ctlError into the Hub error`, () => {
			const error = toHubAuthError(
				new C8ctlError(code, "echo Bearer secret-token"),
			);
			assert.ok(error instanceof C8ctlError);
			assert.strictEqual(error.code, code);
			assert.doesNotMatch(error.message, /secret-token/);
		});
	}

	test("toHubAuthError keeps other errors", () => {
		const other = new C8ctlError("not-found", "gone");
		assert.strictEqual(toHubAuthError(other), other);
		const plain = new Error("x");
		assert.strictEqual(toHubAuthError(plain), plain);
	});

	test("an unreachable Hub is connection-failed and names CAMUNDA_HUB_ADDRESS", () => {
		const error = classifyHubError(
			new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
			}),
		);
		assert.strictEqual(error.code, "connection-failed");
		assert.match(error.message, /Cannot reach Hub: .*CAMUNDA_HUB_ADDRESS/s);
	});

	test("a C8ctlError is passed through and other failures keep their class", () => {
		const own = new C8ctlError("cancelled", "stop");
		assert.strictEqual(classifyHubError(own), own);
		const error = classifyHubError(
			Object.assign(new Error("missing"), { status: 404 }),
		);
		assert.strictEqual(error.code, "not-found");
	});

	test("there is no signed-in user token provider yet", () => {
		assert.strictEqual(hubTokenProvider(), undefined);
	});

	test("hubCredentialSetName names the set the SDK chose, never a value", () => {
		const base = {
			CAMUNDA_HUB_ADDRESS: "https://hub.example.com",
			CAMUNDA_OAUTH_URL: "https://login.example.com/oauth/token",
		};
		const consoleSet = createHubApiClient({
			env: {
				...base,
				CAMUNDA_CONSOLE_CLIENT_ID: "console-id",
				CAMUNDA_CONSOLE_CLIENT_SECRET: "console-value",
			},
		});
		assert.match(
			hubCredentialSetName(consoleSet),
			/^the Console set \(CAMUNDA_CONSOLE_CLIENT_\*\)$/,
		);
		const clientSet = createHubApiClient({
			env: {
				...base,
				CAMUNDA_CLIENT_ID: "client-id",
				CAMUNDA_CLIENT_SECRET: "client-value",
			},
		});
		assert.strictEqual(hubCredentialSetName(clientSet), "CAMUNDA_CLIENT_*");
		for (const strategy of ["NONE", "none"]) {
			const none = createHubApiClient({
				env: {
					...base,
					CAMUNDA_AUTH_STRATEGY: strategy,
					CAMUNDA_CONSOLE_CLIENT_ID: "console-id",
					CAMUNDA_CONSOLE_CLIENT_SECRET: "console-value",
				},
			});
			assert.strictEqual(
				hubCredentialSetName(none),
				"none (CAMUNDA_AUTH_STRATEGY=NONE: no authentication is used)",
			);
		}
	});
});

describe("hub bearer-token seam", () => {
	test("a token provider's token is sent instead of the configured auth", async () => {
		requests.length = 0;
		const client = createHubApiClient({
			env: env({
				CAMUNDA_AUTH_STRATEGY: "OAUTH",
				CAMUNDA_CLIENT_ID: "unused",
				CAMUNDA_CLIENT_SECRET: "unused",
				CAMUNDA_OAUTH_URL: `${origin}/never-called`,
			}),
			tokenProvider: async () => "user-token",
		});
		await client.getInfo();
		assert.strictEqual(requests.length, 1);
		assert.strictEqual(requests[0].authorization, "Bearer user-token");
	});
});

describe("hub bearer-token fetch abort signal", () => {
	const hubEnv = () =>
		env({
			CAMUNDA_AUTH_STRATEGY: "NONE",
		});

	test("forwards the caller's exact signal, which aborts after dispatch", async () => {
		const seen: { signal?: AbortSignal | null; auth?: string | null }[] = [];
		const client = createHubApiClient({
			env: hubEnv(),
			tokenProvider: async () => "t",
			fetch: async (input, init) => {
				seen.push({
					signal: init?.signal,
					auth: new Request(input).headers.get("authorization"),
				});
				return new Response("{}");
			},
		});
		const wrapped = hubClientFetchOf(client);
		assert.ok(wrapped);
		const controller = new AbortController();
		await wrapped(`${origin}/x`, { signal: controller.signal });
		assert.strictEqual(seen.length, 1);
		assert.strictEqual(seen[0].signal, controller.signal);
		assert.strictEqual(seen[0].auth, "Bearer t");
		controller.abort();
		assert.strictEqual(seen[0].signal?.aborted, true);
	});

	test("passes no init when the caller gave no signal", async () => {
		const inits: (RequestInit | undefined)[] = [];
		const client = createHubApiClient({
			env: hubEnv(),
			tokenProvider: async () => "t",
			fetch: async (_input, init) => {
				inits.push(init);
				return new Response("{}");
			},
		});
		const wrapped = hubClientFetchOf(client);
		assert.ok(wrapped);
		await wrapped(`${origin}/x`);
		assert.deepStrictEqual(inits, [undefined]);
	});
});

describe("hub help and completion", () => {
	test("hub --help lists every generated command", async () => {
		const result = await c8WithEnv(env(), "hub", "--help");
		assert.strictEqual(result.status, 0, result.stderr);
		for (const command of hubApiCatalog.commands()) {
			assert.ok(
				result.stdout.includes(command.command.join(" ")),
				command.command.join(" "),
			);
		}
	});

	test("hub <resource> <verb> --help shows the command's usage", async () => {
		const result = await c8WithEnv(
			env({ C8CTL_OUTPUT_MODE: "text" }),
			"hub",
			"workspace",
			"get",
			"--help",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout, /c8ctl hub workspace get <workspaceKey>/);
	});

	test("hub catalog prints the catalog as JSON", async () => {
		const result = await c8WithEnv(env(), "hub", "catalog");
		assert.strictEqual(result.status, 0, result.stderr);
		const catalog = parseJson(result);
		assert.strictEqual(catalog.command, "c8ctl hub");
		assert.ok(Array.isArray(catalog.commands));
		assert.strictEqual(
			catalog.commands.length,
			hubApiCatalog.commands().length,
		);
	});

	test("bash completion offers hub and its resource words", async () => {
		const result = await c8WithEnv(env(), "completion", "bash");
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout, /\bhub\b/);
		assert.match(result.stdout, /project-snapshot/);
	});
});

describe("embedded Hub client log level", () => {
	const level = async (client: Promise<HubClient>) =>
		(await client).getConfig().logLevel;
	test("is silent without ctx.env (services never print)", async () => {
		assert.strictEqual(await level(createHubServiceClient({}, {})), "silent");
	});
	test("an explicit ctx.sdkLogLevel wins, with or without env", async () => {
		assert.strictEqual(
			await level(createHubServiceClient({}, { sdkLogLevel: "warn" })),
			"warn",
		);
		assert.strictEqual(
			await level(
				createHubServiceClient(
					{},
					{ env: { CAMUNDA_SDK_LOG_LEVEL: "debug" }, sdkLogLevel: "error" },
				),
			),
			"error",
		);
	});
	test("with ctx.env and no level, the env's level applies", async () => {
		assert.strictEqual(
			await level(
				createHubServiceClient({}, { env: { CAMUNDA_SDK_LOG_LEVEL: "debug" } }),
			),
			"debug",
		);
	});
});
