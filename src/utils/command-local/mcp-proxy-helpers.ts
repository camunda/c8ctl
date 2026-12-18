/**
 * Pure helpers extracted from `src/commands/mcp-proxy.ts` so tests can
 * import them without violating the test→commands import boundary
 * (#291). The handler itself remains in `src/commands/mcp-proxy.ts`.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import {
	clientFetchOf,
	isRecord,
	type Logger,
	redactUrl,
} from "../../core/index.ts";

/**
 * Creates a custom fetch function that injects Camunda authentication headers
 * and handles token refresh on 401 errors.
 *
 * @param camundaClient - The Camunda client instance for auth
 * @param timeout - Request timeout in milliseconds (default: 60000)
 * @returns Custom fetch function compatible with MCP SDK transport
 */
export function createCamundaFetch(
	camundaClient: CamundaClient,
	logger: Logger,
	timeout: number = 60000,
): typeof fetch {
	// Send through the client's own fetch when c8ctl gave it one, so a
	// profile's saved custom headers (e.g. X-Api-Key for a gateway) and its
	// exactBaseUrl handling apply to MCP requests as they do to the SDK's.
	const send: typeof fetch = (i, init) =>
		(clientFetchOf(camundaClient) ?? fetch)(i, init);
	return async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		// Get fresh auth headers from orchestration-cluster-api
		const authHeaders = await camundaClient.getAuthHeaders();

		// Merge with existing headers
		const headers = new Headers(init?.headers);
		Object.entries(authHeaders).forEach(([key, value]) => {
			headers.set(key, value);
		});

		// Create timeout abort controller
		const timeoutController = new AbortController();
		const timeoutId = setTimeout(() => timeoutController.abort(), timeout);

		try {
			// Merge abort signals (SDK's signal + timeout signal)
			const signal = init?.signal
				? AbortSignal.any([init.signal, timeoutController.signal])
				: timeoutController.signal;

			// Make the request with merged headers
			const response = await send(input, { ...init, headers, signal });

			// Handle 401 with token refresh and retry
			if (response.status === 401) {
				clearTimeout(timeoutId);

				logger.info(
					"Received 401 (Unauthorized) response, attempting token refresh and retrying",
				);

				// Force token refresh and rebuild headers
				await camundaClient.forceAuthRefresh();
				const freshHeaders = await camundaClient.getAuthHeaders();
				const retryHeaders = new Headers(init?.headers);
				Object.entries(freshHeaders).forEach(([key, value]) => {
					retryHeaders.set(key, value);
				});

				// Retry with fresh token and timeout
				const retryTimeoutController = new AbortController();
				const retryTimeoutId = setTimeout(
					() => retryTimeoutController.abort(),
					timeout,
				);

				try {
					const retrySignal = init?.signal
						? AbortSignal.any([init.signal, retryTimeoutController.signal])
						: retryTimeoutController.signal;

					return await send(input, {
						...init,
						headers: retryHeaders,
						signal: retrySignal,
					});
				} finally {
					clearTimeout(retryTimeoutId);
				}
			}

			clearTimeout(timeoutId);
			return response;
		} catch (error) {
			clearTimeout(timeoutId);

			// Convert AbortError to more descriptive timeout error
			if (error instanceof Error && error.name === "AbortError") {
				throw new Error(`Request timeout after ${timeout}ms`);
			}

			// Walk the cause chain to handle both Node 22 (shallow) and Node 24 (deeper nesting)
			let cause: unknown = error instanceof Error ? error.cause : undefined;
			while (cause != null) {
				if (isRecord(cause) && cause.code === "ECONNREFUSED") {
					const rawUrl =
						typeof input === "string"
							? input
							: input instanceof Request
								? input.url
								: input.toString();
					const url = redactUrl(rawUrl);
					throw new Error(
						`Connection refused: Unable to connect to ${url}. Please verify the server is running and accessible.`,
					);
				}
				cause = isRecord(cause) ? cause.cause : undefined;
			}

			throw error;
		}
	};
}

/**
 * Normalize remote MCP URL to ensure it points to the MCP endpoint (assuming it ends with /mcp/cluster).
 * - If URL has no path or just "/", append "/mcp/cluster"
 * - If URL ends with "/v2" or "/v2/", replace with "/mcp/cluster"
 */
