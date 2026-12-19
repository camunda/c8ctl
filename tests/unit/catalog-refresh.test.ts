/**
 * `c8ctl cluster-api refresh` / `c8ctl hub refresh`: a catalogue
 * refreshed from a newer spec adds the operations the installed SDK does
 * not know, sends them through the raw transport (with the profile's REST
 * base and the tenant default), keeps SDK operations on the SDK, and
 * `--reset` / a corrupt cache fall back to the SDK catalogue.
 */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { C8ctlError } from "../../src/core/index.ts";
import {
	callOperationByName,
	callOperationRequest,
	clusterSpecBases,
	getApiCatalogStatus,
	MAX_CATALOG_SPEC_BYTES,
	refreshApiCatalog,
	resetApiCatalog,
	withTenantDefault,
} from "../../src/services/index.ts";
import { readCatalogCache } from "../../src/utils/index.ts";
import { c8WithOptions, parseJson } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HUB_FIXTURE = resolve(
	__dirname,
	"..",
	"fixtures",
	"catalog-refresh",
	"hub-api.yaml",
);
// The group document a real Camunda 8.11 cluster serves (see its README).
const SERVED_8_11 = resolve(
	__dirname,
	"..",
	"fixtures",
	"catalog-refresh",
	"served-8.11",
	"orchestration-cluster-api.json",
);
const HUB_TOKEN = "hub-raw-token-must-not-leak";
const FIXTURE = resolve(
	__dirname,
	"..",
	"fixtures",
	"catalog-refresh",
	"rest-api.yaml",
);
// Refreshed specs with the SDK's multipart operations (and one new one, so
// the refreshed catalogue differs from the SDK's).
const MULTIPART_FIXTURE = resolve(
	__dirname,
	"..",
	"fixtures",
	"catalog-refresh",
	"rest-api-multipart.yaml",
);
const HUB_MULTIPART_FIXTURE = resolve(
	__dirname,
	"..",
	"fixtures",
	"catalog-refresh",
	"hub-api-multipart.yaml",
);

