/**
 * `c8ctl cluster-api`: one generated command per Orchestration Cluster
 * operation, named by the SDK's spec metadata.
 *
 * - Coverage: every SDK operation has a cluster-api command (bumping the SDK
 *   adds commands with no hand-written code), and every command reaches a
 *   real client method.
 * - Names: the command path is the metadata's `cli` block, verbatim.
 * - Behaviour (through the CLI): path parameters are positionals, query
 *   parameters are flags, `--body` is the body, output is JSON, and the
 *   `--dry-run` preview is the request that is then sent.
 */

import assert from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { CamundaClient } from "@camunda8/orchestration-cluster-api";
import { operations } from "@camunda8/orchestration-cluster-api/operations";
import { specMetadata } from "@camunda8/orchestration-cluster-api/spec-metadata";
import { redactRequestUrl } from "../../src/core/index.ts";
import {
	clusterApiCommands,
	clusterApiExclusions,
	findClusterApiCommand,
} from "../../src/utils/command-local/cluster-api-catalog.ts";
import { c8, c8WithEnv, parseJson } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

describe("cluster-api coverage", () => {
	test("every SDK operation has a cluster-api command", () => {
		const generated = new Set(clusterApiCommands().map((c) => c.operationId));
		const missing = specMetadata.operations
			.map((op) => op.operationId)
			.filter((id) => !generated.has(id));
		assert.deepStrictEqual(missing, []);
	});

	test("every operation in the SDK's operation map has a cluster-api command", () => {
		const methods = new Set(clusterApiCommands().map((c) => c.clientMethod));
		const missing = Object.keys(operations).filter((op) => !methods.has(op));
		assert.deepStrictEqual(missing, []);
	});

	test("no operation is excluded from the CLI unless the SDK metadata says so", () => {
		// An exclusion comes only from `cli: null` in the metadata; c8ctl keeps
		// no exclusion list of its own.
		const excludedBySpec = specMetadata.operations
			.filter((op) => op.cli === null)
			.map((op) => op.operationId);
		assert.deepStrictEqual(
			clusterApiExclusions().map((e) => e.operationId),
			excludedBySpec,
		);
	});

	test("every multipart operation names the body field --file fills", () => {
		const multipart = clusterApiCommands().filter((c) => c.multipart);
		assert.ok(multipart.length > 0);
		for (const c of multipart) {
			assert.ok(
				c.fileFields.length > 0,
				`${c.operationId} has no --file body field`,
			);
		}
		for (const c of clusterApiCommands().filter((c) => !c.multipart)) {
			assert.deepStrictEqual(c.fileFields, [], c.operationId);
		}
	});

	test("every command calls an existing CamundaClient method", () => {
		const missing = clusterApiCommands()
			.map((c) => c.clientMethod)
			.filter(
				(m) =>
					typeof Reflect.get(CamundaClient.prototype, m) !== "function" ||
					!Object.hasOwn(operations, m),
			);
		assert.deepStrictEqual(missing, []);
	});

	test("command names come verbatim from the metadata's cli block", () => {
		for (const op of specMetadata.operations) {
			if (!op.cli) continue;
			const command = clusterApiCommands().find(
				(c) => c.operationId === op.operationId,
			);
			assert.ok(command, op.operationId);
			assert.deepStrictEqual(command.command, op.cli.command);
			assert.deepStrictEqual(command.aliases, op.cli.aliases);
			assert.deepStrictEqual(command.positionals, op.cli.positional);
		}
	});

	test("every command path resolves to its own operation", () => {
		for (const command of clusterApiCommands()) {
			for (const path of [command.command, ...command.aliases]) {
				const args = command.positionals.map(() => "1");
				const match = findClusterApiCommand([...path, ...args]);
				assert.strictEqual(
					match?.command.operationId,
					command.operationId,
					path.join(" "),
				);
				assert.deepStrictEqual(match?.args, args);
			}
		}
	});
});

interface CapturedRequest {
	method: string;
	url: string;
	body: string;
}

