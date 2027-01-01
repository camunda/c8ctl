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
 *   C8CTL_CHAT_TOOLS_TTL_SECONDS  optional; how long the discovered cluster
 *                        tools are reused before a turn lists them again
 *                        (default 300)
 *
 * Usage:
 *   c8ctl chat                      interactive REPL
 *   c8ctl chat --prompt '<text>'    one-shot question
 */

import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
	classifyClusterError,
	isC8ctlError,
	redactText,
	redactUrl,
} from "../../src/core/index.ts";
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
/**
 * The MCP gateway sends no tools/list_changed notifications, so the tool list
 * is listed again at the start of a turn once it is older than this.
 */
const DEFAULT_TOOLS_TTL_MS = 5 * 60 * 1000;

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
	readonly tools: OpenAiTool[];
	/** List the tools again if the cached list is older than the TTL. */
	refreshIfStale(signal?: AbortSignal): Promise<void>;
	call(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<string>;
	close(): Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** True when a URL carries userinfo (fetch refuses such URLs anyway). */
function hasUserinfo(value: string): boolean {
	try {
		const url = new URL(value);
		if (url.username || url.password) return true;
	} catch {
		// fall through to the textual check
	}
	return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(value);
}

function readToolsTtlMs(env: NodeJS.ProcessEnv): number {
	const raw = env.C8CTL_CHAT_TOOLS_TTL_SECONDS?.trim();
	if (!raw) return DEFAULT_TOOLS_TTL_MS;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) {
		throw new Error(
			`C8CTL_CHAT_TOOLS_TTL_SECONDS must be a non-negative number of seconds, got '${raw}'.`,
		);
	}
	return seconds * 1000;
}

/**
 * How to react to a failed tool call that may be caused by a stale tool list.
 *
 * - `retry`: the gateway rejected the call before running the tool (the tool
 *   is unknown, or the arguments fail its input schema), so re-list the tools
 *   and call it once more.
 * - `refresh`: the failure may come from a stale list, but the tool may have
 *   run (e.g. its output failed the output schema): re-list the tools so the
 *   next LLM request sees them, but never replay the call.
 * - `none`: an ordinary failure.
 */
type StaleAction = "retry" | "refresh" | "none";

/** Failures reported before the tool runs. */
const PRE_EXECUTION_TEXT =
	/unknown tool|tool\b.*\bnot found|no such tool|input validation error|invalid (arguments|input)/i;
/** Failures that may be reported after the tool ran. */
const POST_EXECUTION_TEXT = /output|structured content/i;
/** Failures that may point to a changed tool definition. */
const SCHEMA_TEXT = /schema|invalid (params|parameters)/i;

function classifyStaleText(text: string): StaleAction {
	if (POST_EXECUTION_TEXT.test(text)) {
		return /validation|invalid/i.test(text) || SCHEMA_TEXT.test(text)
			? "refresh"
			: "none";
	}
	if (PRE_EXECUTION_TEXT.test(text)) return "retry";
	if (SCHEMA_TEXT.test(text)) return "refresh";
	return "none";
}

/**
 * Gateway/SDK phrasings of a pre-execution rejection, anchored so a tool's own
 * business error (e.g. "Tool X failed: resource not found") is never replayed.
 */
const ANCHORED_PRE_EXECUTION_TEXT =
	/^(MCP error -?\d+: )*(Tool \S+ not found\.?|Unknown tool:? \S+\.?|Input validation error: Invalid arguments for tool [^\s:]+(:[\s\S]*)?)$/;

/**
 * Classify an `isError` tool result. Such a result may come from a tool that
 * ran, so only an anchored gateway phrasing is replayed; anything else that
 * looks stale only re-lists the tools.
 */
function classifyStaleResultText(text: string): StaleAction {
	if (ANCHORED_PRE_EXECUTION_TEXT.test(text.trim())) return "retry";
	return classifyStaleText(text) === "none" ? "none" : "refresh";
}

function classifyStaleError(error: unknown): StaleAction {
	if (!(error instanceof McpError)) return "none";
	if (error.code === ErrorCode.MethodNotFound) return "retry";
	if (error.code !== ErrorCode.InvalidParams) return "none";
	// Only an anchored gateway phrasing is replayed: a tool's own business
	// error (e.g. "Tool X failed: ... not found") may follow side effects.
	// Any other InvalidParams error is ambiguous: refresh, but do not replay.
	return ANCHORED_PRE_EXECUTION_TEXT.test(error.message.trim())
		? "retry"
		: "refresh";
}

