import { randomUUID } from "node:crypto";
// biome-ignore lint/style/noRestrictedImports: mcp-proxy uses an SDK client for its auth headers only, never for operations (allow-listed in tests/unit/sdk-boundary.test.ts).
import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	StreamableHTTPClientTransport,
	StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
} from "@modelcontextprotocol/sdk/types.js";
import {
	createClient,
	Logger,
	type LogWriter,
	normalizeToError,
	redactUrl,
	redactUrlsInText,
} from "../core/index.ts";
import { defineCommand, getVersion } from "../framework/index.ts";
import {
	createCamundaFetch,
	normalizeRemoteMcpUrl,
	parsePollInterval,
	redactSchemelessAddress,
	redactUrlQueriesInText,
	toolsSignature,
} from "../utils/index.ts";

/** Pending paginated listings tracked at once (oldest are dropped). */
const MAX_PAGED_LISTINGS = 32;

/**
 * Redacts free text: known URLs in any spelling, userinfo, and the query and
 * fragment of every `scheme://` URL, including ones not known in advance.
 */
function redactText(text: string, knownUrls: readonly string[]): string {
	return redactUrlQueriesInText(redactUrlsInText(text, knownUrls));
}

/** The configured URLs whose credentials or query must never be printed. */
function configuredUrls(camundaClient: CamundaClient): string[] {
	const config = camundaClient.getConfig();
	return [config.restAddress, config.oauth?.oauthUrl].filter(
		(url): url is string => typeof url === "string" && url.length > 0,
	);
}

/**
 * Create a clean Error containing only redacted name, message, and stack so
 * unredacted causes or extra properties (such as `ERR_INVALID_URL`'s `input`)
 * are never printed alongside the stack in `--verbose` mode.
 */
function createRedactedError(
	error: Error,
	knownUrls: readonly string[],
): Error {
	const redacted = new Error(redactText(error.message, knownUrls));
	redacted.name = error.name;
	if (error.stack) {
		redacted.stack = redactText(error.stack, knownUrls);
	}
	return redacted;
}

/**
 * Whether `value` is a URL the WHATWG parser accepts with a scheme, in any
 * spelling (`HTTP:/host`, `http:host`, leading spaces), so noncanonical
 * addresses cannot bypass redaction of their query or userinfo.
 */
function looksLikeUrl(value: string): boolean {
	const trimmed = value.trim();
	if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
	// An HTTP(S)-scheme value, or any `scheme:/` value, is a URL even when
	// unparseable (e.g. `http:/bad host`): redactUrl then prints its fallback.
	if (/^(?:https?:|[a-z][a-z0-9+.-]*:\/)/i.test(trimmed)) return true;
	try {
		new URL(trimmed);
		return true;
	} catch {
		return false;
	}
}

/** Whether a log field name denotes an address (`restAddress`, `oauthUrl`, …). */
function isAddressKey(key: string | undefined): boolean {
	return key !== undefined && /address|url|uri|endpoint|host/i.test(key);
}

/**
 * Recursively redact credential- or query-bearing URLs inside SDK transport
 * log events emitted in `--verbose` mode (e.g. `config.hydrated`).
 */
function redactLogValue(
	value: unknown,
	knownUrls: readonly string[],
	key?: string,
): unknown {
	if (typeof value === "string") {
		if (/[@?#]/.test(value) && looksLikeUrl(value)) {
			return redactUrl(value.trim(), "(redacted URL)");
		}
		// A scheme-less address (`host/x?tok=…`, `//u:pw@host`) the URL parser
		// rejects: redact it as an address. A value under an address-like key
		// is an address even when it contains whitespace.
		if (
			/[@?#]/.test(value) &&
			(!/\s/.test(value.trim()) || isAddressKey(key))
		) {
			return redactSchemelessAddress(value);
		}
		return redactText(value, knownUrls);
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactLogValue(item, knownUrls));
	}
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [
				k,
				redactLogValue(v, knownUrls, k),
			]),
		);
	}
	return value;
}

/**
 * MCP Proxy that bridges STDIO (local) to HTTP (remote) with Camunda authentication.
 *
 * Architecture:
 * - Local STDIO: MCP Server receives requests from MCP clients (e.g., Claude Desktop)
 * - Remote HTTP: MCP Client sends requests to remote MCP server via StreamableHTTP transport
 * - Authentication: Custom fetch wrapper injects Camunda auth headers (OAuth or Basic)
 *
 * Flow: MCP Client (STDIO) → Server → Client → StreamableHTTP + CamundaAuth → Remote MCP Server
 */
