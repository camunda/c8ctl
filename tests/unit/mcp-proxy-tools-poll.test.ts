/**
 * mcp-proxy: tool-list polling (notifications/tools/list_changed) and
 * forwarding of the remote server's `instructions` (#771).
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import {
	DEFAULT_MCP_POLL_INTERVAL_SECONDS,
	parsePollInterval,
	toolsSignature,
} from "../../src/utils/command-local/mcp-proxy-helpers.ts";
import { isRecord } from "../utils/guards.ts";
import { pollUntil } from "../utils/polling.ts";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.ts");

describe("parsePollInterval", () => {
	test("defaults when not given", () => {
		assert.strictEqual(
			parsePollInterval(undefined),
			DEFAULT_MCP_POLL_INTERVAL_SECONDS * 1000,
		);
	});
	test("0 disables polling", () => {
		assert.strictEqual(parsePollInterval("0"), 0);
	});
	test("parses seconds, including fractions", () => {
		assert.strictEqual(parsePollInterval("30"), 30_000);
		assert.strictEqual(parsePollInterval("0.5"), 500);
	});
	test("rejects invalid values", () => {
		assert.throws(() => parsePollInterval("-1"), /--poll-interval/);
		assert.throws(() => parsePollInterval("abc"), /--poll-interval/);
	});
});

describe("toolsSignature", () => {
	test("ignores tool order and key order", () => {
		const a = [
			{ name: "a", inputSchema: { type: "object", properties: {} } },
			{ name: "b", inputSchema: { type: "object" } },
		];
		const b = [
			{ inputSchema: { type: "object" }, name: "b" },
			{ name: "a", inputSchema: { properties: {}, type: "object" } },
		];
		assert.strictEqual(toolsSignature(a), toolsSignature(b));
	});
	test("changes when a tool is added or its schema changes", () => {
		const base = [{ name: "a", inputSchema: { type: "object" } }];
		assert.notStrictEqual(
			toolsSignature(base),
			toolsSignature([...base, { name: "b", inputSchema: { type: "object" } }]),
		);
		assert.notStrictEqual(
			toolsSignature(base),
			toolsSignature([
				{ name: "a", inputSchema: { type: "object", required: ["x"] } },
			]),
		);
	});
});

function tool(name: string) {
	return { name, inputSchema: { type: "object", properties: {} } };
}

async function startRemote(tools: unknown[]): Promise<{
	url: string;
	close: () => Promise<void>;
}> {
	const server: Server = createServer((req, res) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c.toString();
		});
		req.on("end", () => {
			if (req.method !== "POST") {
				res.statusCode = 405;
				res.end();
				return;
			}
			const msg: unknown = JSON.parse(body || "{}");
			if (!isRecord(msg) || msg.id === undefined) {
				res.statusCode = 202;
				res.end();
				return;
			}
			let result: unknown = {};
			if (msg.method === "initialize") {
				result = {
					protocolVersion: "2025-03-26",
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "Remote Processes", version: "8.10.9" },
					instructions: "Remote guidance: eventual consistency.",
				};
			} else if (msg.method === "tools/list") {
				result = { tools };
			}
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const addr = server.address();
	if (!isRecord(addr) || typeof addr.port !== "number")
		throw new Error("no port");
	return {
		url: `http://127.0.0.1:${addr.port}`,
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}

describe("CLI behavioural: mcp-proxy tool-list polling", () => {
	test("forwards instructions, advertises listChanged and notifies on change", async () => {
		const tools: unknown[] = [tool("first")];
		const remote = await startRemote(tools);
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-mcp-poll-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "json" }),
		);
		const child = spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				CLI,
				"mcp-proxy",
				"/mcp/processes",
				"--poll-interval",
				"0.1",
			],
			{
				env: {
					...process.env,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_BASE_URL: undefined,
					CAMUNDA_REST_ADDRESS: remote.url,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c: Buffer) => {
			stdout += c.toString();
		});
		child.stderr.on("data", (c: Buffer) => {
			stderr += c.toString();
		});
		const exited = new Promise<void>((r) => child.once("close", () => r()));
		const messages = (): Record<string, unknown>[] =>
			stdout
				.split("\n")
				.filter((l) => l.trim())
				.map((l): unknown => JSON.parse(l))
				.filter(isRecord);
		const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);

		try {
			assert.ok(
				await pollUntil(
					async () => stderr.includes("MCP proxy started successfully"),
					20_000,
					50,
				),
				`proxy did not start: ${stderr}`,
			);
			send({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-03-26",
					capabilities: {},
					clientInfo: { name: "test", version: "0" },
				},
			});
			assert.ok(
				await pollUntil(
					async () => messages().some((m) => m.id === 1),
					10_000,
					20,
				),
			);
			const init = messages().find((m) => m.id === 1);
			const result = isRecord(init?.result) ? init.result : {};
			assert.strictEqual(
				result.instructions,
				"Remote guidance: eventual consistency.",
			);
			assert.deepStrictEqual(
				isRecord(result.capabilities) ? result.capabilities.tools : undefined,
				{ listChanged: true },
			);
			send({ jsonrpc: "2.0", method: "notifications/initialized" });
			send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
			assert.ok(
				await pollUntil(
					async () => messages().some((m) => m.id === 2),
					10_000,
					20,
				),
			);
			// A deploy adds a tool on the remote.
			tools.push(tool("second"));
			assert.ok(
				await pollUntil(
					async () =>
						messages().some(
							(m) => m.method === "notifications/tools/list_changed",
						),
					10_000,
					20,
				),
				`expected a tools/list_changed notification, stdout: ${stdout}`,
			);
		} finally {
			child.kill("SIGTERM");
			child.stdin.end();
			await exited;
			await remote.close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
