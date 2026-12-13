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
		assert.strictEqual(parsePollInterval("0.0001"), 1);
		assert.strictEqual(parsePollInterval("0.000"), 0);
	});
	test("rejects invalid values", () => {
		assert.throws(() => parsePollInterval("-1"), /--poll-interval/);
		assert.throws(() => parsePollInterval("abc"), /--poll-interval/);
	});
	test("rejects intervals beyond Node's timer limit", () => {
		assert.strictEqual(parsePollInterval("2147483.647"), 2_147_483_647);
		assert.throws(() => parsePollInterval("2147484"), /at most/);
		assert.throws(() => parsePollInterval("9".repeat(400)), /at most/);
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

async function startRemote(
	tools: unknown[],
	opts: { pageSize?: number; failFirstToolsList?: boolean } = {},
): Promise<{
	url: string;
	close: () => Promise<void>;
	toolsListCalls: () => number;
	/** Fail a tools/list call when this returns true (the test's barrier). */
	setRejectToolsList: (fn: (cursor: string | undefined) => boolean) => void;
}> {
	let toolsListCalls = 0;
	let rejectToolsList: (cursor: string | undefined) => boolean = () => false;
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
				toolsListCalls++;
				const rawParams = isRecord(msg.params) ? msg.params : {};
				const rawCursor =
					typeof rawParams.cursor === "string" ? rawParams.cursor : undefined;
				if (
					(opts.failFirstToolsList && toolsListCalls === 1) ||
					rejectToolsList(rawCursor)
				) {
					res.setHeader("content-type", "application/json");
					res.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							error: { code: -32603, message: "transient" },
						}),
					);
					return;
				}
				const params = isRecord(msg.params) ? msg.params : {};
				const start =
					typeof params.cursor === "string" ? Number(params.cursor) : 0;
				const size = opts.pageSize ?? tools.length;
				const end = start + size;
				result = {
					tools: tools.slice(start, end),
					...(end < tools.length ? { nextCursor: String(end) } : {}),
				};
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
		toolsListCalls: () => toolsListCalls,
		setRejectToolsList: (fn) => {
			rejectToolsList = fn;
		},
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
	test("notifies after a failed initial poll when the client listed a paginated tool set", async () => {
		const tools: unknown[] = [tool("a"), tool("b"), tool("c")];
		const remote = await startRemote(tools, { pageSize: 2 });
		// Barrier: every first-page tools/list fails unless the test grants
		// one, so no background poll can seed the baseline before the
		// client's listing and the deployment are complete.
		let firstPageGrants = 0;
		remote.setRejectToolsList((cursor) => {
			if (cursor !== undefined) return false;
			if (firstPageGrants > 0) {
				firstPageGrants--;
				return false;
			}
			return true;
		});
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
				"1.5",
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
			// Polling must not start before the initialization handshake.
			assert.strictEqual(remote.toolsListCalls(), 0);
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
			assert.strictEqual(remote.toolsListCalls(), 0);
			send({ jsonrpc: "2.0", method: "notifications/initialized" });
			// The initial poll fails (first tools/list on the remote).
			assert.ok(
				await pollUntil(async () => remote.toolsListCalls() >= 1, 10_000, 20),
			);
			firstPageGrants = 1;
			send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
			assert.ok(
				await pollUntil(
					async () => messages().some((m) => m.id === 2),
					10_000,
					20,
				),
			);
			const page1 = messages().find((m) => m.id === 2);
			const cursor =
				isRecord(page1?.result) && typeof page1.result.nextCursor === "string"
					? page1.result.nextCursor
					: undefined;
			assert.ok(
				cursor,
				`expected the client's paginated listing: ${JSON.stringify(page1)}`,
			);
			send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor } });
			assert.ok(
				await pollUntil(
					async () => messages().some((m) => m.id === 3),
					10_000,
					20,
				),
			);
			// A deploy before the next successful poll adds a tool.
			tools.push(tool("d"));
			remote.setRejectToolsList(() => false);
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
	test("does not notify after overlapping paginated listings of an unchanged tool set", async () => {
		const tools: unknown[] = [tool("a"), tool("b"), tool("c")];
		const remote = await startRemote(tools, { pageSize: 2 });
		// Barrier: every first-page tools/list fails unless the test grants
		// one, so no background poll can seed the baseline before the
		// client's listing and the deployment are complete.
		let firstPageGrants = 0;
		remote.setRejectToolsList((cursor) => {
			if (cursor !== undefined) return false;
			if (firstPageGrants > 0) {
				firstPageGrants--;
				return false;
			}
			return true;
		});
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
				"1.5",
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
			// Polling must not start before the initialization handshake.
			assert.strictEqual(remote.toolsListCalls(), 0);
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
			send({ jsonrpc: "2.0", method: "notifications/initialized" });
			assert.ok(
				await pollUntil(async () => remote.toolsListCalls() >= 1, 10_000, 20),
			);
			// Two overlapping listings: both first pages, then both last pages.
			firstPageGrants = 2;
			send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
			send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
			assert.ok(
				await pollUntil(
					async () =>
						messages().some((m) => m.id === 2) &&
						messages().some((m) => m.id === 3),
					10_000,
					20,
				),
			);
			for (const id of [2, 3]) {
				const page = messages().find((m) => m.id === id);
				assert.ok(
					isRecord(page?.result) && page.result.nextCursor === "2",
					`expected a first page: ${JSON.stringify(page)}`,
				);
			}
			send({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/list",
				params: { cursor: "2" },
			});
			send({
				jsonrpc: "2.0",
				id: 5,
				method: "tools/list",
				params: { cursor: "2" },
			});
			assert.ok(
				await pollUntil(
					async () =>
						messages().some((m) => m.id === 4) &&
						messages().some((m) => m.id === 5),
					10_000,
					20,
				),
			);
			// Let polls succeed; the tool set is unchanged, so no notification.
			remote.setRejectToolsList(() => false);
			const before = remote.toolsListCalls();
			assert.ok(
				await pollUntil(
					async () => remote.toolsListCalls() >= before + 4,
					15_000,
					50,
				),
				"expected background polls",
			);
			assert.ok(
				!messages().some(
					(m) => m.method === "notifications/tools/list_changed",
				),
				`unexpected tools/list_changed, stdout: ${stdout}`,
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
