/**
 * Behavioural tests for the chat default plugin (default-plugins/chat/).
 *
 * One local http.Server plays both sides: a mock OpenAI-compatible
 * chat-completions endpoint (`/v1/chat/completions`) and a mock cluster MCP
 * gateway (`/mcp/cluster`, JSON-RPC answered as plain JSON).
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { isRecord } from "../utils/guards.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.ts");

type LlmRequest = {
	headers: IncomingHttpHeaders;
	body: Record<string, unknown>;
};

/**
 * Start the mock. `replies` are the LLM's `choices[0].message`s in order;
 * `llmStatus` makes every LLM call fail with that status.
 */
async function startMock(
	replies: unknown[],
	opts: {
		llmStatus?: number;
		failCall?: number;
		/** Tool names per tools/list call; the last entry repeats. */
		toolLists?: string[][];
		/** How the gateway rejects a call to a tool it does not list. */
		unknownTool?: "rpc-error" | "is-error";
		/** Input schema property per tools/list call; the last entry repeats. */
		schemaProps?: string[];
		/** tools/list calls from this index on fail with an RPC error. */
		listFailFrom?: number;
		/** Failure per call of a listed tool (by call index); none = success. */
		callFailures?: (
			| { rpc: { code: number; message: string } }
			| { isError: string }
			| undefined
		)[];
	} = {},
) {
	const llmRequests: LlmRequest[] = [];
	const toolCalls: unknown[] = [];
	let listCalls = 0;
	let listed = ["searchIncidents"];
	let knownCalls = 0;
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c: Buffer) => {
			raw += c.toString();
		});
		req.on("end", () => {
			const body: unknown = raw ? JSON.parse(raw) : {};
			res.setHeader("content-type", "application/json");
			if (req.url === "/v1/chat/completions") {
				llmRequests.push({
					headers: req.headers,
					body: isRecord(body) ? body : {},
				});
				if (opts.llmStatus || opts.failCall === llmRequests.length) {
					res.statusCode = opts.llmStatus ?? 500;
					res.end(JSON.stringify({ error: { message: "model not found" } }));
					return;
				}
				const message = replies.shift() ?? { content: "(no more replies)" };
				res.end(JSON.stringify({ choices: [{ message }] }));
				return;
			}
			if (req.url === "/mcp/cluster" && req.method === "POST") {
				if (!isRecord(body) || body.id === undefined) {
					res.statusCode = 202;
					res.end();
					return;
				}
				let result: unknown = {};
				if (body.method === "initialize") {
					result = {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "Cluster", version: "8.9.0" },
					};
				} else if (
					body.method === "tools/list" &&
					opts.listFailFrom !== undefined &&
					listCalls >= opts.listFailFrom
				) {
					listCalls++;
					res.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: body.id,
							error: { code: -32603, message: "tools/list unavailable" },
						}),
					);
					return;
				} else if (body.method === "tools/list") {
					const lists = opts.toolLists ?? [["searchIncidents"]];
					listed = lists[Math.min(listCalls, lists.length - 1)];
					const props = opts.schemaProps ?? ["state"];
					const prop = props[Math.min(listCalls, props.length - 1)];
					listCalls++;
					result = {
						tools: listed.map((name) => ({
							name,
							description: "Search incidents",
							inputSchema: {
								type: "object",
								properties: { [prop]: { type: "string" } },
							},
						})),
					};
				} else if (body.method === "tools/call") {
					toolCalls.push(body.params);
					const name = isRecord(body.params) ? body.params.name : undefined;
					if (typeof name === "string" && !listed.includes(name)) {
						if (opts.unknownTool === "is-error") {
							result = {
								isError: true,
								content: [{ type: "text", text: `Unknown tool: ${name}` }],
							};
						} else {
							res.end(
								JSON.stringify({
									jsonrpc: "2.0",
									id: body.id,
									error: { code: -32602, message: `Unknown tool: ${name}` },
								}),
							);
							return;
						}
					} else {
						const failure = opts.callFailures?.[knownCalls];
						knownCalls++;
						if (failure && "rpc" in failure) {
							res.end(
								JSON.stringify({
									jsonrpc: "2.0",
									id: body.id,
									error: failure.rpc,
								}),
							);
							return;
						}
						result = failure
							? {
									isError: true,
									content: [{ type: "text", text: failure.isError }],
								}
							: { content: [{ type: "text", text: '{"total":3}' }] };
					}
				}
				res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
	});
	const port = await listenOnLoopback(server);
	return {
		url: `http://127.0.0.1:${port}`,
		llmRequests,
		toolCalls,
		get listCalls() {
			return listCalls;
		},
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}