const requests: CapturedRequest[] = [];
const XML_RESPONSE = '<?xml version="1.0"?><definitions id="d"/>';
// Bytes that are not valid UTF-8, so any text decoding would change them.
const BINARY_RESPONSE = Buffer.from([
	0x00, 0xff, 0xfe, 0x80, 0x0a, 0xc3, 0x28, 0x7f,
]);
const ACTIVATED_JOB = {
	jobKey: "2251799813685250",
	type: "t",
	retries: 3,
	processInstanceKey: "2251799813685249",
	variables: { a: 1 },
	customHeaders: {},
};
let server: Server;
let baseUrl = "";

before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			requests.push({ method: req.method ?? "", url: req.url ?? "", body });
			if (req.url?.includes("/clock/reset")) {
				res.statusCode = 204;
				res.end();
				return;
			}
			if (req.url?.endsWith("/jobs/activation")) {
				res.statusCode = 200;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ jobs: [ACTIVATED_JOB] }));
				return;
			}
			if (req.url?.includes("/xml")) {
				res.statusCode = 200;
				res.setHeader("content-type", "text/xml");
				res.end(XML_RESPONSE);
				return;
			}
			if (req.url?.includes("/documents/")) {
				res.statusCode = 200;
				res.setHeader("content-type", "application/octet-stream");
				res.end(BINARY_RESPONSE);
				return;
			}
			res.statusCode = 200;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ captured: true }));
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function env(): Record<string, string> {
	return {
		CAMUNDA_BASE_URL: baseUrl,
		CAMUNDA_AUTH_STRATEGY: "NONE",
		CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
		// Skip the SDK's response validation: the capture server answers every
		// operation with the same stub body.
		CAMUNDA_SDK_VALIDATION: "none",
	};
}

async function previewAndSend(
	argv: readonly string[],
	extraEnv: Record<string, string> = {},
) {
	requests.length = 0;
	const fullEnv = { ...env(), ...extraEnv };
	const dry = await c8WithEnv(fullEnv, "cluster-api", ...argv, "--dry-run");
	assert.strictEqual(dry.status, 0, `dry-run stderr: ${dry.stderr}`);
	assert.strictEqual(requests.length, 0, "--dry-run must send nothing");
	const preview = parseJson(dry);

	const real = await c8WithEnv(fullEnv, "cluster-api", ...argv, "--json");
	assert.strictEqual(real.status, 0, `stderr: ${real.stderr}`);
	assert.strictEqual(requests.length, 1, "exactly one request is sent");
	const [sent] = requests;
	assert.deepStrictEqual(
		{ method: preview.method, url: preview.url },
		{
			method: sent.method,
			url: redactRequestUrl(`${new URL(baseUrl).origin}${sent.url}`),
		},
	);
	assert.deepStrictEqual(
		preview.body,
		sent.body === "" ? undefined : JSON.parse(sent.body),
	);
	return { preview, real, sent };
}