function readChatConfig(env: NodeJS.ProcessEnv): ChatConfig {
	const baseUrl = env.C8CTL_CHAT_BASE_URL?.trim();
	if (!baseUrl) {
		throw new Error(
			"C8CTL_CHAT_BASE_URL is not set. Set it to an OpenAI-compatible endpoint, e.g. https://api.openai.com/v1 or http://localhost:11434/v1 (Ollama).",
		);
	}
	if (hasUserinfo(baseUrl)) {
		throw new Error(
			`C8CTL_CHAT_BASE_URL must not contain a user name or password (${redactUrl(baseUrl, "(redacted URL)")}). Pass the API key in C8CTL_CHAT_API_KEY instead.`,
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
	signal?: AbortSignal,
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
			signal,
			body: JSON.stringify({
				model: config.model,
				messages,
				...(tools.length > 0 ? { tools } : {}),
			}),
		});
	} catch (error) {
		if (signal?.aborted) throw new Error("Cancelled");
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Cannot reach the LLM at ${redactUrl(url, "(redacted URL)")}: ${redactText(message, { knownUrls: [url] })}`,
		);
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
 *
 * Each assistant tool_calls message is appended together with a result for
 * every call it made, so `messages` stays a valid history even when this
 * throws: tool calls already executed (and their effects) stay on record.
 * After `signal` aborts, no further tool is dispatched; the calls left out
 * are recorded as not executed.
 */
async function answer(
	config: ChatConfig,
	messages: ChatMessage[],
	tools: ToolRunner,
	onToolCall: (name: string) => void,
	signal?: AbortSignal,
): Promise<string> {
	await tools.refreshIfStale(signal);
	for (let step = 0; step < MAX_STEPS; step++) {
		if (signal?.aborted) throw new Error("Cancelled");
		const { content, toolCalls } = await complete(
			config,
			messages,
			tools.tools,
			signal,
		);
		if (toolCalls.length === 0) {
			const reply = content ?? "";
			messages.push({ role: "assistant", content: reply });
			return reply;
		}
		const results: ChatMessage[] = [];
		for (const call of toolCalls) {
			let result: string;
			if (signal?.aborted) {
				result = "Not executed: cancelled by the user";
			} else {
				onToolCall(call.function.name);
				try {
					const parsed: unknown = JSON.parse(call.function.arguments || "{}");
					result = await tools.call(
						call.function.name,
						isRecord(parsed) ? parsed : {},
						signal,
					);
				} catch (error) {
					result = `Error: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			results.push({ role: "tool", tool_call_id: call.id, content: result });
		}
		messages.push(
			{ role: "assistant", content, tool_calls: toolCalls },
			...results,
		);
	}
	if (signal?.aborted) throw new Error("Cancelled");
	throw new Error(`Stopped after ${MAX_STEPS} tool-call rounds`);
}

// ---------------------------------------------------------------------------
// Cluster tools (MCP gateway)
// ---------------------------------------------------------------------------