function runChat(
	args: string[],
	env: Record<string, string | undefined>,
	stdin = "",
	outputMode = "text",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-chat-test-"));
	writeFileSync(join(dataDir, "session.json"), JSON.stringify({ outputMode }));
	const cleanEnv: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (
			key.startsWith("CAMUNDA_") ||
			key.startsWith("C8CTL_CHAT_") ||
			key === "C8CTL_OUTPUT_MODE"
		)
			continue;
		cleanEnv[key] = value;
	}
	return new Promise((done, fail) => {
		const child = spawn(
			process.execPath,
			["--experimental-strip-types", CLI, "chat", ...args],
			{
				env: {
					...cleanEnv,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_AUTH_STRATEGY: "NONE",
					...env,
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
		child.on("error", fail);
		child.on("close", (code) => {
			rmSync(dataDir, { recursive: true, force: true });
			done({ code, stdout, stderr });
		});
		child.stdin.end(stdin);
	});
}

function envFor(url: string): Record<string, string> {
	return {
		CAMUNDA_REST_ADDRESS: url,
		C8CTL_CHAT_BASE_URL: `${url}/v1`,
		C8CTL_CHAT_MODEL: "test-model",
	};
}

describe("CLI behavioural: chat plugin", () => {
	test("names a missing C8CTL_CHAT_BASE_URL", async () => {
		const r = await runChat(["--prompt", "hi"], {
			C8CTL_CHAT_MODEL: "m",
		});
		assert.strictEqual(r.code, 1);
		assert.match(r.stderr, /C8CTL_CHAT_BASE_URL is not set/);
	});

	test("rejects userinfo in C8CTL_CHAT_BASE_URL without printing the password", async () => {
		for (const base of [
			"http://user:s3cr3t-pw@127.0.0.1:9/v1",
			"https://user:s3cr3t-pw@127.0.0.1:9/v1",
		]) {
			for (const extra of [[], ["--json"]]) {
				const r = await runChat(["--prompt", "hi", ...extra], {
					C8CTL_CHAT_BASE_URL: base,
					C8CTL_CHAT_MODEL: "m",
				});
				assert.strictEqual(r.code, 1);
				assert.match(
					r.stdout + r.stderr,
					/must not contain a user name or password/,
				);
				assert.doesNotMatch(r.stdout + r.stderr, /s3cr3t-pw/);
			}
		}
	});

	test("redacts userinfo of the cluster URL in the MCP gateway error", async () => {
		const r = await runChat(["--prompt", "hi"], {
			CAMUNDA_REST_ADDRESS: "http://u:s3cr3t-pw@127.0.0.1:9",
			C8CTL_CHAT_BASE_URL: "http://127.0.0.1:9/v1",
			C8CTL_CHAT_MODEL: "m",
		});
		assert.strictEqual(r.code, 1);
		assert.doesNotMatch(r.stdout + r.stderr, /s3cr3t-pw/);
		assert.match(r.stderr, /MCP gateway at http:\/\/\*\*\*@127\.0\.0\.1:9/);
	});

	test("redacts the query of a non-canonical cluster URL in the MCP gateway error", async () => {
		for (const address of [
			"HTTP://u:pw@127.0.0.1:9/custom?tok=leaky-tok-1",
			"http://u:pw@127.0.0.1:9/a/../custom?tok=leaky-tok-1",
			"http://u:pw@127.1:9/custom?tok=leaky-tok-1 x",
		]) {
			for (const mode of ["text", "json"]) {
				const r = await runChat(
					["--prompt", "hi"],
					{
						CAMUNDA_REST_ADDRESS: address,
						C8CTL_CHAT_BASE_URL: "http://127.0.0.1:9/v1",
						C8CTL_CHAT_MODEL: "m",
					},
					"",
					mode,
				);
				assert.strictEqual(r.code, 1);
				assert.match(r.stdout + r.stderr, /MCP gateway at/);
				assert.doesNotMatch(r.stdout + r.stderr, /leaky-tok-1/);
			}
		}
	});

	test("redacts a query-string secret of the LLM URL in the fetch error", async () => {
		const mock = await startMock([]);
		try {
			for (const mode of ["text", "json"]) {
				const r = await runChat(
					["--prompt", "hi"],
					{
						CAMUNDA_REST_ADDRESS: mock.url,
						C8CTL_CHAT_BASE_URL: "http://127.0.0.1:9/v1?api_key=leaky-key-123",
						C8CTL_CHAT_MODEL: "m",
					},
					"",
					mode,
				);
				assert.strictEqual(r.code, 1);
				assert.match(r.stdout + r.stderr, /Cannot reach the LLM at/);
				assert.doesNotMatch(r.stdout + r.stderr, /leaky-key-123/);
			}
		} finally {
			await mock.close();
		}
	});

	test("names a missing C8CTL_CHAT_MODEL", async () => {
		const r = await runChat(["--prompt", "hi"], {
			C8CTL_CHAT_BASE_URL: "http://127.0.0.1:9/v1",
		});
		assert.strictEqual(r.code, 1);
		assert.match(r.stderr, /C8CTL_CHAT_MODEL is not set/);
	});

	test("--prompt calls a cluster tool and prints the answer", async () => {
		const mock = await startMock([
			{
				content: null,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: {
							name: "searchIncidents",
							arguments: '{"state":"ACTIVE"}',
						},
					},
				],
			},
			{ content: "There are 3 active incidents." },
		]);
		try {
			const r = await runChat(["--prompt", "How many incidents?"], {
				...envFor(mock.url),
				C8CTL_CHAT_API_KEY: "secret-key",
			});
			assert.strictEqual(r.code, 0, r.stderr);
			assert.match(r.stdout, /There are 3 active incidents\./);
			assert.match(r.stderr, /searchIncidents/);

			assert.deepStrictEqual(mock.toolCalls, [
				{ name: "searchIncidents", arguments: { state: "ACTIVE" } },
			]);
			assert.strictEqual(mock.llmRequests.length, 2);
			const [first, second] = mock.llmRequests;
			assert.strictEqual(first.headers.authorization, "Bearer secret-key");
			assert.strictEqual(first.body.model, "test-model");
			const tools = first.body.tools;
			assert.ok(Array.isArray(tools) && tools.length === 1);
			assert.deepStrictEqual(tools[0], {
				type: "function",
				function: {
					name: "searchIncidents",
					description: "Search incidents",
					parameters: {
						type: "object",
						properties: { state: { type: "string" } },
					},
				},
			});
			const messages = second.body.messages;
			assert.ok(Array.isArray(messages));
			assert.deepStrictEqual(messages.at(-1), {
				role: "tool",
				tool_call_id: "call_1",
				content: '{"total":3}',
			});
		} finally {
			await mock.close();
		}
	});

	test("sends no authorization header without an API key", async () => {
		const mock = await startMock([{ content: "hello" }]);
		try {
			const r = await runChat(["--prompt", "hi"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.llmRequests[0].headers.authorization, undefined);
		} finally {
			await mock.close();
		}
	});

	test("reports an LLM error status", async () => {
		const mock = await startMock([], { llmStatus: 404 });
		try {
			const r = await runChat(["--prompt", "hi"], envFor(mock.url));
			assert.strictEqual(r.code, 1);
			assert.match(r.stderr, /LLM request failed \(404\)/);
		} finally {
			await mock.close();
		}
	});

	test("interactive mode keeps the conversation until exit", async () => {
		const mock = await startMock([{ content: "first" }, { content: "second" }]);
		try {
			const r = await runChat([], envFor(mock.url), "one\ntwo\nexit\n");
			assert.strictEqual(r.code, 0, r.stderr);
			assert.match(r.stdout, /first/);
			assert.match(r.stdout, /second/);
			assert.strictEqual(mock.llmRequests.length, 2);
			const messages = mock.llmRequests[1].body.messages;
			assert.ok(Array.isArray(messages));
			assert.deepStrictEqual(
				messages.slice(1).map((m) => (isRecord(m) ? m.content : m)),
				["one", "first", "two"],
			);
		} finally {
			await mock.close();
		}
	});

	const callNewTool = {
		content: null,
		tool_calls: [
			{
				id: "call_1",
				type: "function",
				function: { name: "newTool", arguments: "{}" },
			},
		],
	};

	for (const unknownTool of ["rpc-error", "is-error"] as const) {
		test(`a call to an unknown tool (${unknownTool}) re-lists the tools once and retries`, async () => {
			// The gateway added newTool after the first listing.
			const mock = await startMock([callNewTool, { content: "done" }], {
				toolLists: [["searchIncidents"], ["searchIncidents", "newTool"]],
				unknownTool,
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.listCalls, 2);
				assert.strictEqual(mock.toolCalls.length, 2);
				const messages = mock.llmRequests[1].body.messages;
				assert.ok(Array.isArray(messages));
				assert.deepStrictEqual(messages.at(-1), {
					role: "tool",
					tool_call_id: "call_1",
					content: '{"total":3}',
				});
				const tools = mock.llmRequests[1].body.tools;
				assert.ok(Array.isArray(tools) && tools.length === 2);
			} finally {
				await mock.close();
			}
		});
	}

	test("a call still failing after the re-list is retried only once", async () => {
		const mock = await startMock([callNewTool, { content: "done" }]);
		try {
			const r = await runChat(["--prompt", "go"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.listCalls, 2);
			assert.strictEqual(mock.toolCalls.length, 2);
			const messages = mock.llmRequests[1].body.messages;
			assert.ok(Array.isArray(messages));
			const last = messages.at(-1);
			assert.ok(isRecord(last) && typeof last.content === "string");
			assert.match(last.content, /^Error: .*Unknown tool: newTool/);
		} finally {
			await mock.close();
		}
	});

	const callSearch = {
		content: null,
		tool_calls: [
			{
				id: "call_1",
				type: "function",
				function: { name: "searchIncidents", arguments: '{"state":"x"}' },
			},
		],
	};

	function schemaPropOf(tools: unknown): unknown {
		if (!Array.isArray(tools) || !isRecord(tools[0])) return undefined;
		const fn = tools[0].function;
		if (!isRecord(fn) || !isRecord(fn.parameters)) return undefined;
		const props = fn.parameters.properties;
		return isRecord(props) ? Object.keys(props)[0] : undefined;
	}

	test("a MethodNotFound rejection re-lists the tools once and retries", async () => {
		const mock = await startMock([callSearch, { content: "done" }], {
			callFailures: [{ rpc: { code: -32601, message: "Method not found" } }],
		});
		try {
			const r = await runChat(["--prompt", "go"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.listCalls, 2);
			assert.strictEqual(mock.toolCalls.length, 2);
		} finally {
			await mock.close();
		}
	});

	for (const kind of ["rpc-error", "is-error"] as const) {
		test(`a changed input schema (${kind}) re-lists the tools, retries, and the next request sees the new schema`, async () => {
			const message =
				"MCP error -32602: Input validation error: Invalid arguments for tool searchIncidents";
			const mock = await startMock([callSearch, { content: "done" }], {
				schemaProps: ["state", "status"],
				callFailures: [
					kind === "rpc-error"
						? { rpc: { code: -32602, message } }
						: { isError: message },
				],
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.listCalls, 2);
				assert.strictEqual(mock.toolCalls.length, 2);
				assert.strictEqual(
					schemaPropOf(mock.llmRequests[0].body.tools),
					"state",
				);
				assert.strictEqual(
					schemaPropOf(mock.llmRequests[1].body.tools),
					"status",
				);
			} finally {
				await mock.close();
			}
		});
	}

	for (const kind of ["rpc-error", "is-error"] as const) {
		test(`an input validation error with diagnostics (${kind}) re-lists the tools and retries`, async () => {
			const message =
				'MCP error -32602: Input validation error: Invalid arguments for tool searchIncidents: [\n  {\n    "path": ["state"],\n    "message": "expected string"\n  }\n]';
			const mock = await startMock([callSearch, { content: "done" }], {
				callFailures: [
					kind === "rpc-error"
						? { rpc: { code: -32602, message } }
						: { isError: message },
				],
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.listCalls, 2);
				assert.strictEqual(mock.toolCalls.length, 2);
			} finally {
				await mock.close();
			}
		});

		test(`a business error mentioning "not found" (${kind}) is never replayed`, async () => {
			const message =
				"MCP error -32602: Tool searchIncidents failed: process definition not found";
			const mock = await startMock([callSearch, { content: "done" }], {
				callFailures: [
					kind === "rpc-error"
						? { rpc: { code: -32602, message } }
						: { isError: message },
				],
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.toolCalls.length, 1);
			} finally {
				await mock.close();
			}
		});
	}

	for (const kind of ["rpc-error", "is-error"] as const) {
		test(`an output validation failure (${kind}) re-lists the tools but never runs the tool twice`, async () => {
			const message =
				"MCP error -32602: Output validation error: Invalid structured content for tool searchIncidents";
			const mock = await startMock([callSearch, { content: "done" }], {
				callFailures: [
					kind === "rpc-error"
						? { rpc: { code: -32602, message } }
						: { isError: message },
				],
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.toolCalls.length, 1);
				assert.strictEqual(mock.listCalls, 2);
				const messages = mock.llmRequests[1].body.messages;
				assert.ok(Array.isArray(messages));
				const last = messages.at(-1);
				assert.ok(isRecord(last) && typeof last.content === "string");
				assert.match(last.content, /^Error: .*Output validation error/);
			} finally {
				await mock.close();
			}
		});
	}

	for (const message of [
		"MCP error -32602: Output validation error: Invalid structured content for tool searchIncidents",
		"Unknown tool: searchIncidents",
	]) {
		test(`a failed re-list keeps the tool's original diagnostic (${message})`, async () => {
			const mock = await startMock([callSearch, { content: "done" }], {
				callFailures: [{ rpc: { code: -32602, message } }],
				listFailFrom: 1,
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.toolCalls.length, 1);
				assert.strictEqual(mock.listCalls, 2);
				const messages = mock.llmRequests[1].body.messages;
				assert.ok(Array.isArray(messages));
				const last = messages.at(-1);
				assert.ok(isRecord(last) && typeof last.content === "string");
				assert.ok(
					last.content.startsWith(`Error: `) && last.content.includes(message),
					last.content,
				);
				assert.match(
					last.content,
					/Note: re-listing .*tools\/list unavailable/,
				);
			} finally {
				await mock.close();
			}
		});
	}

	test("an ambiguous InvalidParams error re-lists the tools but does not retry", async () => {
		const mock = await startMock([callSearch, { content: "done" }], {
			callFailures: [{ rpc: { code: -32602, message: "Bad request" } }],
		});
		try {
			const r = await runChat(["--prompt", "go"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.toolCalls.length, 1);
			assert.strictEqual(mock.listCalls, 2);
		} finally {
			await mock.close();
		}
	});

	for (const text of [
		"Tool createProcessInstance failed: process definition not found",
		"Invalid input: variable x",
	]) {
		test(`a tool's own error result (${text}) never runs the tool twice`, async () => {
			const mock = await startMock([callSearch, { content: "done" }], {
				callFailures: [{ isError: text }],
			});
			try {
				const r = await runChat(["--prompt", "go"], envFor(mock.url));
				assert.strictEqual(r.code, 0, r.stderr);
				assert.strictEqual(mock.toolCalls.length, 1);
			} finally {
				await mock.close();
			}
		});
	}

	test("an ordinary tool error neither re-lists the tools nor retries", async () => {
		const mock = await startMock([callSearch, { content: "done" }], {
			callFailures: [{ isError: "Process instance 123 was not found" }],
		});
		try {
			const r = await runChat(["--prompt", "go"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.toolCalls.length, 1);
			assert.strictEqual(mock.listCalls, 1);
			const messages = mock.llmRequests[1].body.messages;
			assert.ok(Array.isArray(messages));
			const last = messages.at(-1);
			assert.ok(isRecord(last) && typeof last.content === "string");
			assert.match(last.content, /^Error: Process instance 123 was not found/);
		} finally {
			await mock.close();
		}
	});

	test("a successful call does not re-list the tools", async () => {
		const mock = await startMock([
			{
				content: null,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "searchIncidents", arguments: "{}" },
					},
				],
			},
			{ content: "done" },
		]);
		try {
			const r = await runChat(["--prompt", "go"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.listCalls, 1);
		} finally {
			await mock.close();
		}
	});

	test("a turn re-lists the tools when the cached list is stale", async () => {
		const mock = await startMock(
			[{ content: "first" }, { content: "second" }],
			{
				toolLists: [["searchIncidents"], ["searchIncidents", "newTool"]],
			},
		);
		try {
			const r = await runChat(
				[],
				{ ...envFor(mock.url), C8CTL_CHAT_TOOLS_TTL_SECONDS: "0" },
				"one\ntwo\nexit\n",
			);
			assert.strictEqual(r.code, 0, r.stderr);
			// One listing at connect, then one per turn.
			assert.strictEqual(mock.listCalls, 3);
			const tools = mock.llmRequests[1].body.tools;
			assert.ok(Array.isArray(tools) && tools.length === 2);
		} finally {
			await mock.close();
		}
	});

	test("a turn reuses a fresh cached tool list", async () => {
		const mock = await startMock([{ content: "first" }, { content: "second" }]);
		try {
			const r = await runChat([], envFor(mock.url), "one\ntwo\nexit\n");
			assert.strictEqual(r.code, 0, r.stderr);
			assert.strictEqual(mock.listCalls, 1);
		} finally {
			await mock.close();
		}
	});

	test("rejects an invalid C8CTL_CHAT_TOOLS_TTL_SECONDS", async () => {
		const r = await runChat(["--prompt", "hi"], {
			...envFor("http://127.0.0.1:9"),
			C8CTL_CHAT_TOOLS_TTL_SECONDS: "soon",
		});
		assert.strictEqual(r.code, 1);
		assert.match(r.stderr, /C8CTL_CHAT_TOOLS_TTL_SECONDS must be/);
	});

	test("interactive mode keeps executed tool calls of a failed turn", async () => {
		const mock = await startMock(
			[
				{
					content: null,
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "searchIncidents", arguments: "{}" },
						},
					],
				},
				{ content: "recovered" },
			],
			{ failCall: 2 },
		);
		try {
			const r = await runChat([], envFor(mock.url), "one\ntwo\nexit\n");
			assert.strictEqual(r.code, 0, r.stderr);
			assert.match(r.stderr, /LLM request failed \(500\)/);
			assert.match(r.stdout, /recovered/);
			assert.strictEqual(mock.llmRequests.length, 3);
			const messages = mock.llmRequests[2].body.messages;
			assert.ok(Array.isArray(messages));
			assert.deepStrictEqual(
				messages.slice(1).map((m) => (isRecord(m) ? m.role : m)),
				["user", "assistant", "tool", "assistant", "user"],
			);
			const note = messages[4];
			assert.ok(isRecord(note));
			assert.match(String(note.content), /This turn failed/);
			const last = messages[5];
			assert.strictEqual(isRecord(last) ? last.content : undefined, "two");
		} finally {
			await mock.close();
		}
	});

	test("--dry-run is rejected before any LLM or cluster request", async () => {
		const mock = await startMock([{ content: "x" }]);
		try {
			const r = await runChat(
				["--prompt", "hi", "--dry-run"],
				envFor(mock.url),
			);
			assert.strictEqual(r.code, 1);
			assert.match(r.stderr, /does not support --dry-run/);
			assert.strictEqual(mock.llmRequests.length, 0);
			assert.strictEqual(mock.toolCalls.length, 0);
		} finally {
			await mock.close();
		}
	});

	test("an unknown flag (e.g. --dryrun) is rejected before any request", async () => {
		const mock = await startMock([{ content: "x" }]);
		try {
			const r = await runChat(["--prompt", "hi", "--dryrun"], envFor(mock.url));
			assert.strictEqual(r.code, 1);
			assert.match(r.stderr, /Unknown flag --dryrun for 'chat'/);
			assert.strictEqual(mock.llmRequests.length, 0);
			assert.strictEqual(mock.toolCalls.length, 0);
		} finally {
			await mock.close();
		}
	});

	for (const argv of [
		["--prompt", "Cancel this instance", "--fields", "--dryrun"],
	]) {
		test(`refuses a flag swallowed as a value: ${argv.join(" ")}`, async () => {
			const mock = await startMock([{ content: "should not run" }]);
			try {
				const r = await runChat(argv, envFor(mock.url));
				assert.strictEqual(r.code, 1);
				assert.match(r.stderr, /Flag-like value --dryrun for 'chat'/);
				assert.strictEqual(mock.llmRequests.length, 0);
				assert.strictEqual(mock.toolCalls.length, 0);
			} finally {
				await mock.close();
			}
		});
	}

	test("an inherited C8CTL_OUTPUT_MODE does not override the test's mode", async () => {
		const previous = process.env.C8CTL_OUTPUT_MODE;
		process.env.C8CTL_OUTPUT_MODE = "json";
		const mock = await startMock([{ content: "plain" }]);
		try {
			const r = await runChat(["--prompt", "hi"], envFor(mock.url));
			assert.strictEqual(r.code, 0, r.stderr);
			assert.match(r.stdout, /plain/);
			assert.throws(() => JSON.parse(r.stdout));
		} finally {
			if (previous === undefined) delete process.env.C8CTL_OUTPUT_MODE;
			else process.env.C8CTL_OUTPUT_MODE = previous;
			await mock.close();
		}
	});

	test("JSON mode prints the --prompt answer as JSON", async () => {
		const mock = await startMock([{ content: "three" }]);
		try {
			const r = await runChat(["--prompt", "hi"], envFor(mock.url), "", "json");
			assert.strictEqual(r.code, 0, r.stderr);
			assert.deepStrictEqual(JSON.parse(r.stdout), {
				model: "test-model",
				reply: "three",
			});
		} finally {
			await mock.close();
		}
	});

	test("JSON mode rejects interactive chat", async () => {
		const mock = await startMock([]);
		try {
			const r = await runChat([], envFor(mock.url), "hi\n", "json");
			assert.strictEqual(r.code, 1);
			assert.match(r.stderr, /not available in JSON output mode/);
			assert.strictEqual(mock.llmRequests.length, 0);
		} finally {
			await mock.close();
		}
	});
});
