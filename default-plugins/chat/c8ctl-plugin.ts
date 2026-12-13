/**
 * c8ctl-plugin-chat
 *
 * Chat with a Camunda cluster in natural language. The LLM is any
 * OpenAI-compatible chat-completions endpoint (OpenAI, Ollama, local models,
 * gateways); its tools are the cluster's MCP gateway tools.
 *
 * Configuration (environment only):
 *   C8CTL_CHAT_BASE_URL  e.g. https://api.openai.com/v1 or http://localhost:11434/v1
 *   C8CTL_CHAT_MODEL     e.g. gpt-4o-mini or llama3.1
 *   C8CTL_CHAT_API_KEY   optional (not needed for most local models)
 *
 * Usage:
 *   c8ctl chat                      interactive REPL
 *   c8ctl chat --prompt '<text>'    one-shot question
 */

import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {} from "../../src/core/runtime.ts";
import type {
	PluginCommands,
	PluginCtx,
	PluginMetadata,
} from "../../src/framework/plugins/plugin-loader.ts";
import {
	createCamundaFetch,
	normalizeRemoteMcpUrl,
} from "../../src/utils/command-local/mcp-proxy-helpers.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;

/** Default MCP gateway path on the cluster (as `mcp-proxy`). */
const MCP_PATH = "/mcp/cluster";
/** Upper bound on LLM ↔ tool round trips for one user message. */
const MAX_STEPS = 20;

const SYSTEM_PROMPT =
	"You are an assistant for a Camunda 8 cluster, run from the c8ctl CLI. " +
	"Use the available tools to look up and act on the cluster. Be concise.";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ChatConfig = { baseUrl: string; model: string; apiKey?: string };

type ToolCall = {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
};

type ChatMessage =
	| { role: "system" | "user"; content: string }
	| { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
	| { role: "tool"; tool_call_id: string; content: string };

type OpenAiTool = {
	type: "function";
	function: { name: string; description?: string; parameters: unknown };
};

type ToolRunner = {
	tools: OpenAiTool[];
	call(name: string, args: Record<string, unknown>): Promise<string>;
	close(): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function readChatConfig(env: NodeJS.ProcessEnv): ChatConfig {
	const baseUrl = env.C8CTL_CHAT_BASE_URL?.trim();
	if (!baseUrl) {
		throw new Error(
			"C8CTL_CHAT_BASE_URL is not set. Set it to an OpenAI-compatible endpoint, e.g. https://api.openai.com/v1 or http://localhost:11434/v1 (Ollama).",
		);
	}
	const model = env.C8CTL_CHAT_MODEL?.trim();
	if (!model) {
		throw new Error(
			"C8CTL_CHAT_MODEL is not set. Set it to the model to use, e.g. gpt-4o-mini or llama3.1.",
		);
	}
	const apiKey = env.C8CTL_CHAT_API_KEY?.trim();
	return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

// ---------------------------------------------------------------------------
// LLM (OpenAI-compatible chat completions)
// ---------------------------------------------------------------------------

function parseToolCalls(value: unknown): ToolCall[] {
	if (!Array.isArray(value)) return [];
	const calls: ToolCall[] = [];
	for (const item of value) {
		if (!isRecord(item) || !isRecord(item.function)) continue;
		const { name, arguments: args } = item.function;
		if (typeof name !== "string") continue;
		calls.push({
			id: typeof item.id === "string" ? item.id : `call_${calls.length}`,
			type: "function",
			function: { name, arguments: typeof args === "string" ? args : "{}" },
		});
	}
	return calls;
}

async function complete(
	config: ChatConfig,
	messages: ChatMessage[],
	tools: OpenAiTool[],
): Promise<{ content: string | null; toolCalls: ToolCall[] }> {
	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: config.model,
				messages,
				...(tools.length > 0 ? { tools } : {}),
			}),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot reach the LLM at ${url}: ${message}`);
	}
	const text = await response.text();
	if (!response.ok) {
		throw new Error(
			`LLM request failed (${response.status}): ${text.slice(0, 500)}`,
		);
	}
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error("LLM returned a response that is not JSON");
	}
	const choice =
		isRecord(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
	if (!isRecord(choice) || !isRecord(choice.message)) {
		throw new Error("LLM response has no choices[0].message");
	}
	const { content, tool_calls } = choice.message;
	return {
		content: typeof content === "string" ? content : null,
		toolCalls: parseToolCalls(tool_calls),
	};
}

/**
 * Answer the last user message in `messages`, calling tools until the model
 * replies with text. Appends the assistant and tool messages to `messages`.
 */
async function answer(
	config: ChatConfig,
	messages: ChatMessage[],
	tools: ToolRunner,
	onToolCall: (name: string) => void,
): Promise<string> {
	for (let step = 0; step < MAX_STEPS; step++) {
		const { content, toolCalls } = await complete(
			config,
			messages,
			tools.tools,
		);
		if (toolCalls.length === 0) {
			const reply = content ?? "";
			messages.push({ role: "assistant", content: reply });
			return reply;
		}
		messages.push({ role: "assistant", content, tool_calls: toolCalls });
		for (const call of toolCalls) {
			onToolCall(call.function.name);
			let result: string;
			try {
				const parsed: unknown = JSON.parse(call.function.arguments || "{}");
				result = await tools.call(
					call.function.name,
					isRecord(parsed) ? parsed : {},
				);
			} catch (error) {
				result = `Error: ${error instanceof Error ? error.message : String(error)}`;
			}
			messages.push({ role: "tool", tool_call_id: call.id, content: result });
		}
	}
	throw new Error(`Stopped after ${MAX_STEPS} tool-call rounds`);
}

// ---------------------------------------------------------------------------
// Cluster tools (MCP gateway)
// ---------------------------------------------------------------------------

async function connectTools(profile: string | undefined): Promise<ToolRunner> {
	const logger = c8ctl.getLogger();
	const camunda = c8ctl.createClient(profile);
	const url = normalizeRemoteMcpUrl(camunda.getConfig().restAddress, MCP_PATH);
	const client = new Client(
		{ name: "c8ctl-chat", version: "0.1.0" },
		{ capabilities: {} },
	);
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(url), {
				fetch: createCamundaFetch(camunda, logger),
			}),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Cannot connect to the cluster's MCP gateway at ${url}: ${message}. Check the profile and that the MCP gateway is enabled (Camunda 8.9+).`,
		);
	}

	const tools: OpenAiTool[] = [];
	let cursor: string | undefined;
	do {
		const page = await client.listTools(cursor ? { cursor } : undefined);
		for (const tool of page.tools) {
			tools.push({
				type: "function",
				function: {
					name: tool.name,
					...(tool.description ? { description: tool.description } : {}),
					parameters: tool.inputSchema,
				},
			});
		}
		cursor = page.nextCursor;
	} while (cursor);

	return {
		tools,
		async call(name, args) {
			const result = await client.callTool({ name, arguments: args });
			const parts = Array.isArray(result.content) ? result.content : [];
			const text = parts
				.map((part: unknown) =>
					isRecord(part) && typeof part.text === "string"
						? part.text
						: JSON.stringify(part),
				)
				.join("\n");
			return result.isError ? `Error: ${text}` : text;
		},
		close: () => client.close(),
	};
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