class McpProxy {
	private camundaClient: CamundaClient;
	private logger: Logger;

	private mcpRemoteUrl: string;

	private client: Client;
	private clientTransport: StreamableHTTPClientTransport;

	private mcpServer: McpServer | null = null;
	private serverTransport: StdioServerTransport | null = null;

	private pollIntervalMs: number;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private polling = false;
	private lastToolsSignature: string | null = null;
	/**
	 * Pending paginated listings, keyed by the proxy continuation token
	 * handed to the local client in place of the remote cursor. Each
	 * listing gets its own token even when two listings share a remote
	 * cursor, so overlapping listings never share or overwrite state.
	 */
	private pagedListings = new Map<
		string,
		{ remoteCursor: string; tools: unknown[] }
	>();

	constructor(
		camundaClient: CamundaClient,
		logger: Logger,
		mcpServerPath: string,
		pollIntervalMs = 0,
	) {
		this.camundaClient = camundaClient;
		this.logger = logger;
		this.pollIntervalMs = pollIntervalMs;

		this.mcpRemoteUrl = normalizeRemoteMcpUrl(
			this.camundaClient.getConfig().restAddress,
			mcpServerPath,
		);

		// Create transport to remote MCP server including custom fetch for Camunda authentication
		this.clientTransport = new StreamableHTTPClientTransport(
			new URL(this.mcpRemoteUrl),
			{
				fetch: createCamundaFetch(this.camundaClient, this.logger),
			},
		);

		// Create MCP client to call remote server
		this.client = new Client(
			{ name: "c8ctl-mcp-proxy", version: getVersion() },
			{ capabilities: {} },
		);
	}

	/**
	 * Create the local STDIO server once the remote is connected, so the
	 * remote's `instructions` (and server name) can be passed on to the
	 * local MCP client.
	 */
	private createLocalServer(): McpServer {
		const remoteInfo = this.client.getServerVersion();
		const instructions = this.client.getInstructions();
		return new McpServer(
			{
				name: remoteInfo?.name
					? `c8ctl-mcp-proxy (${remoteInfo.name})`
					: "c8ctl-mcp-proxy",
				version: getVersion(),
			},
			{
				capabilities: {
					// Only advertise tools; the proxy polls the remote and sends
					// notifications/tools/list_changed itself, because the
					// remote (stateless HTTP) never does.
					tools: { listChanged: this.pollIntervalMs > 0 },
				},
				...(instructions ? { instructions } : {}),
			},
		);
	}

	private knownUrls(): string[] {
		return [this.mcpRemoteUrl, ...configuredUrls(this.camundaClient)];
	}

	private redactText(text: string): string {
		return redactText(text, this.knownUrls());
	}

	private redactError(error: unknown): Error | undefined {
		if (!(error instanceof Error)) return undefined;
		return createRedactedError(error, this.knownUrls());
	}

	/**
	 * Start the proxy server
	 */
	async start(): Promise<void> {
		this.logger.info("Starting MCP proxy...");
		this.logger.info(
			`Connecting to remote MCP server at: ${redactUrl(this.mcpRemoteUrl)}`,
		);

		try {
			// Verify authentication works by getting auth headers
			const authStrategy = this.camundaClient.getConfig().auth.strategy;
			if (authStrategy !== "NONE") {
				this.logger.debug(`Resolving ${authStrategy} authentication...`);
				await this.camundaClient.getAuthHeaders();
				this.logger.debug(
					`${authStrategy} authentication resolved successfully`,
				);
			} else {
				this.logger.info("No authentication configured (auth.strategy=NONE)");
			}

			// Connect client to remote server
			this.logger.debug("Connecting to remote MCP server");
			await this.client.connect(this.clientTransport);
			this.logger.info("Connected to remote MCP server");

			// Create the local server and set up request forwarding handlers
			this.mcpServer = this.createLocalServer();
			this.setupHandlers(this.mcpServer);
			// Poll only once the client finished the initialization
			// handshake, so no list_changed notification precedes it.
			this.mcpServer.server.oninitialized = () => {
				this.startPolling();
			};

			// Create STDIO transport for local server
			this.serverTransport = new StdioServerTransport();

			// Connect server to STDIO transport
			await this.mcpServer.connect(this.serverTransport);
		} catch (error) {
			const rawMessage = error instanceof Error ? error.message : String(error);
			this.logger.error(
				`Failed to start MCP proxy: ${this.redactText(rawMessage)}`,
			);

			if (error instanceof StreamableHTTPError && error.code === 404) {
				this.logger.error(
					"Please verify that the server is running and accessible and that the MCP gateway is enabled.",
				);
			}

			throw error;
		}
	}