describe("cluster-api commands through the CLI", () => {
	test("path parameters are positionals; output is the JSON response", async () => {
		const { preview, real } = await previewAndSend([
			"process-instance",
			"get",
			"2251799813685249",
		]);
		assert.strictEqual(preview.command, "cluster-api process-instance get");
		assert.strictEqual(preview.method, "GET");
		assert.match(
			String(preview.url),
			/\/v2\/process-instances\/2251799813685249$/,
		);
		assert.deepStrictEqual(JSON.parse(real.stdout), { captured: true });
	});

	test("the reversed word order runs the same command", async () => {
		const { preview } = await previewAndSend([
			"get",
			"process-instance",
			"2251799813685249",
		]);
		assert.strictEqual(preview.command, "cluster-api process-instance get");
	});

	test("query parameters are flags and --body is the request body", async () => {
		const { preview, sent } = await previewAndSend([
			"variables",
			"search",
			"--truncateValues",
			"false",
			"--body",
			'{"filter":{"name":"x"}}',
		]);
		assert.match(
			String(preview.url),
			/\/v2\/variables\/search\?truncateValues=\*\*\*$/,
		);
		// The preview masks every query value; the request carries it.
		assert.match(sent.url, /\?truncateValues=false$/);
		assert.deepStrictEqual(preview.body, { filter: { name: "x" } });
	});

	test("a query parameter that shadows a c8ctl flag is prefixed with query-", async () => {
		const { preview, sent } = await previewAndSend([
			"history-backups",
			"list",
			"--query-verbose",
			"true",
		]);
		assert.match(String(preview.url), /\?verbose=\*\*\*$/);
		assert.match(sent.url, /\?verbose=true$/);
	});

	for (const json of [false, true]) {
		test(`a text response is written raw, unquoted${json ? " (with --json)" : ""}`, async () => {
			const result = await c8WithEnv(
				env(),
				"cluster-api",
				"process-definition-xml",
				"get",
				"2251799813685249",
				...(json ? ["--json"] : []),
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.strictEqual(result.stdout.trim(), XML_RESPONSE);
		});

		test(`a binary response is written byte for byte${json ? " (with --json)" : ""}`, async () => {
			// Async, so the in-process mock server can answer while the CLI runs.
			const stdout = await new Promise<Buffer>((resolve, reject) => {
				execFile(
					process.execPath,
					[
						"--experimental-strip-types",
						"--no-warnings",
						join(import.meta.dirname, "..", "..", "src", "index.ts"),
						"cluster-api",
						"document",
						"get",
						"doc-1",
						...(json ? ["--json"] : []),
					],
					{
						env: { ...process.env, ...env(), NODE_OPTIONS: "" },
						encoding: "buffer",
					},
					(error, out) => (error ? reject(error) : resolve(out)),
				);
			});
			assert.deepStrictEqual(stdout, BINARY_RESPONSE);
		});
	}

	test("an operation with no response body reports success", async () => {
		const { real } = await previewAndSend(["clock", "reset"]);
		assert.match(real.stderr + real.stdout, /succeeded|success/i);
	});
});

describe("cluster-api default tenant", () => {
	const tenantEnv = { CAMUNDA_DEFAULT_TENANT_ID: "tenant-a" };

	test("the preview and the request both carry the default tenantId", async () => {
		const { preview } = await previewAndSend(
			["signal", "broadcast", "--body", '{"signalName":"alert"}'],
			tenantEnv,
		);
		assert.deepStrictEqual(preview.body, {
			signalName: "alert",
			tenantId: "tenant-a",
		});
	});

	test("an explicit tenantId is kept", async () => {
		const { preview } = await previewAndSend(
			[
				"signal",
				"broadcast",
				"--body",
				'{"signalName":"alert","tenantId":"tenant-b"}',
			],
			tenantEnv,
		);
		assert.deepStrictEqual(preview.body, {
			signalName: "alert",
			tenantId: "tenant-b",
		});
	});

	test("job activation gets the default tenantIds", async () => {
		const { preview } = await previewAndSend(
			[
				"jobs",
				"activate",
				"--body",
				'{"type":"t","timeout":1000,"maxJobsToActivate":1}',
			],
			tenantEnv,
		);
		assert.deepStrictEqual(preview.body, {
			type: "t",
			timeout: 1000,
			maxJobsToActivate: 1,
			tenantIds: ["tenant-a"],
		});
	});
});

describe("cluster-api jobs activate output", () => {
	test("jobs are printed without the SDK's log and clock objects", async () => {
		const { real } = await previewAndSend([
			"jobs",
			"activate",
			"--body",
			'{"type":"t","timeout":1000,"maxJobsToActivate":1}',
		]);
		assert.deepStrictEqual(JSON.parse(real.stdout), {
			jobs: [ACTIVATED_JOB],
		});
	});
});

describe("cluster-api session tenant", () => {
	let dataDir = "";
	before(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-cluster-api-tenant-"));
	});
	after(() => rmSync(dataDir, { recursive: true, force: true }));

	test("the session tenant wins over the environment default", async () => {
		const tenantEnv = {
			CAMUNDA_DEFAULT_TENANT_ID: "tenant-a",
			C8CTL_DATA_DIR: dataDir,
		};
		const use = await c8WithEnv(
			{ ...env(), ...tenantEnv },
			"use",
			"tenant",
			"tenant-b",
		);
		assert.strictEqual(use.status, 0, `use stderr: ${use.stderr}`);
		const signal = await previewAndSend(
			["signal", "broadcast", "--body", '{"signalName":"alert"}'],
			tenantEnv,
		);
		assert.deepStrictEqual(signal.preview.body, {
			signalName: "alert",
			tenantId: "tenant-b",
		});
		const jobs = await previewAndSend(
			[
				"jobs",
				"activate",
				"--body",
				'{"type":"t","timeout":1000,"maxJobsToActivate":1}',
			],
			tenantEnv,
		);
		assert.deepStrictEqual(jobs.preview.body, {
			type: "t",
			timeout: 1000,
			maxJobsToActivate: 1,
			tenantIds: ["tenant-b"],
		});
	});
});