async function runChat(
	prompt: string | undefined,
	profile: string | undefined,
): Promise<void> {
	const config = readChatConfig(process.env);
	const tools = await connectTools(profile);
	const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }];
	const onToolCall = (name: string) => {
		process.stderr.write(`  → ${name}\n`);
	};
	try {
		if (prompt !== undefined) {
			messages.push({ role: "user", content: prompt });
			const reply = await answer(config, messages, tools, onToolCall);
			process.stdout.write(`${reply}\n`);
			return;
		}

		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
			terminal: process.stdin.isTTY === true,
		});
		process.stdout.write(
			`c8ctl chat — ${config.model}, ${tools.tools.length} cluster tools. Type 'exit' to quit.\n`,
		);
		rl.setPrompt("you> ");
		let closed = false;
		rl.on("close", () => {
			closed = true;
		});
		try {
			rl.prompt();
			// The async iterator buffers lines that arrive while a reply is
			// pending (piped input), unlike rl.question().
			for await (const line of rl) {
				const text = line.trim();
				if (text === "exit" || text === "quit") break;
				if (text !== "") {
					// On failure, roll back the whole turn: answer() may already
					// have appended an assistant tool_calls message and tool
					// results, and a partial turn makes the history invalid.
					const mark = messages.length;
					messages.push({ role: "user", content: text });
					try {
						const reply = await answer(config, messages, tools, onToolCall);
						process.stdout.write(`c8> ${reply}\n`);
					} catch (error) {
						messages.length = mark;
						const message =
							error instanceof Error ? error.message : String(error);
						process.stderr.write(`Error: ${message}\n`);
					}
				}
				if (!closed) rl.prompt();
			}
		} finally {
			rl.close();
		}
	} finally {
		await tools.close().catch(() => {});
	}
}

async function chatHandler(
	_args: string[] | undefined,
	flags?: Record<string, unknown>,
	ctx?: PluginCtx,
): Promise<void> {
	const prompt = flags?.prompt;
	if (prompt !== undefined && (typeof prompt !== "string" || !prompt.trim())) {
		c8ctl.getLogger().error("--prompt requires a non-empty value");
		process.exitCode = 1;
		return;
	}
	try {
		await runChat(prompt, ctx?.profile);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		c8ctl.getLogger().error(`Failed to chat: ${message}`);
		process.exitCode = 1;
	}
}

// ---------------------------------------------------------------------------
// Plugin API
// ---------------------------------------------------------------------------

export const metadata = {
	name: "chat",
	description: "Chat with a cluster using an LLM and its MCP gateway tools",
	commands: {
		chat: {
			description: "Chat with the cluster in natural language",
			helpDescription:
				"Chat with the connected cluster through any OpenAI-compatible chat-completions " +
				"endpoint (OpenAI, Ollama, local models, gateways). The model uses the cluster's " +
				"MCP gateway tools (requires Camunda 8.9+). Configure with C8CTL_CHAT_BASE_URL, " +
				"C8CTL_CHAT_MODEL and, if needed, C8CTL_CHAT_API_KEY.",
			examples: [
				{ command: "c8ctl chat", description: "Start an interactive chat" },
				{
					command: "c8ctl chat --prompt 'How many incidents are open?'",
					description: "Ask a single question",
				},
			],
		},
	},
} as const satisfies PluginMetadata;

export const commands = {
	chat: {
		flags: {
			prompt: {
				type: "string",
				description: "Ask one question and exit (no interactive session)",
			},
		},
		handler: chatHandler,
	},
} satisfies PluginCommands;