	/**
	 * Stop the proxy server
	 */
	async stop(): Promise<void> {
		this.logger.info("Stopping MCP proxy...");

		this.stopPolling();

		try {
			// Close server (internally closes serverTransport)
			await this.mcpServer?.close();

			// Close client (internally closes clientTransport)
			await this.client.close();

			this.logger.debug("MCP proxy stopped");
		} catch (error) {
			const rawMessage = error instanceof Error ? error.message : String(error);
			this.logger.error(
				`Error during shutdown: ${this.redactText(rawMessage)}`,
			);
		}
	}

	/**
	 * Set up request forwarding handlers for tools only (stateless mode)
	 * Forwards requests from STDIO server to remote MCP client
	 */
	private setupHandlers(mcpServer: McpServer): void {
		// Forward tools/list to remote server
		mcpServer.server.setRequestHandler(
			ListToolsRequestSchema,
			async (request) => {
				this.logger.debug("Forwarding tools/list request");
				try {
					// Track what the local client has seen, so polling only
					// notifies about changes after this point. A paginated
					// listing is recorded once its last page was forwarded.
					const cursor = request.params?.cursor;
					const pending = cursor ? this.pagedListings.get(cursor) : undefined;
					// The client only ever holds proxy tokens; an unknown one
					// (evicted or already consumed) must not reach the remote.
					if (cursor && !pending) {
						throw new McpError(
							ErrorCode.InvalidParams,
							"Invalid or expired cursor; restart the tools/list listing",
						);
					}
					const params = pending
						? { ...request.params, cursor: pending.remoteCursor }
						: request.params;
					const result = await this.client.listTools(params);
					this.logger.debug("Received tools/list response");
					// Consume the token only once its page was fetched, so a
					// client may retry a failed continuation.
					if (cursor) this.pagedListings.delete(cursor);
					return this.recordForwardedPage(pending?.tools ?? [], result);
				} catch (error) {
					this.logger.error(
						"Failed to forward tools/list",
						this.redactError(error),
					);
					throw error;
				}
			},
		);

		// Forward tools/call to remote server
		mcpServer.server.setRequestHandler(
			CallToolRequestSchema,
			async (request) => {
				this.logger.debug(`Forwarding tools/call: ${request.params?.name}`);
				try {
					const result = await this.client.callTool(request.params);
					this.logger.debug(
						`Received tools/call response: ${request.params?.name}`,
					);
					return result;
				} catch (error) {
					this.logger.error(
						`Failed to forward tools/call: ${request.params?.name}`,
						this.redactError(error),
					);
					throw error;
				}
			},
		);

		this.logger.debug(
			"Request handlers registered (tools only, stateless mode)",
		);
	}

	/**
	 * Record a forwarded tools/list page of a tracked listing. Its tools
	 * are accumulated along the listing; it becomes the baseline once its
	 * last page was forwarded. A page with a next cursor is returned with
	 * a fresh proxy token in place of the remote cursor.
	 */
	private recordForwardedPage<
		T extends { tools: unknown[]; nextCursor?: string },
	>(previous: unknown[], result: T): T {
		const tools = [...previous, ...result.tools];
		if (!result.nextCursor) {
			this.lastToolsSignature = toolsSignature(tools);
			return result;
		}
		const token = randomUUID();
		this.pagedListings.set(token, { remoteCursor: result.nextCursor, tools });
		while (this.pagedListings.size > MAX_PAGED_LISTINGS) {
			const oldest = this.pagedListings.keys().next().value;
			if (oldest === undefined) break;
			this.pagedListings.delete(oldest);
		}
		return { ...result, nextCursor: token };
	}

	/** Fetch the full remote tool list (following pagination cursors). */
	private async fetchAllTools(): Promise<unknown[]> {
		const tools: unknown[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.client.listTools(cursor ? { cursor } : {});
			tools.push(...page.tools);
			cursor = page.nextCursor;
		} while (cursor);
		return tools;
	}

