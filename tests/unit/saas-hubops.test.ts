/**
 * Generated saas Hub commands: completeness against the SDK, and the dry-run
 * guard (a dry run must show exactly the request the real run sends).
 */

import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { operations } from "@camunda8/hub-api/operations";
import { specMetadata } from "@camunda8/hub-api/spec-metadata";
import {
	dryRunPreview,
	HUB_COMMANDS,
	type HubCommand,
	hubResources,
	matchHubCommand,
	operationInput,
	runHubCommand,
} from "../../default-plugins/saas/hubops.ts";
import { hubPublicClient } from "../../default-plugins/saas/publicapi.ts";

/** One entry per operation (aliases point at the same object). */
const uniqueCommands = (): HubCommand[] => [...new Set(HUB_COMMANDS.values())];

describe("saas Hub commands: completeness", () => {
	test("every SDK operation has exactly one command", () => {
		const byOperation = new Map(
			uniqueCommands().map((cmd) => [cmd.operation, cmd]),
		);
		assert.deepStrictEqual(
			[...byOperation.keys()].sort(),
			Object.keys(operations).sort(),
		);
		assert.strictEqual(byOperation.size, uniqueCommands().length);
		assert.strictEqual(byOperation.size, specMetadata.operations.length);
	});

	test("commands use the spec's cli naming", () => {
		for (const op of specMetadata.operations) {
			const cmd = HUB_COMMANDS.get(op.cli?.command.join(" ") ?? "");
			assert.strictEqual(cmd?.operation, op.operationId, op.operationId);
			assert.deepStrictEqual(cmd.positional, op.cli?.positional);
		}
		assert.strictEqual(
			HUB_COMMANDS.get("file delete-permanently")?.operation,
			"permanentlyDeleteFile",
		);
		assert.strictEqual(
			HUB_COMMANDS.get("environments list")?.operation,
			"getEnvironments",
		);
	});

	test("positional arguments are path parameters", () => {
		for (const cmd of uniqueCommands()) {
			const pathParams: readonly string[] =
				operations[cmd.operation].pathParams;
			for (const p of cmd.positional)
				assert.ok(pathParams.includes(p), `${cmd.operation}: ${p}`);
		}
	});

	test("help lists every resource once", () => {
		const names = hubResources().map((r) => r.name);
		assert.deepStrictEqual(names, [...new Set(names)]);
		for (const cmd of uniqueCommands())
			assert.ok(names.includes(cmd.words[0]), cmd.words[0]);
		const project = hubResources().find((r) => r.name === "project");
		assert.match(project?.description ?? "", /delete-permanently/);
	});
});

describe("saas Hub commands: arguments", () => {
	test("matches the longest command and keeps the rest", () => {
		const m = matchHubCommand(["project", "get", "p1"]);
		assert.strictEqual(m?.cmd.operation, "getProject");
		assert.deepStrictEqual(m?.rest, ["p1"]);
		assert.strictEqual(matchHubCommand(["project"]), undefined);
		assert.strictEqual(matchHubCommand(["nope", "get"]), undefined);
	});

	test("positionals fill path parameters, --input the rest", () => {
		const cmd = HUB_COMMANDS.get("project update");
		assert.ok(cmd);
		assert.deepStrictEqual(operationInput(cmd, ["p1"], '{"name":"n"}'), {
			name: "n",
			projectKey: "p1",
		});
	});

	test("--input reads @file", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-saas-"));
		const file = join(dir, "input.json");
		writeFileSync(file, '{"filter":{"name":"x"}}');
		const cmd = HUB_COMMANDS.get("projects search");
		assert.ok(cmd);
		assert.deepStrictEqual(operationInput(cmd, [], `@${file}`), {
			filter: { name: "x" },
		});
	});

	test("rejects wrong argument counts, bad JSON and missing path params", () => {
		const get = HUB_COMMANDS.get("project get");
		const search = HUB_COMMANDS.get("projects search");
		assert.ok(get && search);
		assert.throws(
			() => operationInput(get, [], undefined),
			/Usage: .*<projectKey>/,
		);
		assert.throws(() => operationInput(search, ["x"], undefined), /Expected 0/);
		assert.throws(() => operationInput(search, [], "{"), /not valid JSON/);
		assert.throws(() => operationInput(search, [], "[]"), /JSON object/);
		const remove = HUB_COMMANDS.get("member remove");
		assert.ok(remove);
		assert.deepStrictEqual(remove.positional, ["workspaceKey", "email"]);
		assert.throws(
			() => operationInput(remove, ["w1"], undefined),
			/Expected 2/,
		);
	});
});

interface Captured {
	method: string;
	url: string;
	contentType: string | undefined;
	body: string;
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

/** Sample input for every path, query and (JSON) body field of an operation. */
function sampleInput(cmd: HubCommand) {
	const meta = operations[cmd.operation];
	const input: Record<string, unknown> = {};
	for (const p of meta.pathParams) input[p] = `p-${p}`;
	for (const q of meta.queryParams) input[q] = `q ${q}/?`;
	const bodyTypes: readonly string[] = meta.requestBodyContentTypes;
	if (bodyTypes.includes("application/json")) input.name = "sample";
	const positionals = cmd.positional.map((p) => String(input[p]));
	return { input, positionals };
}

describe("saas Hub commands: --dry-run matches the real request", () => {
	const captured: Captured[] = [];
	const server = createServer(async (req, res) => {
		captured.push({
			method: req.method ?? "",
			url: req.url ?? "",
			contentType: req.headers["content-type"],
			body: await readBody(req),
		});
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
	});
	let hubUrl = "";

	before(async () => {
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		hubUrl = `http://127.0.0.1:${address.port}`;
	});
	after(() => server.close());

	for (const cmd of uniqueCommands()) {
		test(`saas ${cmd.words.join(" ")}`, async () => {
			const { input, positionals } = sampleInput(cmd);
			const built = operationInput(
				cmd,
				positionals,
				JSON.stringify(
					Object.fromEntries(
						Object.entries(input).filter(([k]) => !cmd.positional.includes(k)),
					),
				),
			);
			const preview = dryRunPreview(cmd, built, hubUrl);
			assert.strictEqual(preview.dryRun, true);
			assert.strictEqual(preview.command, `saas ${cmd.words.join(" ")}`);

			captured.length = 0;
			// The SDK may reject the empty `{}` answer of some operations; only
			// the request it sent matters here.
			await runHubCommand(hubPublicClient(hubUrl, "t"), cmd, built).catch(
				() => undefined,
			);
			assert.strictEqual(captured.length, 1, "exactly one request");
			const [sent] = captured;
			assert.strictEqual(sent.method, preview.method);
			assert.strictEqual(`${hubUrl}${sent.url}`, preview.url);
			if (sent.contentType?.startsWith("application/json"))
				assert.deepStrictEqual(JSON.parse(sent.body), preview.body);
			else if (!sent.contentType?.startsWith("multipart/"))
				assert.strictEqual(preview.body, undefined);
		});
	}
});