describe("cluster-api file uploads", () => {
	let dir = "";
	before(() => {
		dir = mkdtempSync(join(tmpdir(), "c8ctl-cluster-api-"));
		writeFileSync(join(dir, "a.txt"), "hello-upload-a");
		writeFileSync(join(dir, "b.txt"), "hello-upload-b");
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	for (const [words, files] of [
		[["document", "create"], ["a.txt"]],
		[
			["documents", "create"],
			["a.txt", "b.txt"],
		],
		[
			["deployment", "create"],
			["a.txt", "b.txt"],
		],
	] as const) {
		test(`${words.join(" ")} uploads the --file bytes`, async () => {
			const fileArgs = files.flatMap((f) => ["--file", join(dir, f)]);
			requests.length = 0;
			const dry = await c8WithEnv(
				env(),
				"cluster-api",
				...words,
				...fileArgs,
				"--dry-run",
			);
			assert.strictEqual(dry.status, 0, `dry-run stderr: ${dry.stderr}`);
			assert.strictEqual(requests.length, 0);
			const preview = JSON.stringify(parseJson(dry).body);
			for (const f of files) assert.ok(preview.includes(f), preview);

			const real = await c8WithEnv(
				env(),
				"cluster-api",
				...words,
				...fileArgs,
				"--json",
			);
			assert.strictEqual(real.status, 0, `stderr: ${real.stderr}`);
			assert.strictEqual(requests.length, 1);
			for (const f of files) {
				assert.ok(requests[0].body.includes(`hello-upload-${f[0]}`));
				assert.ok(requests[0].body.includes(`filename="${f}"`));
			}
		});
	}

	test("a multipart command without --file is rejected", async () => {
		const result = await c8("cluster-api", "document", "create");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /--file is required/);
	});

	test("a single-file command rejects several files", async () => {
		const result = await c8(
			"cluster-api",
			"document",
			"create",
			"--file",
			join(dir, "a.txt"),
			"--file",
			join(dir, "b.txt"),
		);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /exactly one --file/);
	});

	test("--file on a non-multipart command is rejected", async () => {
		const result = await c8(
			"cluster-api",
			"topology",
			"get",
			"--file",
			join(dir, "a.txt"),
		);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /does not take --file/);
	});

	test("an unreadable --file or --body @file is invalid input", async () => {
		const missing = join(dir, "missing.txt");
		const file = await c8(
			"cluster-api",
			"document",
			"create",
			"--file",
			missing,
		);
		assert.strictEqual(file.status, 1);
		assert.match(file.stderr, /Cannot read --file file/);
		const body = await c8(
			"cluster-api",
			"variables",
			"search",
			"--body",
			`@${missing}`,
		);
		assert.strictEqual(body.status, 1);
		assert.match(body.stderr, /Cannot read --body file/);
	});
});

describe("cluster-api input errors", () => {
	for (const flag of ["--dryRun", "--body", "--file"]) {
		test(`a valueless ${flag} is rejected before anything is sent`, async () => {
			requests.length = 0;
			const result = await c8WithEnv(
				env(),
				"cluster-api",
				"cluster-rebalance",
				"trigger",
				flag,
			);
			assert.strictEqual(result.status, 1, result.stdout);
			assert.match(result.stderr, /must not be empty/);
			assert.strictEqual(requests.length, 0);
		});
	}

	test("a missing positional names it and shows the usage", async () => {
		const result = await c8("cluster-api", "user-task", "get");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /Missing <userTaskKey>/);
	});

	test("a flag the operation does not take is rejected", async () => {
		const result = await c8(
			"cluster-api",
			"topology",
			"get",
			"--truncateValues",
			"true",
		);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /does not take --truncateValues/);
	});

	test("--body on an operation without a body is rejected", async () => {
		const result = await c8("cluster-api", "topology", "get", "--body", "{}");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /does not take a request body/);
	});

	test("--body must be a JSON object", async () => {
		const result = await c8(
			"cluster-api",
			"variables",
			"search",
			"--body",
			"[1]",
		);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /--body must be a JSON object/);
	});

	test("an unknown command points at the command list", async () => {
		const result = await c8("cluster-api", "nope", "nothing");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /Unknown cluster-api command/);
	});
});