	/**
	 * Poll the remote tools/list and notify the local client when the tool
	 * set changes (e.g. a process was deployed mid-session).
	 */
	async pollOnce(): Promise<boolean> {
		if (this.polling) return false;
		this.polling = true;
		try {
			const signature = toolsSignature(await this.fetchAllTools());
			if (this.lastToolsSignature === null) {
				this.lastToolsSignature = signature;
				return false;
			}
			if (signature === this.lastToolsSignature) return false;
			this.lastToolsSignature = signature;
			this.logger.debug("Remote tool list changed; notifying client");
			await this.mcpServer?.server.sendToolListChanged();
			return true;
		} catch (error) {
			const rawMessage = error instanceof Error ? error.message : String(error);
			this.logger.debug(
				`tools/list poll failed: ${this.redactText(rawMessage)}`,
			);
			return false;
		} finally {
			this.polling = false;
		}
	}

	private startPolling(): void {
		if (this.pollIntervalMs <= 0 || this.pollTimer) return;
		this.logger.debug(
			`Polling remote tools/list every ${this.pollIntervalMs / 1000}s`,
		);
		void this.pollOnce();
		this.pollTimer = setInterval(() => {
			void this.pollOnce();
		}, this.pollIntervalMs);
		this.pollTimer.unref?.();
	}

	private stopPolling(): void {
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = null;
	}
}

// ─── defineCommand ───────────────────────────────────────────────────────────

/**
 * Run an STDIO ↔ remote-HTTP MCP proxy with Camunda authentication.
 *
 * Long-running: stays alive until SIGINT/SIGTERM, then stops the proxy
 * and resolves so the framework returns naturally with `{ kind: "never" }`.
 */
export const mcpProxyCommand = defineCommand(
	"mcp-proxy",
	"",
	async (ctx, flags) => {
		const allPositionals = ctx.resource
			? [ctx.resource, ...ctx.positionals]
			: ctx.positionals;

		const stderrLogWriter: LogWriter = {
			log(...data: unknown[]): void {
				console.error(...data);
			},
			error(...data: unknown[]): void {
				console.error(...data);
			},
		};

		const logger = new Logger(stderrLogWriter);
		const mcpServerPath = allPositionals[0] ?? "/mcp/cluster";

		let proxy: McpProxy | null = null;
		const knownUrls: string[] = [];
		try {
			// Client creation resolves the cluster config (and validates
			// CAMUNDA_AUTH_STRATEGY), so it must sit inside this try: a config
			// error escaping to the framework would print hints to stdout and
			// corrupt the MCP protocol channel.
			const camundaClient = createClient(ctx.profile, {
				log: {
					transport: (evt) => {
						logger.json(redactLogValue(evt, knownUrls));
					},
				},
			});
			knownUrls.push(...configuredUrls(camundaClient));
			const restAddress = camundaClient.getConfig().restAddress;
			if (restAddress) {
				knownUrls.push(normalizeRemoteMcpUrl(restAddress, mcpServerPath));
			}
			const pollIntervalMs = parsePollInterval(flags["poll-interval"]);
			proxy = new McpProxy(
				camundaClient,
				logger,
				mcpServerPath,
				pollIntervalMs,
			);
			await proxy.start();

			// Block until a shutdown signal is received, then stop the proxy
			// and resolve so the handler returns. The framework treats this as
			// `{ kind: "never" }` and the process exits naturally.
			await new Promise<void>((resolve) => {
				const shutdown = (signal: string): void => {
					logger.info(`Received ${signal}, shutting down gracefully...`);
					const stop = proxy ? proxy.stop().catch(() => {}) : Promise.resolve();
					void stop.then(() => resolve());
				};
				process.once("SIGINT", () => shutdown("SIGINT"));
				process.once("SIGTERM", () => shutdown("SIGTERM"));
				// Publish readiness only after graceful-shutdown signals are registered.
				logger.info("MCP proxy started successfully");
			});
		} catch (error) {
			const normalizedError = createRedactedError(
				normalizeToError(error, "MCP proxy failed"),
				knownUrls,
			);

			if (proxy) await proxy.stop().catch(() => {});

			// In verbose mode users want the full stack trace, so re-throw and
			// let Node print it to stderr. The framework's default error handler
			// short-circuits to a plain rethrow when verbose is set
			// (see src/errors.ts), so no stdout hint is emitted in that path.
			if (ctx.verbose) {
				throw normalizedError;
			}

			// MCP-proxy uses STDIO for protocol; we must NOT let the framework's
			// default error handler write hints to stdout (that would corrupt
			// the MCP stream for any remaining client read). Log to stderr via
			// our stderr-backed logger and surface failure through the exit
			// code instead of re-throwing into `handleCommandError`.
			process.exitCode = 1;
			logger.error(`mcp-proxy failed: ${normalizedError.message}`);
		}

		return { kind: "never" };
	},
);