describe("API catalog refresh", () => {
	let server: Server;
	let port: number;
	let dir: string;
	let dataDir: string;
	let clusterServesGroup = true;
	// When set, served as the Orchestration Cluster API group document.
	let clusterDocOverride: unknown;
	// The path the group document is served at (only there), and the URL
	// swagger-config advertises for it (defaults to that path).
	const DEFAULT_GROUP_PATH = "/v3/api-docs/Orchestration%20Cluster%20API";
	let groupDocPath = DEFAULT_GROUP_PATH;
	let advertisedGroupUrl: string | undefined;
	// When set, the spec endpoints are served only under this path prefix.
	let specPrefix = "";
	let swaggerConfigMissing = false;
	// When set, sees each request first; returns true when it answered.
	let intercept:
		| ((
				req: IncomingMessage,
				res: import("node:http").ServerResponse,
		  ) => boolean)
		| undefined;
	const requests: {
		method?: string;
		url?: string;
		body: string;
		auth?: string;
		apiKey?: string;
		contentType?: string;
	}[] = [];

	before(async () => {
		server = createServer((req: IncomingMessage, res) => {
			let body = "";
			req.on("data", (c) => {
				body += c;
			});
			req.on("end", () => {
				if (req.url === "/oauth/token") {
					res.setHeader("content-type", "application/json");
					res.end(
						JSON.stringify({
							access_token: HUB_TOKEN,
							token_type: "Bearer",
							expires_in: 3600,
						}),
					);
					return;
				}
				const apiKey = req.headers["x-api-key"];
				requests.push({
					method: req.method,
					url: req.url,
					body,
					auth: req.headers.authorization,
					contentType: req.headers["content-type"],
					...(typeof apiKey === "string" && { apiKey }),
				});
				if (req.url?.startsWith("/api/v2/widgets/forbidden")) {
					res.statusCode = 403;
					res.setHeader("content-type", "application/problem+json");
					// A response that echoes the token must not leak it.
					res.end(
						JSON.stringify({
							title: "Forbidden",
							status: 403,
							detail: `rejected token ${HUB_TOKEN}`,
						}),
					);
					return;
				}
				if (intercept?.(req, res)) return;
				if (specPrefix && req.url?.includes("/v3/api-docs")) {
					if (!req.url.startsWith(`${specPrefix}/`)) {
						res.statusCode = 404;
						res.end();
						return;
					}
					req.url = req.url.slice(specPrefix.length);
				}
				if (swaggerConfigMissing && req.url === "/v3/api-docs/swagger-config") {
					res.statusCode = 404;
					res.end();
					return;
				}
				res.setHeader("content-type", "application/json");
				if (req.url === "/v2/topology") {
					res.end(
						JSON.stringify({
							brokers: [],
							clusterSize: 1,
							partitionsCount: 1,
							replicationFactor: 1,
							gatewayVersion: "8.9.0",
							lastCompletedChangeId: "-1",
						}),
					);
					return;
				}
				if (req.url === "/v3/api-docs/swagger-config") {
					res.end(
						JSON.stringify({
							urls: clusterServesGroup
								? [
										{
											url: advertisedGroupUrl ?? groupDocPath,
											name: "Orchestration Cluster API",
										},
									]
								: [],
						}),
					);
					return;
				}
				if (req.url === "/v3/api-docs") {
					// springdoc's default document: every controller, Java
					// method names, paths outside /v2.
					res.end(
						JSON.stringify({
							openapi: "3.0.3",
							info: { title: "OpenAPI definition", version: "v0" },
							paths: {
								"/v2/probes/search": {
									post: {
										operationId: "search_4",
										responses: { "200": { description: "ok" } },
									},
								},
								"/actuator/health": {
									get: {
										operationId: "health",
										responses: { "200": { description: "ok" } },
									},
								},
							},
						}),
					);
					return;
				}
				if (
					(req.url === DEFAULT_GROUP_PATH || req.url === groupDocPath) &&
					(req.url !== groupDocPath || !clusterServesGroup)
				) {
					res.statusCode = 404;
					res.end(JSON.stringify({ title: "Not Found", status: 404 }));
					return;
				}
				if (req.url === groupDocPath && clusterDocOverride !== undefined) {
					res.end(
						typeof clusterDocOverride === "string"
							? clusterDocOverride
							: JSON.stringify(clusterDocOverride),
					);
					return;
				}
				if (req.url === groupDocPath) {
					res.end(
						JSON.stringify({
							openapi: "3.0.3",
							info: { title: "Orchestration Cluster API", version: "0.1" },
							paths: {
								"/v2/probes/search": {
									post: {
										operationId: "searchProbesNew",
										summary: "Search probes",
										tags: ["Probe"],
										requestBody: {
											content: {
												"application/json": { schema: { type: "object" } },
											},
										},
										responses: { "200": { description: "ok" } },
									},
								},
							},
						}),
					);
					return;
				}
				res.end(JSON.stringify({ method: req.method, url: req.url, body }));
			});
		});
		// Refreshing a large spec holds the event loop for seconds; keep the
		// idle keep-alive socket open across it so the next request reuses it.
		server.keepAliveTimeout = 60_000;
		port = await listenOnLoopback(server);
		dir = mkdtempSync(join(tmpdir(), "c8ctl-catalog-test-"));
	});

	after(() => {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	});

	beforeEach(() => {
		dataDir = mkdtempSync(join(dir, "data-"));
		requests.length = 0;
	});

	function run(...args: string[]) {
		return c8WithOptions(
			{
				env: {
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_BASE_URL: `http://127.0.0.1:${port}/v2`,
				},
				cwd: dir,
			},
			...args,
		);
	}

	async function ok(...args: string[]) {
		const result = await run(...args);
		assert.strictEqual(
			result.status,
			0,
			`c8ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`,
		);
		return result;
	}

	test("refresh --spec adds the operations the SDK does not know", async () => {
		const refreshed = await ok(
			"--json",
			"cluster-api",
			"refresh",
			"--spec",
			FIXTURE,
		);
		const result = parseJson(refreshed);
		assert.ok(result && typeof result === "object" && !Array.isArray(result));
		assert.deepStrictEqual(result.addedOperations, [
			"createWidgetTag",
			"getWidget",
			"searchWidgets",
		]);
		assert.strictEqual(result.state, "refreshed");
		// The bundler's progress output stays off stdout.
		assert.ok(!refreshed.stdout.includes("camunda-schema-bundler"));

		const help = await ok("cluster-api", "--help");
		assert.match(help.stdout, /Catalog: refreshed from .*rest-api\.yaml/);
		assert.match(help.stdout, /widget get\s+Get a widget \(new\)/);
		assert.match(help.stdout, /topology get\s+Get cluster topology\n/);

		const catalog = await ok("cluster-api", "catalog");
		assert.match(catalog.stdout, /"source": "refreshed"/);
		assert.match(catalog.stdout, /"inSdk": false/);
	});

	test("a refreshed catalog carries field-level addedInVersion into help", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const help = await ok("cluster-api", "widgets", "search", "--help");
		assert.match(
			help.stdout,
			/--sort <json>\s+array<string>\s+\(Camunda 8\.11\+\)/,
		);
		const cached = readCatalogCache("cluster-api", dataDir);
		assert.strictEqual(cached.kind, "cache");
		const op = cached.cache.operations.find(
			(o) => o.operationId === "searchWidgets",
		);
		assert.deepStrictEqual(
			op?.requestBodyFields?.map((f) => [f.name, f.addedInVersion]),
			[
				["filter", undefined],
				["sort", "8.11"],
			],
		);
	});

	test("an inline request body gets body field flags and field versions", async () => {
		const inlineSpec = join(dir, "rest-api-inline.yaml");
		// The fixture is YAML, checked out with CRLF on Windows: normalize
		// line endings so the multi-line replacements below match.
		const spec = readFileSync(FIXTURE, "utf8")
			.replace(/\r\n/g, "\n")
			.replace(
				'              $ref: "#/components/schemas/WidgetSearchQuery"\n',
				[
					"              type: object",
					"              x-properties-added-in-version:",
					"                - propertyName: zoom",
					'                  addedInVersion: "8.12"',
					"              properties:",
					"                zoom:",
					"                  type: integer",
					"                filter:",
					'                  $ref: "#/components/schemas/WidgetFilter"',
					"",
				].join("\n"),
			)
			.replace(
				"    WidgetSearchQuery:\n",
				[
					"    WidgetFilter:",
					"      type: object",
					"      properties:",
					"        tenantId:",
					"          type: string",
					"    WidgetSearchQuery:",
					"",
				].join("\n"),
			);
		assert.ok(spec.includes("propertyName: zoom"));
		writeFileSync(inlineSpec, spec);
		await ok("cluster-api", "refresh", "--spec", inlineSpec);
		const cached = readCatalogCache("cluster-api", dataDir);
		assert.strictEqual(cached.kind, "cache");
		const op = cached.cache.operations.find(
			(o) => o.operationId === "searchWidgets",
		);
		assert.deepStrictEqual(
			op?.requestBodyFields?.map((f) => [f.name, f.addedInVersion]),
			[
				["zoom", "8.12"],
				["filter", undefined],
			],
		);
		assert.deepStrictEqual(
			op?.requestBodyFields?.[1]?.fields?.map((f) => f.name),
			["tenantId"],
		);
		const help = await ok("cluster-api", "widgets", "search", "--help");
		assert.match(help.stdout, /--zoom <\w+>\s+integer\s+\(Camunda 8\.12\+\)/);
		assert.match(help.stdout, /--filter <json>/);
		const result = await ok(
			"cluster-api",
			"widgets",
			"search",
			"--body",
			'{"zoom":1}',
		);
		assert.match(
			result.stdout + result.stderr,
			/body field 'zoom' needs Camunda 8\.12 or later/,
		);
	});

	test("version warnings sanitize escape sequences from refreshed spec metadata", async () => {
		const terminalSpec = join(dir, "rest-api-terminal.yaml");
		const spec = readFileSync(FIXTURE, "utf8").replace(
			'addedInVersion: "8.11"',
			'addedInVersion: "99.0\\u001b]52;c;clipboard\\u0007"',
		);
		writeFileSync(terminalSpec, spec);
		await ok("cluster-api", "refresh", "--spec", terminalSpec);
		const result = await ok(
			"cluster-api",
			"widgets",
			"search",
			"--body",
			'{"sort":["name"]}',
		);
		assert.match(
			result.stdout + result.stderr,
			/body field 'sort' needs Camunda 99\.0/,
		);
		assert.ok(!(result.stdout + result.stderr).includes("\u001b"));
		assert.ok(!(result.stdout + result.stderr).includes("\u0007"));
	});

	test("body-bound positionals are version-checked with request precedence", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);

		const positional = await ok(
			"cluster-api",
			"widget-tag",
			"create",
			"red",
			"code-value",
			"7",
		);
		assert.match(
			positional.stdout + positional.stderr,
			/body field 'name' needs Camunda 8\.11 or later; the cluster runs 8\.9\.0/,
		);
		assert.ok(
			requests.some((r) => r.url === "/v2/widgets/tags/7?code=code-value"),
		);
		assert.ok(requests.some((r) => r.body === '{"name":"red"}'));

		requests.length = 0;
		const overridden = await ok(
			"cluster-api",
			"widget-tag",
			"create",
			"blue",
			"code-value",
			"7",
			"--body",
			'{"name":"from-body"}',
		);
		assert.match(
			overridden.stdout + overridden.stderr,
			/body field 'name' needs Camunda 8\.11 or later; the cluster runs 8\.9\.0/,
		);
		assert.ok(requests.some((r) => r.body === '{"name":"blue"}'));
	});

	test("a refreshed operation is sent raw to the profile's REST base", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const got = parseJson(
			await ok("cluster-api", "widget", "get", "7", "--includeHistory", "true"),
		);
		assert.deepStrictEqual(got, {
			method: "GET",
			url: "/v2/widgets/7?includeHistory=true",
			body: "",
		});
		await ok("cluster-api", "widgets", "search", "--body", '{"filter":{}}');
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url, r.body]),
			[
				["GET", "/v2/widgets/7?includeHistory=true", ""],
				["POST", "/v2/widgets/search", '{"filter":{}}'],
			],
		);
	});

	test("--dry-run previews a refreshed operation without sending it", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const preview = parseJson(
			await ok("cluster-api", "widget", "get", "9", "--dry-run"),
		);
		assert.deepStrictEqual(preview, {
			dryRun: true,
			command: "cluster-api widget get",
			method: "GET",
			url: `http://127.0.0.1:${port}/v2/widgets/9`,
		});
		assert.strictEqual(requests.length, 0);
	});

	test("an operation the SDK knows still goes through the SDK", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const preview = parseJson(
			await ok("cluster-api", "topology", "get", "--dry-run"),
		);
		assert.ok(
			preview && typeof preview === "object" && !Array.isArray(preview),
		);
		assert.strictEqual(preview.url, `http://127.0.0.1:${port}/v2/topology`);
	});

	test("--reset restores the SDK catalog", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const reset = await ok("cluster-api", "refresh", "--reset");
		assert.match(reset.stdout, /SDK catalog is in use again/);
		const help = await ok("cluster-api", "--help");
		assert.match(help.stdout, /Catalog: SDK/);
		assert.doesNotMatch(help.stdout, /\(new\)/);
		const unknown = await run("cluster-api", "widget", "get", "7");
		assert.notStrictEqual(unknown.status, 0);
	});

	test("a corrupt cache falls back to the SDK catalog with a warning", async () => {
		mkdirSync(join(dataDir, "catalogs", "cluster-api"), { recursive: true });
		writeFileSync(
			join(dataDir, "catalogs", "cluster-api", "catalog.json"),
			"{not json",
		);
		const help = await ok("cluster-api", "--help");
		assert.match(help.stdout + help.stderr, /catalog is unreadable/);
		assert.match(help.stdout, /Catalog: SDK/);
	});

	test("a failed refresh keeps the previous catalog", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const bad = join(dir, "bad.yaml");
		writeFileSync(
			bad,
			"openapi: 3.0.3\ninfo: {title: x, version: '1'}\npaths: {}\n",
		);
		const failed = await run("cluster-api", "refresh", "--spec", bad);
		assert.notStrictEqual(failed.status, 0);
		const help = await ok("cluster-api", "--help");
		assert.match(help.stdout, /widget get\s+Get a widget \(new\)/);
		assert.deepStrictEqual(
			readdirSync(join(dataDir, "catalogs", "cluster-api")),
			["catalog.json"],
		);
		assert.ok(
			!readdirSync(join(dataDir, "catalogs")).some((e) =>
				e.startsWith(".refresh-"),
			),
		);
	});

	test("refreshed cluster-api multipart operations take --file end to end", async () => {
		await ok("cluster-api", "refresh", "--spec", MULTIPART_FIXTURE);
		const help = await ok("cluster-api", "--help");
		assert.match(help.stdout, /Catalog: refreshed/);
		const a = join(dir, "multipart-a.bpmn");
		const b = join(dir, "multipart-b.txt");
		writeFileSync(a, "<bpmn-content-a/>");
		writeFileSync(b, "document-content-b");

		const cases: { args: string[]; url: string; field: string }[] = [
			{
				args: ["deployment", "create", "--file", a, "--file", b],
				url: "/v2/deployments",
				field: "resources",
			},
			{
				args: ["document", "create", "--file", b],
				url: "/v2/documents",
				field: "file",
			},
			{
				args: ["documents", "create", "--file", a, "--file", b],
				url: "/v2/documents/batch",
				field: "files",
			},
		];
		for (const c of cases) {
			requests.length = 0;
			const result = await run("cluster-api", ...c.args);
			const sent = requests.find((r) => r.url?.startsWith(c.url));
			assert.ok(
				sent,
				`cluster-api ${c.args.join(" ")} sent nothing to ${c.url}: ${result.stdout}${result.stderr}`,
			);
			assert.strictEqual(sent.method, "POST");
			assert.match(sent.contentType ?? "", /^multipart\/form-data; boundary=/);
			// Every file is its own part, under the operation's field, with
			// its name and contents; there are no other file parts.
			const fileParts = multipartFileParts(sent, c.url);
			const files = c.args.filter((_, i) => c.args[i - 1] === "--file");
			const expected = files.map((f) => ({
				field: c.field,
				filename: f === a ? "multipart-a.bpmn" : "multipart-b.txt",
				content: f === a ? "<bpmn-content-a/>" : "document-content-b",
			}));
			assert.deepStrictEqual(fileParts, expected, `${c.url} file parts`);
		}
		// A multipart command without its file flag is invalid input.
		const missing = await run("cluster-api", "document", "create");
		assert.notStrictEqual(missing.status, 0);
		assert.match(missing.stdout + missing.stderr, /--file is required/);
	});

	test("a refreshed hub multipart operation takes --readme and --template end to end", async () => {
		await okHub("hub", "refresh", "--spec", HUB_MULTIPART_FIXTURE);
		const readme = join(dir, "asset-readme.md");
		const template = join(dir, "asset-template.json");
		writeFileSync(readme, "---\ntemplate: asset-template.json\n---\n# readme");
		writeFileSync(template, '{"id":"asset-template"}');
		requests.length = 0;
		const result = await runHub(
			"hub",
			"catalog-assets",
			"ingest",
			"--readme",
			readme,
			"--template",
			template,
		);
		const sent = requests.find((r) =>
			r.url?.startsWith("/api/v2/catalog/assets/ingestion"),
		);
		assert.ok(sent, `nothing sent: ${result.stdout}${result.stderr}`);
		assert.strictEqual(sent.method, "PUT");
		assert.match(sent.contentType ?? "", /^multipart\/form-data; boundary=/);
		// Each file is its own part, under its own field, with its own name
		// and contents; there are no other file parts.
		assert.deepStrictEqual(multipartFileParts(sent, sent.url ?? ""), [
			{
				field: "readme",
				filename: "asset-readme.md",
				content: "---\ntemplate: asset-template.json\n---\n# readme",
			},
			{
				field: "template",
				filename: "asset-template.json",
				content: '{"id":"asset-template"}',
			},
		]);
	});

	function multipartFileParts(
		sent: { contentType?: string; body: string },
		label: string,
	) {
		const boundary = /boundary=(.+)$/.exec(sent.contentType ?? "")?.[1];
		assert.ok(boundary, `${label} has no multipart boundary`);
		return sent.body
			.split(`--${boundary.replace(/^"|"$/g, "")}`)
			.map((raw) => {
				const sep = raw.indexOf("\r\n\r\n");
				if (sep < 0) return undefined;
				const head = raw.slice(0, sep);
				const filename = /filename="([^"]*)"/.exec(head)?.[1];
				if (filename === undefined) return undefined;
				return {
					field: /\bname="([^"]*)"/.exec(head)?.[1],
					filename,
					content: raw.slice(sep + 4).replace(/\r\n$/, ""),
				};
			})
			.filter((p) => p !== undefined);
	}

	function runHub(...args: string[]) {
		return c8WithOptions(
			{
				env: {
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_HUB_ADDRESS: `http://127.0.0.1:${port}`,
					CAMUNDA_AUTH_STRATEGY: "OAUTH",
					CAMUNDA_CLIENT_ID: "client-id",
					CAMUNDA_CLIENT_SECRET: "client-secret",
					CAMUNDA_OAUTH_URL: `http://127.0.0.1:${port}/oauth/token`,
					CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
				},
				cwd: dir,
			},
			...args,
		);
	}

	async function okHub(...args: string[]) {
		const result = await runHub(...args);
		assert.strictEqual(
			result.status,
			0,
			`c8ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`,
		);
		return result;
	}

	test("hub refresh runs a new operation raw with Hub auth; SDK operations stay on the SDK; reset restores", async () => {
		await okHub("hub", "refresh", "--spec", HUB_FIXTURE);
		const help = await okHub("hub", "--help");
		assert.match(help.stdout, /widget get\s+Get a widget \(new\)/);

		const got = parseJson(await okHub("hub", "widget", "get", "3"));
		assert.deepStrictEqual(got, {
			method: "GET",
			url: "/api/v2/widgets/3",
			body: "",
		});
		assert.strictEqual(requests.at(-1)?.auth, `Bearer ${HUB_TOKEN}`);

		const preview = parseJson(
			await okHub("hub", "widget", "get", "4", "--dry-run"),
		);
		assert.deepStrictEqual(preview, {
			dryRun: true,
			command: "hub widget get",
			method: "GET",
			url: `http://127.0.0.1:${port}/api/v2/widgets/4`,
		});

		requests.length = 0;
		await okHub("hub", "info", "get");
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url, r.auth]),
			[["GET", "/api/v2/info", `Bearer ${HUB_TOKEN}`]],
		);

		const reset = await okHub("hub", "refresh", "--reset");
		assert.match(reset.stdout, /SDK catalog is in use again/);
		const unknown = await runHub("hub", "widget", "get", "3");
		assert.notStrictEqual(unknown.status, 0);
	});

	for (const json of [false, true]) {
		test(`a refreshed Hub operation's 403 prints no token${json ? " (--json)" : " (--verbose)"}`, async () => {
			await okHub("hub", "refresh", "--spec", HUB_FIXTURE);
			const result = await runHub(
				...(json ? ["--json"] : ["--verbose"]),
				"hub",
				"widget",
				"get",
				"forbidden",
			);
			assert.notStrictEqual(result.status, 0);
			const output = `${result.stdout}${result.stderr}`;
			assert.match(output, /Hub denied the request \(HTTP 403\)/);
			assert.ok(!output.includes(HUB_TOKEN), output);
			assert.ok(!output.includes("rejected token"), output);
		});
	}

	test("a refreshed query parameter named like a refresh flag gets a query- flag", async () => {
		await okHub("hub", "refresh", "--spec", HUB_FIXTURE);
		const preview = parseJson(
			await okHub(
				"hub",
				"widget",
				"get",
				"5",
				"--query-reset",
				"true",
				"--dry-run",
			),
		);
		assert.ok(
			preview && typeof preview === "object" && !Array.isArray(preview),
		);
		assert.strictEqual(
			preview.url,
			`http://127.0.0.1:${port}/api/v2/widgets/5?reset=true`,
		);
	});

	test("refresh and reset regenerate installed completion scripts", async () => {
		const file = join(dataDir, "completions", "c8ctl.bash");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "# stale\n");
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		assert.match(readFileSync(file, "utf8"), /includeHistory/);
		await ok("cluster-api", "refresh", "--reset");
		assert.doesNotMatch(readFileSync(file, "utf8"), /includeHistory/);
	});

	test("a cache with a non-string description falls back to the SDK catalog", async () => {
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		const file = join(dataDir, "catalogs", "cluster-api", "catalog.json");
		const cache = JSON.parse(readFileSync(file, "utf8"));
		cache.operations[0].description = {};
		writeFileSync(file, JSON.stringify(cache));
		const help = await ok("cluster-api", "--help");
		assert.match(help.stdout, /Catalog: SDK/);
		assert.match(`${help.stdout}${help.stderr}`, /unreadable/);
	});

	test("a refresh leaves other refreshes' temp files alone", async () => {
		const cacheDir = join(dataDir, "catalogs", "cluster-api");
		mkdirSync(cacheDir, { recursive: true });
		const foreign = join(cacheDir, ".catalog.other.tmp");
		writeFileSync(foreign, "{}");
		await ok("cluster-api", "refresh", "--spec", FIXTURE);
		assert.ok(existsSync(foreign));
	});

	test("hub refresh needs --spec", async () => {
		const result = await run("hub", "refresh");
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stdout + result.stderr, /--spec/);
	});

	test("refresh --dry-run writes nothing", async () => {
		const preview = parseJson(
			await ok("cluster-api", "refresh", "--ref", "stable/8.9", "--dry-run"),
		);
		assert.deepStrictEqual(preview, {
			dryRun: true,
			command: "cluster-api refresh",
			action: "refresh",
			source: { kind: "ref", ref: "stable/8.9" },
		});
		assert.ok(!existsSync(join(dataDir, "catalogs")));
	});

	describe("services", () => {
		const target = () => ({
			cluster: {
				baseUrl: `http://127.0.0.1:${port}/v2`,
				authStrategy: "NONE" as const,
			},
		});

		test("refreshApiCatalog --from-cluster reads the Orchestration Cluster API group", async () => {
			const result = await refreshApiCatalog(
				{ namespace: "cluster-api", fromCluster: { target: target() } },
				{ dataDir },
			);
			assert.deepStrictEqual(result.addedOperations, ["searchProbesNew"]);
			// The cluster's /v2/… paths are relative to the REST base (…/v2).
			const preview = callOperationRequest(
				{ operation: "searchProbesNew", input: {} },
				undefined,
				{ restAddress: `http://127.0.0.1:${port}/v2` },
				{ dataDir },
			);
			assert.strictEqual(
				preview.url,
				`http://127.0.0.1:${port}/v2/probes/search`,
			);
			assert.deepStrictEqual(result.manifest.source, {
				kind: "cluster",
				url: `http://127.0.0.1:${port}/v3/api-docs/Orchestration%20Cluster%20API`,
			});
			assert.strictEqual(
				getApiCatalogStatus({ namespace: "cluster-api" }, { dataDir }).state,
				"refreshed",
			);
		});

		for (const [name, ref] of [
			["a local file", "LOCAL_FILE"],
			["a missing path", "/tmp/c8ctl-does-not-exist.json"],
			["/dev/zero", "/dev/zero"],
			["a file: URL", "file:///etc/passwd"],
		] as const) {
			test(`--from-cluster rejects an external $ref to ${name}`, async () => {
				const canary = join(dataDir, "canary.txt");
				writeFileSync(canary, "C8CTL_CANARY_MARKER");
				const doc = JSON.parse(readFileSync(SERVED_8_11, "utf8"));
				doc.paths["/v2/topology"].get["x-sec"] = {
					$ref: ref === "LOCAL_FILE" ? canary : ref,
				};
				clusterDocOverride = doc;
				try {
					await assert.rejects(
						refreshApiCatalog(
							{ namespace: "cluster-api", fromCluster: { target: target() } },
							{ dataDir },
						),
						(error: unknown) =>
							error instanceof C8ctlError &&
							error.code === "invalid-spec" &&
							/external \$ref/.test(error.message),
					);
				} finally {
					clusterDocOverride = undefined;
				}
				assert.ok(
					!existsSync(join(dataDir, "catalogs", "cluster-api", "catalog.json")),
				);
			});
		}

		test("--spec <url> rejects YAML alias amplification past the JSON budget", async () => {
			const big = "a".repeat(1024 * 1024);
			const refs = Array.from({ length: 60 }, () => "*s").join(", ");
			clusterDocOverride = `openapi: 3.0.3\ninfo: {title: x, version: '1'}\nbig: &s ${big}\nx: [${refs}]\npaths: {}\n`;
			try {
				await assert.rejects(
					refreshApiCatalog(
						{
							namespace: "cluster-api",
							spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-spec" &&
						/expands to more than/.test(error.message),
				);
			} finally {
				clusterDocOverride = undefined;
			}
		});

		for (const [label, scalar] of [
			["non-ASCII", `"${"\u00e9".repeat(512 * 1024)}"`],
			["escaped", `"${"\\n".repeat(512 * 1024)}"`],
		] as const) {
			test(`--spec <url> counts ${label} characters as escaped UTF-8 bytes in the JSON budget`, async () => {
				// 512 Ki chars, ~1 MiB as JSON; 45 aliases stay under 40 Mi UTF-16
				// units but expand past 40 MiB of JSON bytes.
				const refs = Array.from({ length: 45 }, () => "*s").join(", ");
				clusterDocOverride = `openapi: 3.0.3\ninfo: {title: x, version: '1'}\nbig: &s ${scalar}\nx: [${refs}]\npaths: {}\n`;
				try {
					await assert.rejects(
						refreshApiCatalog(
							{
								namespace: "cluster-api",
								spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
							},
							{ dataDir },
						),
						(error: unknown) =>
							error instanceof C8ctlError &&
							error.code === "invalid-spec" &&
							/expands to more than/.test(error.message),
					);
				} finally {
					clusterDocOverride = undefined;
				}
			});
		}

		test("--spec <url> rejects a small spec whose nested aliases expand past the budget", async () => {
			// Billion laughs: each level aliases the one below ten times.
			const lines = [
				"l0: &l0 [lol, lol, lol, lol, lol, lol, lol, lol, lol, lol]",
			];
			for (let i = 1; i <= 9; i++) {
				const refs = Array.from({ length: 10 }, () => `*l${i - 1}`).join(", ");
				lines.push(`l${i}: &l${i} [${refs}]`);
			}
			const yaml = `openapi: 3.0.3\ninfo: {title: x, version: '1'}\n${lines.join("\n")}\npaths: {}\n`;
			assert.ok(yaml.length < 4096);
			clusterDocOverride = yaml;
			try {
				await assert.rejects(
					refreshApiCatalog(
						{
							namespace: "cluster-api",
							spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError && error.code === "invalid-spec",
				);
			} finally {
				clusterDocOverride = undefined;
			}
		});

		test("--spec <url> accepts a large spec within the JSON budget", async () => {
			const doc = JSON.parse(readFileSync(SERVED_8_11, "utf8"));
			// ~8 MiB served (however the test server indents it): under both caps.
			doc.info["x-pad"] = "a".repeat(8 * 1024 * 1024);
			clusterDocOverride = doc;
			try {
				await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: target() } },
					{ dataDir },
				);
			} finally {
				clusterDocOverride = undefined;
			}
		});

		test("--spec <url> rejects a self-referencing YAML alias without hanging", async () => {
			clusterDocOverride =
				"openapi: 3.0.3\ninfo: {title: x, version: '1'}\nloop: &x {c: {$ref: 'file:///etc/passwd'}, b: *x}\npaths: {}\n";
			try {
				await assert.rejects(
					refreshApiCatalog(
						{
							namespace: "cluster-api",
							spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-spec" &&
						/external \$ref/.test(error.message),
				);
			} finally {
				clusterDocOverride = undefined;
			}
		});

		for (const [tag, body] of [
			["!!omap", "!!omap [{c: {$ref: 'file:///etc/passwd'}}]"],
			["!!pairs", "!!pairs [{c: {$ref: 'file:///etc/passwd'}}]"],
			["!!set", "!!set {a: null}"],
			["sequence key", "{ ? [ $ref ] : 'file:///etc/passwd' }"],
			["mapping key", "{ ? { $ref: 1 } : 'file:///etc/passwd' }"],
			// Parser differentials: duplicate keys and merge keys.
			["duplicate key", "{ c: {a: 1}, c: {$ref: 'file:///etc/passwd'} }"],
			["merge key", "{ <<: {$ref: 'file:///etc/passwd'}, a: 1 }"],
		]) {
			test(`--spec <url> rejects a YAML ${tag} collection`, async () => {
				clusterDocOverride = `openapi: 3.0.3\ninfo: {title: x, version: '1'}\nx: ${body}\npaths: {}\n`;
				try {
					await assert.rejects(
						refreshApiCatalog(
							{
								namespace: "cluster-api",
								spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
							},
							{ dataDir },
						),
						(error: unknown) =>
							error instanceof C8ctlError &&
							error.code === "invalid-spec" &&
							/external \$ref|!!omap|cannot be parsed/.test(error.message),
					);
				} finally {
					clusterDocOverride = undefined;
				}
			});
		}

		test("--spec <url> rejects a YAML 1.1 !!binary scalar before walking it", async () => {
			clusterDocOverride = `%YAML 1.1\n---\nopenapi: 3.0.3\ninfo: {title: x, version: '1'}\nx: !!binary aGVsbG8gd29ybGQ=\npaths: {}\n`;
			try {
				await assert.rejects(
					refreshApiCatalog(
						{
							namespace: "cluster-api",
							spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-spec" &&
						/!!binary/.test(error.message),
				);
			} finally {
				clusterDocOverride = undefined;
			}
		});

		test("--spec <url> refreshes a valid spec whose parameter has a 200,000-value enum", async () => {
			const values = Array.from({ length: 200_000 }, (_, i) => `c${i}`);
			clusterDocOverride = {
				openapi: "3.0.3",
				info: { title: "x", version: "1" },
				paths: {
					"/colors/{color}": {
						get: {
							operationId: "getColor",
							summary: "Get a color",
							tags: ["Color"],
							parameters: [
								{
									name: "color",
									in: "path",
									required: true,
									schema: { $ref: "#/components/schemas/Color" },
								},
								{
									name: "shade",
									in: "query",
									required: false,
									schema: { $ref: "#/components/schemas/Color" },
								},
							],
							responses: { "200": { description: "ok" } },
						},
					},
				},
				components: {
					schemas: { Color: { type: "string", enum: values } },
				},
			};
			try {
				// Must succeed: a large enum is valid, not a DoS.
				await refreshApiCatalog(
					{
						namespace: "cluster-api",
						spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
					},
					{ dataDir },
				);
			} finally {
				clusterDocOverride = undefined;
			}
			const read = readCatalogCache("cluster-api", dataDir);
			assert.strictEqual(read.kind, "cache");
			const op =
				read.kind === "cache"
					? read.cache.operations.find((o) => o.operationId === "getColor")
					: undefined;
			assert.ok(op, "getColor is in the refreshed catalog");
			assert.deepStrictEqual(
				op.queryParams.map((q) => q.name),
				["shade"],
			);
			// The enum's values are usable: the last one goes out as sent.
			const last = values[values.length - 1];
			const result = await callOperationByName(
				{
					target: target(),
					operation: "getColor",
					input: { color: last, shade: values[0] },
				},
				{ dataDir },
			);
			assert.deepStrictEqual(result, {
				method: "GET",
				url: `/v2/colors/${last}?shade=${values[0]}`,
				body: "",
			});
		});

		test("--spec <url> refuses an oversized spec with a clear, bounded error", async () => {
			clusterDocOverride = `{"openapi":"3.0.3","info":{"title":"x","version":"1"},"paths":{},"x":"${"a".repeat(MAX_CATALOG_SPEC_BYTES)}"}`;
			try {
				await assert.rejects(
					refreshApiCatalog(
						{
							namespace: "cluster-api",
							spec: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "response-too-large" &&
						!(error instanceof RangeError),
				);
			} finally {
				clusterDocOverride = undefined;
			}
			assert.notStrictEqual(
				readCatalogCache("cluster-api", dataDir).kind,
				"cache",
			);
		});

		test("--from-cluster bundles the served 8.11 document and keeps the tenant default", async () => {
			clusterDocOverride = JSON.parse(readFileSync(SERVED_8_11, "utf8"));
			try {
				await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: target() } },
					{ dataDir },
				);
			} finally {
				clusterDocOverride = undefined;
			}
			const read = readCatalogCache("cluster-api", dataDir);
			assert.strictEqual(read.kind, "cache");
			const operations = read.kind === "cache" ? read.cache.operations : [];
			for (const [operationId, byId, byKey] of [
				[
					"createProcessInstance",
					{ processDefinitionId: "p" },
					{ processDefinitionKey: "1" },
				],
				[
					"suspendProcessDefinitions",
					{ processDefinitionId: "p" },
					{ processDefinitionKey: "1" },
				],
				[
					"resumeProcessDefinitions",
					{ processDefinitionId: "p" },
					{ processDefinitionKey: "1" },
				],
			] as const) {
				const spec = operations.find((o) => o.operationId === operationId);
				assert.ok(spec, `${operationId} is in the refreshed catalog`);
				assert.ok(
					(spec.optionalTenantIdInBodyVariants?.length ?? 0) > 0,
					`${operationId} lists its tenant variants`,
				);
				// A name the SDK does not know, so only the catalog's facts apply.
				const name = `${operationId}FromCatalog`;
				assert.deepStrictEqual(withTenantDefault(name, byId, "t1", spec), {
					...byId,
					tenantId: "t1",
				});
				// The catalog fills in the tenant exactly as the SDK's metadata
				// does (createProcessInstance sends it by key too).
				for (const input of [byId, byKey]) {
					assert.deepStrictEqual(
						withTenantDefault(name, input, "t1", spec),
						withTenantDefault(operationId, input, "t1"),
						`${operationId} ${JSON.stringify(input)}`,
					);
				}
			}
			// The served spec inlines every request body: the body
			// fields still become flags, with their minimum versions.
			const jobs = operations.find((o) => o.operationId === "searchJobs");
			const names = jobs?.requestBodyFields?.map((f) => f.name) ?? [];
			for (const field of ["filter", "sort", "page"]) {
				assert.ok(names.includes(field), `searchJobs has --${field}`);
			}
			const versioned = operations.filter((o) =>
				o.requestBodyFields?.some((f) => f.addedInVersion !== undefined),
			);
			assert.ok(versioned.length > 16, `${versioned.length} versioned bodies`);
		});

		test("callOperationByName sends a refreshed operation raw; preview matches", async () => {
			await refreshApiCatalog(
				{ namespace: "cluster-api", spec: FIXTURE },
				{ dataDir },
			);
			const result = await callOperationByName(
				{
					target: target(),
					operation: "getWidget",
					input: { widgetKey: "5" },
				},
				{ dataDir },
			);
			assert.deepStrictEqual(result, {
				method: "GET",
				url: "/v2/widgets/5",
				body: "",
			});
			const preview = callOperationRequest(
				{ operation: "getWidget", input: { widgetKey: "5" } },
				undefined,
				{ restAddress: `http://127.0.0.1:${port}/v2` },
				{ dataDir },
			);
			assert.strictEqual(preview.url, `http://127.0.0.1:${port}/v2/widgets/5`);
		});

		test("the raw path keeps the services contract", async () => {
			await refreshApiCatalog(
				{ namespace: "cluster-api", spec: FIXTURE },
				{ dataDir },
			);
			await assert.rejects(
				callOperationByName(
					{ target: target(), operation: "getWidget", input: {} },
					{ dataDir },
				),
				(e: unknown) =>
					e instanceof C8ctlError &&
					e.code === "invalid-input" &&
					e.field === "widgetKey",
			);
			const controller = new AbortController();
			controller.abort();
			await assert.rejects(
				callOperationByName(
					{
						target: target(),
						operation: "getWidget",
						input: { widgetKey: "1" },
					},
					{ dataDir, signal: controller.signal },
				),
				(e: unknown) => e instanceof C8ctlError && e.code === "cancelled",
			);
			resetApiCatalog({ namespace: "cluster-api" }, { dataDir });
			await assert.rejects(
				callOperationByName(
					{
						target: target(),
						operation: "getWidget",
						input: { widgetKey: "1" },
					},
					{ dataDir },
				),
				(e: unknown) =>
					e instanceof C8ctlError &&
					e.code === "invalid-input" &&
					e.field === "operation",
			);
		});

		test("resetApiCatalog honours an aborted signal and keeps the cache", async () => {
			const controller = new AbortController();
			controller.abort();
			assert.throws(
				() =>
					resetApiCatalog(
						{ namespace: "cluster-api" },
						{ dataDir, signal: controller.signal },
					),
				(e: unknown) => e instanceof C8ctlError && e.code === "cancelled",
			);
		});

		test("refreshApiCatalog prints nothing; the bundler's lines are notices", async () => {
			const notices: string[] = [];
			const printed: string[] = [];
			const original = console.log;
			console.log = (...args: unknown[]) => {
				printed.push(args.map(String).join(" "));
			};
			try {
				await refreshApiCatalog(
					{ namespace: "cluster-api", spec: FIXTURE },
					{
						dataDir,
						onProgress: (e) => {
							if (e.type === "notice") notices.push(e.message);
						},
					},
				);
			} finally {
				console.log = original;
			}
			assert.deepStrictEqual(printed, []);
			assert.ok(
				notices.some((n) => n.includes("camunda-schema-bundler")),
				notices.join("\n"),
			);
		});

		test("a raw request keeps a gateway profile's headers and exact base URL", async () => {
			await refreshApiCatalog(
				{ namespace: "cluster-api", spec: FIXTURE },
				{ dataDir },
			);
			const result = await callOperationByName(
				{
					target: {
						cluster: {
							baseUrl: `http://127.0.0.1:${port}/gw`,
							authStrategy: "NONE" as const,
							exactBaseUrl: true,
							headers: { "X-Api-Key": "gateway-key" },
						},
					},
					operation: "getWidget",
					input: { widgetKey: "6" },
				},
				{ dataDir },
			);
			assert.deepStrictEqual(result, {
				method: "GET",
				url: "/gw/widgets/6",
				body: "",
			});
			assert.strictEqual(requests.at(-1)?.apiKey, "gateway-key");
		});

		test("--from-cluster paths resolve against an exact-base-URL gateway", async () => {
			const gw = {
				baseUrl: `http://127.0.0.1:${port}/gw`,
				authStrategy: "NONE" as const,
				exactBaseUrl: true,
			};
			await refreshApiCatalog(
				{ namespace: "cluster-api", fromCluster: { target: { cluster: gw } } },
				{ dataDir },
			);
			const preview = callOperationRequest(
				{ operation: "searchProbesNew", input: {} },
				undefined,
				{ restAddress: `http://127.0.0.1:${port}/gw` },
				{ dataDir },
			);
			assert.strictEqual(
				preview.url,
				`http://127.0.0.1:${port}/gw/probes/search`,
			);
		});

		test("refreshApiCatalog --from-cluster sends a gateway profile's headers", async () => {
			await refreshApiCatalog(
				{
					namespace: "cluster-api",
					fromCluster: {
						target: {
							cluster: {
								baseUrl: `http://127.0.0.1:${port}/v2`,
								authStrategy: "NONE" as const,
								headers: { "X-Api-Key": "gateway-key" },
							},
						},
					},
				},
				{ dataDir },
			);
			const spec = requests.find(
				(r) => r.url === "/v3/api-docs/Orchestration%20Cluster%20API",
			);
			assert.strictEqual(spec?.apiKey, "gateway-key");
		});

		test("--from-cluster finds the spec under the REST address's path", async () => {
			specPrefix = "/core";
			advertisedGroupUrl = "/core/v3/api-docs/Orchestration Cluster API";
			try {
				const result = await refreshApiCatalog(
					{
						namespace: "cluster-api",
						fromCluster: {
							target: {
								cluster: {
									baseUrl: `http://127.0.0.1:${port}/core/v2`,
									authStrategy: "NONE" as const,
								},
							},
						},
					},
					{ dataDir },
				);
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}/core/v3/api-docs/Orchestration%20Cluster%20API`,
				});
			} finally {
				specPrefix = "";
				advertisedGroupUrl = undefined;
			}
		});

		test("--from-cluster falls back to the default group path under the REST address's path", async () => {
			specPrefix = "/core";
			swaggerConfigMissing = true;
			try {
				const result = await refreshApiCatalog(
					{
						namespace: "cluster-api",
						fromCluster: {
							target: {
								cluster: {
									baseUrl: `http://127.0.0.1:${port}/core/v2`,
									authStrategy: "NONE" as const,
								},
							},
						},
					},
					{ dataDir },
				);
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}/core${DEFAULT_GROUP_PATH}`,
				});
			} finally {
				specPrefix = "";
				swaggerConfigMissing = false;
			}
		});

		const coreTarget = () => ({
			cluster: {
				baseUrl: `http://127.0.0.1:${port}/core/v2`,
				authStrategy: "NONE" as const,
			},
		});

		test("--from-cluster uses the path's default document when only the root advertises one", async () => {
			// /core has no swagger-config but serves the default group
			// document; the root advertises a document that does not exist.
			advertisedGroupUrl = "/missing/doc";
			intercept = (req, res) => {
				if (req.url === "/core/v3/api-docs/swagger-config") {
					res.statusCode = 404;
					res.end();
					return true;
				}
				if (req.url?.startsWith("/core/v3/api-docs/")) {
					req.url = req.url.slice("/core".length);
				}
				return false;
			};
			try {
				const result = await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: coreTarget() } },
					{ dataDir },
				);
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}/core${DEFAULT_GROUP_PATH}`,
				});
			} finally {
				intercept = undefined;
				advertisedGroupUrl = undefined;
			}
		});

		test("--from-cluster falls back to the root when the path's advertised document is missing", async () => {
			intercept = (req, res) => {
				if (req.url === "/core/v3/api-docs/swagger-config") {
					res.setHeader("content-type", "application/json");
					res.end(
						JSON.stringify({
							urls: [
								{ url: "/core/missing", name: "Orchestration Cluster API" },
							],
						}),
					);
					return true;
				}
				if (req.url === "/core/missing") {
					res.statusCode = 404;
					res.end();
					return true;
				}
				return false;
			};
			try {
				const result = await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: coreTarget() } },
					{ dataDir },
				);
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
				});
			} finally {
				intercept = undefined;
			}
		});

		for (const status of [401, 403, 500]) {
			test(`--from-cluster falls back to the root when the path's document answers ${status}`, async () => {
				intercept = (req, res) => {
					if (req.url === "/core/v3/api-docs/swagger-config") {
						res.statusCode = 404;
						res.end();
						return true;
					}
					if (req.url?.startsWith("/core/v3/api-docs/")) {
						res.statusCode = status;
						res.end();
						return true;
					}
					return false;
				};
				try {
					const result = await refreshApiCatalog(
						{ namespace: "cluster-api", fromCluster: { target: coreTarget() } },
						{ dataDir },
					);
					assert.deepStrictEqual(result.manifest.source, {
						kind: "cluster",
						url: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
					});
				} finally {
					intercept = undefined;
				}
			});
		}

		test("--from-cluster reports the path's 401 when the root fails too", async () => {
			intercept = (req, res) => {
				if (req.url?.endsWith("/swagger-config")) {
					res.statusCode = 404;
					res.end();
					return true;
				}
				if (req.url?.startsWith("/core/v3/api-docs/")) {
					res.statusCode = 401;
					res.end();
					return true;
				}
				if (req.url?.startsWith("/v3/api-docs/")) {
					res.statusCode = 404;
					res.end();
					return true;
				}
				return false;
			};
			try {
				await assert.rejects(
					refreshApiCatalog(
						{ namespace: "cluster-api", fromCluster: { target: coreTarget() } },
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError && error.code === "unauthorized",
				);
			} finally {
				intercept = undefined;
			}
		});

		test("--from-cluster does not look up the root once the path's spec is valid", async () => {
			const seen: string[] = [];
			intercept = (req, res) => {
				seen.push(req.url ?? "");
				if (req.url === "/core/v3/api-docs/swagger-config") {
					res.statusCode = 404;
					res.end();
					return true;
				}
				if (req.url?.startsWith("/core/v3/api-docs/")) {
					req.url = req.url.slice("/core".length);
				}
				return false;
			};
			try {
				const result = await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: coreTarget() } },
					{ dataDir },
				);
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}/core${DEFAULT_GROUP_PATH}`,
				});
				assert.ok(
					!seen.includes("/v3/api-docs/swagger-config"),
					`root swagger-config was requested: ${seen.join(", ")}`,
				);
			} finally {
				intercept = undefined;
			}
		});

		test("clusterSpecBases tries the REST address's parent, then the origin", () => {
			assert.deepStrictEqual(clusterSpecBases("https://h/core/v2"), [
				"https://h/core",
				"https://h",
			]);
			assert.deepStrictEqual(clusterSpecBases("https://h/core/v2/"), [
				"https://h/core",
				"https://h",
			]);
			assert.deepStrictEqual(clusterSpecBases("https://h/v2"), ["https://h"]);
			assert.deepStrictEqual(clusterSpecBases("https://h:8080"), [
				"https://h:8080",
			]);
		});

		test("--from-cluster follows a custom same-origin group URL from swagger-config", async () => {
			groupDocPath = "/custom/docs/oca";
			try {
				const result = await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: target() } },
					{ dataDir },
				);
				assert.deepStrictEqual(result.addedOperations, ["searchProbesNew"]);
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}/custom/docs/oca`,
				});
				// The default group path is never needed.
				assert.ok(!requests.some((r) => r.url === DEFAULT_GROUP_PATH));
			} finally {
				groupDocPath = DEFAULT_GROUP_PATH;
			}
		});

		test("--from-cluster never sends a request to a cross-origin advertised URL", async () => {
			const foreign: { url?: string; auth?: string; apiKey?: unknown }[] = [];
			const other = createServer((req, res) => {
				foreign.push({
					url: req.url,
					auth: req.headers.authorization,
					apiKey: req.headers["x-api-key"],
				});
				res.setHeader("content-type", "application/json");
				res.end("{}");
			});
			const otherPort = await listenOnLoopback(other);
			// Same host, other port: a different origin.
			advertisedGroupUrl = `http://127.0.0.1:${otherPort}/v3/api-docs/Orchestration%20Cluster%20API`;
			try {
				const result = await refreshApiCatalog(
					{
						namespace: "cluster-api",
						fromCluster: {
							target: {
								cluster: {
									baseUrl: `http://127.0.0.1:${port}/v2`,
									authStrategy: "NONE" as const,
									headers: { "X-Api-Key": "gateway-key" },
								},
							},
						},
					},
					{ dataDir },
				);
				// Falls back to the cluster's own default group path.
				assert.deepStrictEqual(result.manifest.source, {
					kind: "cluster",
					url: `http://127.0.0.1:${port}${DEFAULT_GROUP_PATH}`,
				});
				assert.deepStrictEqual(foreign, []);
			} finally {
				advertisedGroupUrl = undefined;
				other.close();
			}
		});

		test("--from-cluster without the API group fails and keeps the catalog", async () => {
			await refreshApiCatalog(
				{ namespace: "cluster-api", fromCluster: { target: target() } },
				{ dataDir },
			);
			const before = getApiCatalogStatus(
				{ namespace: "cluster-api" },
				{ dataDir },
			);
			clusterServesGroup = false;
			try {
				await assert.rejects(
					refreshApiCatalog(
						{ namespace: "cluster-api", fromCluster: { target: target() } },
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-spec" &&
						/Orchestration Cluster API/.test(error.message),
				);
			} finally {
				clusterServesGroup = true;
			}
			assert.deepStrictEqual(
				getApiCatalogStatus({ namespace: "cluster-api" }, { dataDir }).manifest,
				before.manifest,
			);
		});

		// An HTTP 200 document that is not the API group is rejected, and the
		// cached catalog is kept.
		for (const [name, doc] of [
			[
				"a wrong title",
				{
					openapi: "3.0.3",
					info: { title: "OpenAPI definition", version: "v0" },
					paths: {},
				},
			],
			[
				"a path outside /v2",
				{
					openapi: "3.0.3",
					info: { title: "Orchestration Cluster API", version: "0.1" },
					paths: {
						"/actuator/health": {
							get: {
								operationId: "health",
								responses: { "200": { description: "ok" } },
							},
						},
					},
				},
			],
		] as const) {
			test(`--from-cluster rejects a document with ${name} and keeps the catalog`, async () => {
				await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: target() } },
					{ dataDir },
				);
				const before = getApiCatalogStatus(
					{ namespace: "cluster-api" },
					{ dataDir },
				);
				clusterDocOverride = doc;
				try {
					await assert.rejects(
						refreshApiCatalog(
							{ namespace: "cluster-api", fromCluster: { target: target() } },
							{ dataDir },
						),
						(error: unknown) =>
							error instanceof C8ctlError && error.code === "invalid-spec",
					);
				} finally {
					clusterDocOverride = undefined;
				}
				assert.deepStrictEqual(
					getApiCatalogStatus({ namespace: "cluster-api" }, { dataDir })
						.manifest,
					before.manifest,
				);
			});
		}

		test("--from-cluster accepts cluster-scoped /cluster/v2 paths beside /v2 ones", async () => {
			const op = (operationId: string) => ({
				get: {
					operationId,
					responses: { "200": { description: "ok" } },
				},
			});
			clusterDocOverride = {
				openapi: "3.0.3",
				info: { title: "Orchestration Cluster API", version: "0.1" },
				paths: {
					"/v2/probes/latest": op("getLatestProbe"),
					"/cluster/v2/probes/status": op("getClusterProbeStatus"),
				},
			};
			try {
				const result = await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: target() } },
					{ dataDir },
				);
				assert.ok(result.addedOperations?.includes("getLatestProbe"));
				assert.ok(result.addedOperations?.includes("getClusterProbeStatus"));
			} finally {
				clusterDocOverride = undefined;
			}
			const url = (operation: string, restAddress: string) =>
				callOperationRequest(
					{ operation, input: {} },
					undefined,
					{ restAddress },
					{ dataDir },
				).url;
			const base = `http://127.0.0.1:${port}`;
			// /v2 paths stay relative to the REST base; /cluster/v2 paths sit
			// beside it, not under it.
			assert.strictEqual(
				url("getLatestProbe", `${base}/v2`),
				`${base}/v2/probes/latest`,
			);
			assert.strictEqual(
				url("getClusterProbeStatus", `${base}/v2`),
				`${base}/cluster/v2/probes/status`,
			);
			assert.strictEqual(
				url("getClusterProbeStatus", `${base}/gw/v2/`),
				`${base}/gw/cluster/v2/probes/status`,
			);
			// Exact-address mode joins the base verbatim, as the SDK does.
			assert.strictEqual(
				callOperationRequest(
					{ operation: "getClusterProbeStatus", input: {} },
					undefined,
					{ restAddress: `${base}/v2`, restAddressExact: true },
					{ dataDir },
				).url,
				`${base}/v2/cluster/v2/probes/status`,
			);
			const sent = await callOperationByName(
				{ target: target(), operation: "getClusterProbeStatus", input: {} },
				{ dataDir },
			);
			assert.deepStrictEqual(sent, {
				method: "GET",
				url: "/cluster/v2/probes/status",
				body: "",
			});
			const sentExact = await callOperationByName(
				{
					target: {
						cluster: { ...target().cluster, exactBaseUrl: true },
					},
					operation: "getClusterProbeStatus",
					input: {},
				},
				{ dataDir },
			);
			assert.deepStrictEqual(sentExact, {
				method: "GET",
				url: "/v2/cluster/v2/probes/status",
				body: "",
			});
		});

		test("--from-cluster accepts ambiguous inline schemas; --spec rejects them", async () => {
			const twin = {
				type: "object",
				properties: { probeKey: { type: "string" } },
			};
			const doc = {
				openapi: "3.0.3",
				info: { title: "Orchestration Cluster API", version: "0.1" },
				paths: {
					"/v2/probes/{probeKey}": {
						get: {
							operationId: "getProbeAmbiguous",
							parameters: [
								{
									name: "probeKey",
									in: "path",
									required: true,
									schema: { type: "string" },
								},
							],
							responses: {
								"200": {
									description: "ok",
									content: {
										"application/json": { schema: { ...twin } },
									},
								},
							},
						},
					},
				},
				components: { schemas: { ProbeA: twin, ProbeB: twin } },
			};
			const file = join(dataDir, "ambiguous.json");
			writeFileSync(file, JSON.stringify(doc));
			await assert.rejects(
				refreshApiCatalog(
					{ namespace: "cluster-api", spec: file },
					{ dataDir },
				),
				(error: unknown) =>
					error instanceof C8ctlError &&
					error.code === "invalid-spec" &&
					/ambiguous/i.test(error.message),
			);
			clusterDocOverride = doc;
			try {
				const result = await refreshApiCatalog(
					{ namespace: "cluster-api", fromCluster: { target: target() } },
					{ dataDir },
				);
				assert.ok(result.addedOperations?.includes("getProbeAmbiguous"));
			} finally {
				clusterDocOverride = undefined;
			}
		});

		test("refresh rejects several sources and unknown namespaces", async () => {
			await assert.rejects(
				refreshApiCatalog(
					{ namespace: "cluster-api", ref: "main", spec: FIXTURE },
					{ dataDir },
				),
				(e: unknown) => e instanceof C8ctlError && e.code === "invalid-input",
			);
			await assert.rejects(
				refreshApiCatalog({ namespace: "nope", spec: FIXTURE }, { dataDir }),
				(e: unknown) =>
					e instanceof C8ctlError &&
					e.code === "invalid-input" &&
					e.field === "namespace",
			);
		});

		test("an unreadable catalog file keeps the services' error contract", async () => {
			await refreshApiCatalog(
				{ namespace: "cluster-api", spec: FIXTURE },
				{ dataDir },
			);
			// Replace the cache file with a directory: reading it fails
			// (EISDIR) on every platform.
			const file = join(dataDir, "catalogs", "cluster-api", "catalog.json");
			rmSync(file);
			mkdirSync(file);

			// The status reports the unreadable cache; it does not throw.
			const status = getApiCatalogStatus(
				{ namespace: "cluster-api" },
				{ dataDir },
			);
			assert.strictEqual(status.state, "corrupt");
			assert.strictEqual(typeof status.reason, "string");
			assert.ok(status.reason && status.reason.length > 0);
			assert.strictEqual(status.manifest, undefined);

			// The SDK catalogue is used: a refreshed-only operation is an
			// unknown operation, with the same code and field as without a
			// refresh.
			await assert.rejects(
				callOperationByName(
					{
						target: target(),
						operation: "getWidget",
						input: { widgetKey: "1" },
					},
					{ dataDir },
				),
				(e: unknown) =>
					e instanceof C8ctlError &&
					e.code === "invalid-input" &&
					e.field === "operation" &&
					/getWidget/.test(e.message),
			);

			// An unreadable spec file is invalid input for `spec`.
			const missing = join(dir, "no-such-spec.yaml");
			await assert.rejects(
				refreshApiCatalog(
					{ namespace: "cluster-api", spec: missing },
					{ dataDir },
				),
				(e: unknown) =>
					e instanceof C8ctlError &&
					e.code === "invalid-input" &&
					e.field === "spec" &&
					e.message.startsWith(`Cannot read the spec file ${missing}: `),
			);
			// A directory passes the size check but fails the read: the same
			// contract.
			const directory = join(dir, "spec-directory.yaml");
			mkdirSync(directory, { recursive: true });
			await assert.rejects(
				refreshApiCatalog(
					{ namespace: "cluster-api", spec: directory },
					{ dataDir },
				),
				(e: unknown) =>
					e instanceof C8ctlError &&
					e.code === "invalid-input" &&
					e.field === "spec" &&
					e.message.startsWith(`Cannot read the spec file ${directory}: `),
			);
			// ...and a failed refresh leaves the unreadable cache as it was.
			assert.strictEqual(
				getApiCatalogStatus({ namespace: "cluster-api" }, { dataDir }).state,
				"corrupt",
			);
		});
	});
});