describe("cluster-api help", () => {
	test("c8ctl help all lists cluster-api as one line", async () => {
		const result = await c8("help", "--json");
		assert.strictEqual(result.status, 0);
		const text = await c8WithEnv({ C8CTL_OUTPUT_MODE: "text" }, "help", "all");
		const lines = text.stdout
			.split("\n")
			.filter((l) => /^\s+cluster-api\s/.test(l));
		assert.strictEqual(lines.length, 1);
	});

	test("cluster-api --help lists every generated command", async () => {
		const result = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "text" },
			"cluster-api",
			"--help",
		);
		assert.strictEqual(result.status, 0);
		for (const command of clusterApiCommands()) {
			assert.ok(
				result.stdout.includes(`  ${command.command.join(" ")} `),
				command.command.join(" "),
			);
		}
	});

	test("<resource> <verb> --help shows the operation's details", async () => {
		const result = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "text" },
			"cluster-api",
			"process-instance",
			"get",
			"--help",
		);
		assert.strictEqual(result.status, 0);
		assert.match(
			result.stdout,
			/cluster-api process-instance get <processInstanceKey>/,
		);
		assert.match(
			result.stdout,
			/GET \/process-instances\/\{processInstanceKey\}/,
		);
	});

	test("<resource> --help lists each verb with method, path and version", async () => {
		const result = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "text" },
			"cluster-api",
			"process-instances",
			"--help",
		);
		assert.strictEqual(result.status, 0);
		assert.match(
			result.stdout,
			/process-instances search\s+Search process instances/,
		);
		assert.match(
			result.stdout,
			/POST \/process-instances\/search {2}\(Available from Camunda 8\.6\)/,
		);
		const help = await c8("cluster-api", "process-instances", "--help");
		const json = JSON.parse(help.stdout);
		assert.strictEqual(json.resource, "process-instances");
		const search = json.commands.find(
			(c: { operationId: string }) =>
				c.operationId === "searchProcessInstances",
		);
		assert.strictEqual(search.method, "POST");
		assert.strictEqual(search.path, "/process-instances/search");
		assert.strictEqual(search.addedInVersion, "8.6");
	});

	test("--dry-run is not emptied by response --fields", async () => {
		const result = await c8(
			"cluster-api",
			"process-instances",
			"search",
			"--body",
			'{"filter":{"state":"ACTIVE"}}',
			"--fields=items.processInstanceKey",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const preview = JSON.parse(result.stdout);
		assert.strictEqual(preview.method, "POST");
		assert.deepStrictEqual(preview.body.filter, { state: "ACTIVE" });
	});

	test("search --help lists body field flags and the response tree from the SDK schemas", async () => {
		const text = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "text" },
			"cluster-api",
			"process-instances",
			"search",
			"--help",
		);
		assert.strictEqual(text.status, 0, text.stderr);
		for (const flag of ["--filter", "--page", "--sort"]) {
			assert.match(text.stdout, new RegExp(`${flag} <json>`));
		}
		assert.match(text.stdout, /Response \(object/);
		assert.match(text.stdout, /items\*\s+array<object>/);
		assert.match(text.stdout, /processInstanceKey\*\s+string/);

		const json = await c8(
			"cluster-api",
			"process-instances",
			"search",
			"--help",
			"--json",
		);
		assert.strictEqual(json.status, 0, json.stderr);
		const help: {
			commands: Array<{
				bodyFields: Array<{ name: string }>;
				response: { type: string; fields: Array<{ name: string }> };
			}>;
		} = JSON.parse(json.stdout);
		const [search] = help.commands;
		const names = search.bodyFields.map((f: { name: string }) => f.name);
		for (const name of ["filter", "page", "sort"]) {
			assert.ok(names.includes(name), `bodyFields has ${name}`);
		}
		assert.strictEqual(search.response.type, "object");
		assert.ok(
			search.response.fields.some((f: { name: string }) => f.name === "items"),
		);
	});

	test("parameter docs come from the SDK spec metadata", async () => {
		const result = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "text" },
			"cluster-api",
			"process-instance",
			"get",
			"--help",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(
			result.stdout,
			/<processInstanceKey> \(required\)\s+string\s+The process instance key\./,
		);
		assert.match(result.stdout, /Example: /);
	});

	test("a body field flag is merged into the --dry-run body; --body wins", async () => {
		const result = await c8(
			"cluster-api",
			"process-instances",
			"search",
			'--filter={"state":"ACTIVE"}',
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(JSON.parse(result.stdout).body, {
			filter: { state: "ACTIVE" },
		});
		const both = await c8(
			"cluster-api",
			"process-instances",
			"search",
			'--filter={"state":"ACTIVE"}',
			'--page={"limit":5}',
			"--body",
			'{"filter":{"state":"COMPLETED"}}',
			"--dry-run",
		);
		assert.strictEqual(both.status, 0, both.stderr);
		assert.deepStrictEqual(JSON.parse(both.stdout).body, {
			filter: { state: "COMPLETED" },
			page: { limit: 5 },
		});
	});

	test("cluster-api catalog lists every command as JSON", async () => {
		const result = await c8("cluster-api", "catalog");
		assert.strictEqual(result.status, 0);
		const catalog = parseJson(result);
		assert.ok(Array.isArray(catalog.commands));
		assert.strictEqual(catalog.commands.length, clusterApiCommands().length);
	});
});

