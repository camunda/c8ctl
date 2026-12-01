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
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { CamundaClient } from "@camunda8/orchestration-cluster-api";
import { operations } from "@camunda8/orchestration-cluster-api/operations";
import { specMetadata } from "@camunda8/orchestration-cluster-api/spec-metadata";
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

async function previewAndSend(argv: readonly string[]) {
	requests.length = 0;
	const dry = await c8WithEnv(env(), "cluster-api", ...argv, "--dry-run");
	assert.strictEqual(dry.status, 0, `dry-run stderr: ${dry.stderr}`);
	assert.strictEqual(requests.length, 0, "--dry-run must send nothing");
	const preview = parseJson(dry);

	const real = await c8WithEnv(env(), "cluster-api", ...argv, "--json");
	assert.strictEqual(real.status, 0, `stderr: ${real.stderr}`);
	assert.strictEqual(requests.length, 1, "exactly one request is sent");
	const [sent] = requests;
	assert.deepStrictEqual(
		{ method: preview.method, url: preview.url },
		{ method: sent.method, url: `${new URL(baseUrl).origin}${sent.url}` },
	);
	assert.deepStrictEqual(
		preview.body,
		sent.body === "" ? undefined : JSON.parse(sent.body),
	);
	return { preview, real };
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
		const { preview } = await previewAndSend([
			"variables",
			"search",
			"--truncateValues",
			"false",
			"--body",
			'{"filter":{"name":"x"}}',
		]);
		assert.match(
			String(preview.url),
			/\/v2\/variables\/search\?truncateValues=false$/,
		);
		assert.deepStrictEqual(preview.body, { filter: { name: "x" } });
	});

	test("a query parameter that shadows a c8ctl flag is prefixed with query-", async () => {
		const { preview } = await previewAndSend([
			"history-backups",
			"list",
			"--query-verbose",
			"true",
		]);
		assert.match(String(preview.url), /\?verbose=true$/);
	});

	test("an operation with no response body reports success", async () => {
		const { real } = await previewAndSend(["clock", "reset"]);
		assert.match(real.stderr + real.stdout, /succeeded|success/i);
	});
});

describe("cluster-api input errors", () => {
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
	test("c8ctl help lists cluster-api as one line", async () => {
		const result = await c8("help", "--json");
		assert.strictEqual(result.status, 0);
		const text = await c8WithEnv({ C8CTL_OUTPUT_MODE: "text" }, "help");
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
});