export function normalizeRemoteMcpUrl(
	url: string,
	mcpServerPath: string,
): string {
	try {
		const urlObj = new URL(url);

		// If path is empty or just "/", append MCP server path
		if (urlObj.pathname === "" || urlObj.pathname === "/") {
			urlObj.pathname = mcpServerPath;
			return urlObj.toString();
		}

		// If path ends with "/v2" (with or without trailing slash), replace with MCP server path
		if (urlObj.pathname.match(/\/v2\/?$/)) {
			urlObj.pathname = urlObj.pathname.replace(/\/v2\/?$/, mcpServerPath);
			return urlObj.toString();
		}

		// Already ends with MCP server path or has custom path - keep as is
		return url;
	} catch (_e) {
		return url;
	}
}

/** Default interval (seconds) between remote `tools/list` polls in mcp-proxy. */
export const DEFAULT_MCP_POLL_INTERVAL_SECONDS = 15;

/** Largest delay Node's timers accept (2^31 - 1 ms); larger values fall back to 1 ms. */
export const MAX_MCP_POLL_INTERVAL_MS = 2_147_483_647;

/**
 * Parse the `--poll-interval` flag (seconds) for mcp-proxy.
 * `undefined` → default; `0` disables polling. Throws on invalid input.
 * Returns the interval in milliseconds (0 = disabled).
 */
export function parsePollInterval(value: string | undefined): number {
	if (value === undefined || value === "") {
		return DEFAULT_MCP_POLL_INTERVAL_SECONDS * 1000;
	}
	const trimmed = value.trim();
	if (!/^\d+(\.\d+)?$/.test(trimmed)) {
		throw new Error(
			`Invalid --poll-interval '${value}': expected a non-negative number of seconds (0 disables polling)`,
		);
	}
	const ms = Math.round(Number(trimmed) * 1000);
	if (!Number.isFinite(ms) || ms > MAX_MCP_POLL_INTERVAL_MS) {
		throw new Error(
			`Invalid --poll-interval '${value}': must be at most ${MAX_MCP_POLL_INTERVAL_MS / 1000} seconds`,
		);
	}
	// A nonzero value that rounds to 0 ms must not silently disable polling.
	if (ms === 0 && Number(trimmed) > 0) return 1;
	return ms;
}

/**
 * Build a stable signature of a `tools/list` result (tool names and schemas),
 * so the proxy can detect when the remote tool set changed.
 */
export function toolsSignature(tools: readonly unknown[]): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (isRecord(value)) {
			return Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((k) => [k, canonical(value[k])]),
			);
		}
		return value;
	};
	const entries = tools.map((t) => JSON.stringify(canonical(t)));
	entries.sort();
	return JSON.stringify(entries);
}

/**
 * Redacts a single address-like value that has no scheme (`host/x?tok=…`,
 * `[::1]:80/x#tok=…`, `//u:pw@host/x`), which the WHATWG parser rejects
 * and the scheme-keyed redactors miss. Fails closed: everything from the
 * first `?` or `#` is masked, and everything before the last `@` that
 * precedes it. When an `@` follows the first `?` or `#`, the userinfo and
 * query boundary is ambiguous (`//u:pw?x@host` may hide a password before
 * the `?`), so the whole value is masked. Whitespace inside the value does
 * not stop either mask. Linear time.
 */
export function redactSchemelessAddress(value: string): string {
	const trimmed = value.trim();
	const q = trimmed.search(/[?#]/);
	if (q !== -1 && trimmed.indexOf("@", q) !== -1) return "<redacted>";
	let rest = q === -1 ? trimmed : trimmed.slice(0, q);
	let prefix = "";
	const at = rest.lastIndexOf("@");
	if (at !== -1) {
		prefix = rest.startsWith("//") ? "//***@" : "***@";
		rest = rest.slice(at + 1);
	}
	return `${prefix}${rest}${q === -1 ? "" : "?<redacted>"}`;
}

/**
 * Masks the query and fragment of every `scheme://` URL in free text (up to
 * the next whitespace), so a URL c8ctl did not know about in advance (e.g.
 * an OAuth token URL quoted by an SDK error) cannot print its query values.
 * A single forward scan: linear time.
 */
export function redactUrlQueriesInText(text: string): string {
	let out = "";
	let copied = 0;
	let from = 0;
	for (;;) {
		const sep = text.indexOf("://", from);
		if (sep === -1) break;
		let end = sep + 3;
		let query = -1;
		while (end < text.length && !/\s/.test(text.charAt(end))) {
			const c = text.charAt(end);
			if (query === -1 && (c === "?" || c === "#")) query = end;
			end++;
		}
		if (query !== -1) {
			out += `${text.slice(copied, query)}?<redacted>`;
			copied = end;
		}
		from = end;
	}
	return out + text.slice(copied);
}