describe("cluster-api completion", () => {
	test("shell completion offers cluster-api and its resources", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0);
		assert.match(result.stdout, /cluster-api/);
		assert.match(result.stdout, /process-instance-call-hierarchy/);
	});

	test("bash completes the operation after a resource", async (t) => {
		if (process.platform === "win32") {
			t.skip("bash completion is not run on native Windows");
			return;
		}
		const script = await c8("completion", "bash");
		assert.strictEqual(script.status, 0);
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-cluster-api-bash-"));
		try {
			const file = join(dir, "c8ctl.bash");
			writeFileSync(file, script.stdout);
			const complete = (words: string[]) =>
				execFileSync(
					"bash",
					[
						"-c",
						`source "$1"; shift; COMP_WORDS=("$@"); COMP_CWORD=$(( $# - 1 )); _c8ctl_completions; echo "\${COMPREPLY[*]}"`,
						"bash",
						file,
						...words,
					],
					{ encoding: "utf8" },
				).trim();
			assert.strictEqual(
				complete(["c8ctl", "cluster-api", "process-instance", "g"]),
				"get",
			);
			for (const flags of [
				["--profile", "demo"],
				["--profile=demo"],
				["--verbose", "--profile", "demo"],
			]) {
				assert.strictEqual(
					complete(["c8ctl", ...flags, "cluster-api", "process-instance", "g"]),
					"get",
					flags.join(" "),
				);
			}
			const all = complete(["c8ctl", "cluster-api", "process-instance", ""]);
			assert.ok(all.split(" ").includes("cancel"), all);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("zsh and fish complete the operation after a resource", async () => {
		const zsh = await c8("completion", "zsh");
		assert.match(
			zsh.stdout,
			/'cluster-api:process-instance'\) compadd -- [^\n]*\bget\b/,
		);
		// Positions come from the verb index, so leading flags do not shift them.
		assert.match(
			zsh.stdout,
			/local i=\$\(\( verb_index \+ 1 \)\)[\s\S]*case "\$\{words\[verb_index\]\}:\$\{positionals\[1\]\}"/,
		);
		const fish = await c8("completion", "fish");
		assert.match(
			fish.stdout,
			/set -l p \(__c8ctl_positionals\); [^\n]*contains -- \$p\[1\] cluster-api; [^\n]*= process-instance' -a '[^']*\bget\b/,
		);
	});
});