async function connectTools(
	profile: string | undefined,
	ttlMs: number,
): Promise<ToolRunner> {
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
		// The user login gave no token: the message says what to do.
		const failure = classifyClusterError(error);
		if (failure.details?.userLogin === true) throw failure;
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Cannot connect to the cluster's MCP gateway at ${redactUrl(url, "(redacted URL)")}: ${redactText(message, { knownUrls: [url] })}. Check the profile and that the MCP gateway is enabled (Camunda 8.9+).`,
		);
	}

	async function listTools(signal?: AbortSignal): Promise<OpenAiTool[]> {
		const listed: OpenAiTool[] = [];
		let cursor: string | undefined;
		do {
			const page = await client.listTools(
				cursor ? { cursor } : undefined,
				signal ? { signal } : undefined,
			);
			for (const tool of page.tools) {
				listed.push({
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
		return listed;
	}

	let tools: OpenAiTool[];
	let listedAt: number;
	try {
		tools = await listTools();
		listedAt = Date.now();
	} catch (error) {
		await client.close().catch(() => {});
		throw error;
	}
	const refresh = async (signal?: AbortSignal) => {
		tools = await listTools(signal);
		listedAt = Date.now();
	};

	/** Call once; a possibly stale-tool failure is returned as `{ stale }`. */
	async function callOnce(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ text: string; stale: StaleAction }> {
		let result: Awaited<ReturnType<typeof client.callTool>>;
		try {
			result = await client.callTool(
				{ name, arguments: args },
				undefined,
				signal ? { signal } : undefined,
			);
		} catch (error) {
			const stale = classifyStaleError(error);
			if (stale !== "none") {
				const message = error instanceof Error ? error.message : String(error);
				return { text: `Error: ${message}`, stale };
			}
			throw error;
		}
		const parts = Array.isArray(result.content) ? result.content : [];
		const text = parts
			.map((part: unknown) =>
				isRecord(part) && typeof part.text === "string"
					? part.text
					: JSON.stringify(part),
			)
			.join("\n");
		if (!result.isError) return { text, stale: "none" };
		return { text: `Error: ${text}`, stale: classifyStaleResultText(text) };
	}

	return {
		get tools() {
			return tools;
		},
		async refreshIfStale(signal) {
			if (Date.now() - listedAt >= ttlMs) await refresh(signal);
		},
		async call(name, args, signal) {
			const first = await callOnce(name, args, signal);
			if (first.stale === "none") return first.text;
			// The gateway's tools may have changed since they were listed:
			// list them again (the next LLM request sees the new list). Retry
			// the call once only when it was rejected before the tool ran, so
			// a tool that did run is never executed twice.
			// A failed re-list must never hide the tool's own diagnostic: keep
			// the original error primary and add the refresh failure as a note.
			try {
				await refresh(signal);
			} catch (error) {
				if (signal?.aborted) throw error;
				const message = error instanceof Error ? error.message : String(error);
				return `${first.text}\n(Note: re-listing the gateway's tools also failed: ${message})`;
			}
			if (first.stale === "refresh") return first.text;
			return (await callOnce(name, args, signal)).text;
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
	const json = c8ctl.outputMode === "json";
	if (json && prompt === undefined) {
		throw new Error(
			"interactive chat is not available in JSON output mode; use --prompt",
		);
	}
	const tools = await connectTools(profile, readToolsTtlMs(process.env));
	const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }];
	const onToolCall = (name: string) => {
		process.stderr.write(`  → ${name}\n`);
	};
	try {
		if (prompt !== undefined) {
			messages.push({ role: "user", content: prompt });
			const reply = await answer(config, messages, tools, onToolCall);
			if (json) c8ctl.getLogger().json({ model: config.model, reply });
			else process.stdout.write(`${reply}\n`);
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
		let active: AbortController | undefined;
		rl.on("close", () => {
			closed = true;
		});
		// Ctrl+C cancels the turn in progress (no further LLM request or
		// tool call); at the prompt it ends the session. Piped EOF only
		// closes the interface, so buffered lines are still answered.
		rl.on("SIGINT", () => {
			if (active) active.abort();
			else rl.close();
		});
		try {
			rl.prompt();
			// The async iterator buffers lines that arrive while a reply is
			// pending (piped input), unlike rl.question().
			for await (const line of rl) {
				const text = line.trim();
				if (text === "exit" || text === "quit") break;
				if (text !== "") {
					// On failure keep the completed tool exchanges (their effects
					// on the cluster are real) and record that the turn failed,
					// so the next prompt knows what was already done.
					messages.push({ role: "user", content: text });
					active = new AbortController();
					try {
						const reply = await answer(
							config,
							messages,
							tools,
							onToolCall,
							active.signal,
						);
						process.stdout.write(`c8> ${reply}\n`);
					} catch (error) {
						const message =
							error instanceof Error ? error.message : String(error);
						messages.push({
							role: "assistant",
							content: `(This turn failed: ${message}. Tool calls recorded above were executed.)`,
						});
						process.stderr.write(`Error: ${message}\n`);
					} finally {
						active = undefined;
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
	// The host only warns about unknown flags and drops them, so a mistyped
	// `--dryrun` would let the model run real mutations. Refuse instead.
	if (ctx?.unrecognizedFlags?.length) {
		c8ctl
			.getLogger()
			.error(
				`Unknown flag${ctx.unrecognizedFlags.length === 1 ? "" : "s"} ${ctx.unrecognizedFlags.join(", ")} for 'chat'. Fix or remove the flag before chatting with the cluster.`,
			);
		process.exitCode = 1;
		return;
	}
	// A flag can also hide as the value of a string flag
	// (`--fields --dryrun`), which keeps it out of unrecognizedFlags. The
	// model may run mutations, so refuse those values too.
	if (ctx?.suspiciousFlagValues?.length) {
		c8ctl
			.getLogger()
			.error(
				`Flag-like value${ctx.suspiciousFlagValues.length === 1 ? "" : "s"} ${ctx.suspiciousFlagValues.join(", ")} for 'chat' — a flag is missing its value. Fix the command line before chatting with the cluster.`,
			);
		process.exitCode = 1;
		return;
	}
	if (ctx?.dryRun) {
		c8ctl
			.getLogger()
			.error(
				"chat does not support --dry-run: the model chooses and runs cluster tools, which cannot be previewed",
			);
		process.exitCode = 1;
		return;
	}
	try {
		await runChat(prompt, ctx?.profile);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const logger = c8ctl.getLogger();
		logger.error(
			`Failed to chat: ${message}`,
			logger.mode === "json" && isC8ctlError(error) ? error : undefined,
		);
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
