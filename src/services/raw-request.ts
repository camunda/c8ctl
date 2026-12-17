/**
 * The raw HTTP transport: send any request to any REST API, without an SDK.
 *
 * Generated services send through an SDK client when the SDK knows the
 * operation. An operation the installed SDK does not know — an operation of
 * a runtime extension (`c8ctl extension add`), or of a catalogue refreshed
 * after release — goes through `rawRequest` instead. It keeps the services
 * contract: failures are `C8ctlError`s with the same codes as SDK calls
 * (`connection-failed`, `unauthorized`, `forbidden`, `not-found`,
 * `request-rejected`, …), `ctx.signal` cancels the request, `ctx.fetch`
 * replaces the transport, and `rawRequestPreview` is the request
 * `--dry-run` shows, built by the same code that sends it.
 *
 * Authentication comes from `input.auth`, a resolved connection, and from
 * nothing else: the environment is never read.
 */

import {
	authHeadersForConfig,
	type C8ctlContext,
	C8ctlError,
	type ClusterConfig,
	callCluster,
	effectiveAuthStrategy,
	isRecord,
	throwIfCancelled,
} from "../core/index.ts";

/** Query parameter names whose values are treated as secrets in messages. */
const SECRET_PARAM =
	/(token|secret|passw(or)?d|pwd|key|auth|sig(nature)?|credential|session|code)/i;

/**
 * `name` with its percent-escapes decoded, as a server sees it (`%74oken`
 * is `token`). Never throws on a malformed escape, and decodes a few times
 * so a double-encoded name does not slip through either.
 */
function decodeParamName(name: string): string {
	let decoded = name;
	for (let pass = 0; pass < 4 && decoded.includes("%"); pass++) {
		const next = decoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
		if (next === decoded) break;
		decoded = next;
	}
	return decoded;
}

/**
 * `text` with the value of every secret-looking query parameter masked. In
 * free text a value ends at whitespace (prose follows a URL); in a single URL
 * value (`singleUrl`) whitespace is part of the value, so `auth=Bearer x`
 * masks `Bearer x` whole.
 */
function redactSecretParams(text: string, singleUrl = false): string {
	return text.replace(
		singleUrl
			? /([?&;]([^=?&;#]*)=)([^&;#]*)/g
			: /([?&;]([^=?&;#\s]*)=)([^&;#\s]*)/g,
		(match, prefix: string, name: string) =>
			SECRET_PARAM.test(decodeParamName(name)) ? `${prefix}***` : match,
	);
}

/**
 * `url` with any userinfo (`user:pass@`) and secret-looking query
 * parameters replaced by `***`, safe to show in an error, log or verbose
 * output. A well-formed URL is parsed with the WHATWG URL API and its
 * userinfo stripped before it is formatted. A value that does not parse,
 * or whose `@` sits outside the parsed authority (a password containing
 * `/`, `?` or `#`, which the parser would read as a path), is redacted
 * textually by `redactUrls` instead, so it fails closed.
 */
export function redactUrl(url: string): string {
	try {
		const parsed = new URL(url);
		const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]*)/i.exec(url);
		const at = url.lastIndexOf("@");
		if (
			authority !== null &&
			!/\s/.test(url) &&
			(at === -1 || at < authority[0].length)
		) {
			if (parsed.username || parsed.password) {
				parsed.username = "***";
				parsed.password = "";
			}
			return redactSecretParams(parsed.toString());
		}
	} catch {
		// Not a URL: redact it as text below.
	}
	// A single value, not free text: fail closed and mask everything from
	// the start of the authority to its last `@`, so a password containing
	// `/`, `?`, `#`, whitespace or quotes cannot survive; the host is kept.
	// Secret parameters are masked first, on the original value, so an `@`
	// inside a secret's value cannot hide its `token=` name from detection.
	const masked = redactSecretParams(url, true);
	const at = masked.lastIndexOf("@");
	if (at === -1) return redactUrls(masked);
	// Only an anchored `scheme://` starts the authority: a `//` inside a
	// password is not a delimiter, so otherwise mask from the start.
	const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(masked);
	const start =
		scheme !== null && scheme[0].length <= at ? scheme[0].length : 0;
	return at === start
		? masked
		: `${masked.slice(0, start)}***${masked.slice(at)}`;
}

/** A URL's scheme and `//`, bounded so a long scheme-like run scans in linear time. */
const URL_START = /[a-z][a-z0-9+.-]{0,31}:\/\//gi;

/**
 * `text` with the userinfo of every URL masked, also when the URL is
 * wrapped in or contains quotes, semicolons or whitespace: everything from
 * the start of each authority to the last `@` before the authority ends (its
 * first `/`, `?`, `#`, line break or next `scheme://`) is masked. The host
 * and the text around the URL are kept. Whitespace ends the authority unless
 * a `:` userinfo separator not followed by a port came before it, so prose
 * after a URL (`https://host:8080 failed; ops@corp.com`) is kept. Text with
 * no `scheme://` is left alone: an email in free text is not a URL. A
 * linear scan, not a backtracking regex.
 */
function redactUserinfoInText(text: string): string {
	const starts = [...text.matchAll(URL_START)].map((m) => ({
		start: m.index + m[0].length,
		matchAt: m.index,
	}));
	let out = "";
	let from = 0;
	for (let i = 0; i < starts.length; i++) {
		const { start } = starts[i];
		if (start < from) continue;
		const limit = i + 1 < starts.length ? starts[i + 1].matchAt : text.length;
		const end = authorityEnd(text, start, limit);
		const at = text.slice(start, end).lastIndexOf("@");
		if (at <= 0) continue;
		out += `${text.slice(from, start)}***`;
		from = start + at;
	}
	return out + text.slice(from);
}

/** The index where the authority starting at `start` ends, at most `limit`. */
function authorityEnd(text: string, start: number, limit: number): number {
	let end = start;
	let userinfo = false;
	while (end < limit) {
		const c = text.charAt(end);
		if ("/?#\r\n".includes(c)) break;
		if (/\s/.test(c) && !userinfo) break;
		if (c === ":") {
			let j = end + 1;
			while (j < limit && /[0-9]/.test(text.charAt(j))) j++;
			const next = text.charAt(j);
			// `:` then a port and a boundary is a port, not a password.
			userinfo = !(j > end + 1 && (j >= limit || /[\s/?#;,'")\]]/.test(next)));
		}
		end++;
	}
	return end;
}

/**
 * Every URL in `text` (an error message, a list of endpoints, a redirect
 * `Location`) with its userinfo and secret-looking query parameters masked.
 */
export function redactUrls(text: string): string {
	return redactSecretParams(redactUserinfoInText(text));
}

/** A query parameter value; an array repeats the parameter. */
export type RawQueryValue = string | number | boolean | readonly string[];

export interface RawRequestInput {
	/** HTTP method, e.g. `GET`. */
	method: string;
	/** The absolute URL of the operation, without the query string. */
	url: string;
	/** Query parameters; `undefined` values are left out. */
	query?: Readonly<Record<string, RawQueryValue | undefined>>;
	/**
	 * The request body: sent as JSON, except a `FormData` (multipart), a
	 * `Blob`/`Uint8Array` (binary) or a string (sent as is).
	 */
	body?: unknown;
	/** Extra request headers (applied after authentication). */
	headers?: Readonly<Record<string, string>>;
	/**
	 * Authenticate as this connection: its auth strategy (OAuth client
	 * credentials, basic, none) and custom headers. Its `baseUrl` is not
	 * used. Default: no authentication.
	 */
	auth?: ClusterConfig;
	/**
	 * The request carries credentials that `headers` and `auth` do not show
	 * (e.g. a client fetch that injects an API key or bearer token), so it
	 * must not follow a redirect either. Default: only when `auth` or a
	 * header other than a content-negotiation or caching header (such as
	 * `accept` or `if-none-match`) is given.
	 */
	credentialed?: boolean;
	/** The largest response body accepted, in bytes. Default: no limit. */
	maxResponseBytes?: number;
	/**
	 * Attempts for a request that failed to connect or got a 429 or 5xx.
	 * Only `GET` and `HEAD` are retried. Default: 1 (no retry).
	 */
	attempts?: number;
	/**
	 * Follow redirects one hop at a time and refuse any hop from https to
	 * http before it is requested (only for requests without credentials,
	 * which never follow a redirect). Default: false.
	 */
	refuseDowngradeRedirects?: boolean;
	/** The `field` a refused redirect hop's error names (e.g. `spec`). */
	redirectErrorField?: string;
}

/** The redirect statuses fetch follows (Fetch standard, "redirect status"). */
const FOLLOWED_REDIRECTS: ReadonlySet<number> = new Set([
	301, 302, 303, 307, 308,
]);
/** The most redirect hops followed when they are followed one at a time. */
const MAX_REDIRECTS = 20;

/** A request as `--dry-run` shows it. */
export interface RawRequestPreview {
	method: string;
	url: string;
	body?: unknown;
}

/** A response as `rawResponse` returns it. */
export interface RawResponse {
	status: number;
	/** Response headers, by lowercase name. */
	headers: Record<string, string>;
	/** The response body (empty for 204 and 304). */
	bytes: Uint8Array;
	/** The URL that answered, after any redirect it followed. */
	url: string;
}

/**
 * Request headers that never carry credentials: a request whose only extra
 * headers are these may follow a redirect.
 */
const NON_CREDENTIAL_HEADERS = new Set([
	"accept",
	"accept-language",
	"cache-control",
	"content-type",
	"if-match",
	"if-modified-since",
	"if-none-match",
	"if-unmodified-since",
	"user-agent",
]);

/** An HTTP error response, shaped so `classifyClusterError` reads it. */
class HttpError extends Error {
	readonly status: number;
	readonly title: string;
	readonly detail?: string;
	readonly type?: string;
	constructor(
		status: number,
		statusText: string,
		text: string,
		problem: Record<string, unknown> | undefined,
	) {
		const title =
			typeof problem?.title === "string" ? problem.title : statusText;
		const detail =
			typeof problem?.detail === "string" ? problem.detail : undefined;
		const shown = detail ?? text.slice(0, 500);
		super(
			`API request failed: ${status} ${statusText}${shown ? ` — ${shown}` : ""}`,
		);
		this.name = "HttpError";
		this.status = status;
		this.title = title;
		if (detail !== undefined) this.detail = detail;
		if (typeof problem?.type === "string") this.type = problem.type;
	}
}

function invalid(message: string, field: string): C8ctlError {
	return new C8ctlError("invalid-input", message, { field });
}

/** The full URL of `input`: its URL plus the query string. */
export function rawRequestUrl(
	input: Pick<RawRequestInput, "url" | "query">,
): string {
	let url: URL;
	try {
		url = new URL(input.url);
	} catch {
		throw invalid(`Not an absolute URL: ${redactUrl(input.url)}`, "url");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw invalid(`Not an http(s) URL: ${redactUrl(input.url)}`, "url");
	}
	for (const [name, value] of Object.entries(input.query ?? {})) {
		if (value === undefined) continue;
		for (const v of Array.isArray(value) ? value : [value]) {
			url.searchParams.append(name, String(v));
		}
	}
	return url.toString();
}

/** The request `rawRequest` sends for `input`. */
export function rawRequestPreview(input: RawRequestInput): RawRequestPreview {
	return {
		method: input.method.toUpperCase(),
		url: rawRequestUrl(input),
		...(input.body !== undefined && { body: input.body }),
	};
}

function isBinaryBody(body: unknown): body is Blob | Uint8Array {
	return body instanceof Uint8Array || body instanceof Blob;
}

function encodeBody(body: unknown): {
	body?: string | Blob | FormData;
	contentType?: string;
} {
	if (body === undefined) return {};
	if (body instanceof FormData) return { body };
	if (body instanceof Uint8Array) {
		return { body: new Blob([body]), contentType: "application/octet-stream" };
	}
	if (body instanceof Blob) {
		return { body, contentType: body.type || "application/octet-stream" };
	}
	if (typeof body === "string") return { body, contentType: "text/plain" };
	return { body: JSON.stringify(body), contentType: "application/json" };
}

function setHeader(headers: Headers, name: string, value: string) {
	headers.set(name, value);
}

async function readLimited(
	res: Response,
	maxBytes: number | undefined,
): Promise<Uint8Array> {
	const declared = Number(res.headers.get("content-length"));
	if (maxBytes !== undefined && declared > maxBytes) {
		await res.body?.cancel();
		throw new C8ctlError(
			"response-too-large",
			`The response is larger than ${maxBytes} bytes.`,
		);
	}
	if (!res.body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of res.body) {
		size += chunk.byteLength;
		if (maxBytes !== undefined && size > maxBytes) {
			throw new C8ctlError(
				"response-too-large",
				`The response is larger than ${maxBytes} bytes.`,
			);
		}
		chunks.push(chunk);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

function problemBody(
	text: string,
	contentType: string,
): Record<string, unknown> | undefined {
	if (!/json/i.test(contentType)) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function retryable(error: unknown): boolean {
	if (error instanceof HttpError) {
		return error.status === 429 || error.status >= 500;
	}
	return !(error instanceof C8ctlError);
}

async function sendOnce(
	input: RawRequestInput,
	url: string,
	ctx: C8ctlContext,
	signal: AbortSignal | undefined,
): Promise<RawResponse> {
	const fetchImpl = ctx.fetch ?? ((i, init) => fetch(i, init));
	const headers = new Headers();
	const { body, contentType } = encodeBody(input.body);
	if (contentType) setHeader(headers, "content-type", contentType);
	headers.set("accept", "application/json, */*;q=0.8");
	if (input.auth && effectiveAuthStrategy(input.auth) !== "NONE") {
		const auth = await authHeadersForConfig(input.auth, fetchImpl, signal);
		for (const [name, value] of Object.entries(auth)) {
			// The auth helper sets a JSON content type for its own callers.
			if (name.toLowerCase() === "content-type") continue;
			headers.set(name, value);
		}
		// …but a Content-Type the profile configures explicitly still wins,
		// whatever the authentication strategy.
		for (const [name, value] of Object.entries(input.auth.headers ?? {})) {
			if (name.toLowerCase() === "content-type") headers.set(name, value);
		}
	} else if (input.auth?.headers) {
		for (const [name, value] of Object.entries(input.auth.headers)) {
			headers.set(name, value);
		}
	}
	for (const [name, value] of Object.entries(input.headers ?? {})) {
		headers.set(name, value);
	}
	// Credentials must never follow a redirect to another origin, so a
	// request that carries any (profile auth or caller-supplied headers such
	// as X-API-Key) is not redirected automatically. Content-negotiation and
	// caching headers (Accept, If-None-Match, …) are not credentials.
	const credentialed =
		input.credentialed === true ||
		input.auth !== undefined ||
		Object.keys(input.headers ?? {}).some(
			(name) => !NON_CREDENTIAL_HEADERS.has(name.toLowerCase()),
		);
	const manual = credentialed || input.refuseDowngradeRedirects === true;
	let method = input.method.toUpperCase();
	let sendBody = body;
	const send = (target: string) =>
		fetchImpl(target, {
			method,
			headers,
			...(manual && { redirect: "manual" as const }),
			...(sendBody !== undefined && { body: sendBody }),
			...(signal && { signal }),
		});
	let current = url;
	let res = await send(current);
	if (!credentialed && input.refuseDowngradeRedirects === true) {
		const redirectField =
			input.redirectErrorField !== undefined
				? { field: input.redirectErrorField }
				: undefined;
		for (let hops = 0; ; hops++) {
			const location = res.headers.get("location");
			// Follow only the statuses fetch follows; any other 3xx (300,
			// 305, 306, …) is the final response, as it would be in fetch.
			if (!FOLLOWED_REDIRECTS.has(res.status)) {
				break;
			}
			// Release the redirect's connection before any check can throw.
			await res.body?.cancel();
			if (!location || hops >= MAX_REDIRECTS) {
				throw new C8ctlError(
					"request-rejected",
					`The server redirected the request from ${redactUrl(current)} ${location ? `more than ${MAX_REDIRECTS} times` : "without a Location header"}.`,
					redirectField,
				);
			}
			let next: string;
			try {
				next = new URL(location, current).toString();
			} catch {
				throw new C8ctlError(
					"request-rejected",
					`${redactUrl(current)} redirected to an invalid URL (${redactUrl(location)}).`,
					redirectField,
				);
			}
			const nextProtocol = new URL(next).protocol;
			// Fetch rejects a redirect to any scheme other than http(s)
			// (data:, file:, blob:, …); following it manually must too.
			if (nextProtocol !== "http:" && nextProtocol !== "https:") {
				throw new C8ctlError(
					"request-rejected",
					`${redactUrl(current)} redirected to ${redactUrl(next)}; c8ctl follows redirects only to http or https URLs.`,
					redirectField,
				);
			}
			if (
				new URL(current).protocol === "https:" &&
				new URL(next).protocol !== "https:"
			) {
				throw new C8ctlError(
					"request-rejected",
					`${redactUrl(current)} redirected to ${redactUrl(next)}; c8ctl does not follow a redirect from https to http.`,
					redirectField,
				);
			}
			// Fetch's redirect rules: 303 (except HEAD), and 301/302 for a
			// POST, continue as a GET without a body; 307/308 keep both.
			if (
				(res.status === 303 && method !== "HEAD") ||
				((res.status === 301 || res.status === 302) && method === "POST")
			) {
				method = "GET";
				sendBody = undefined;
				headers.delete("content-type");
			}
			current = next;
			res = await send(current);
		}
	}
	const bytes = await readLimited(res, input.maxResponseBytes);
	const responseHeaders: Record<string, string> = {};
	res.headers.forEach((value, name) => {
		responseHeaders[name.toLowerCase()] = value;
	});
	if (
		credentialed &&
		(res.type === "opaqueredirect" ||
			(res.status >= 300 && res.status < 400 && res.status !== 304))
	) {
		throw new C8ctlError(
			"request-rejected",
			`The server redirected the request (${res.status || "redirect"}${res.headers.get("location") ? ` to ${redactUrl(res.headers.get("location") ?? "")}` : ""}); c8ctl does not follow redirects for requests that carry credentials. Use the final URL instead.`,
		);
	}
	if (!res.ok && res.status !== 304) {
		const text = new TextDecoder().decode(bytes);
		throw new HttpError(
			res.status,
			res.statusText,
			text,
			problemBody(text, res.headers.get("content-type") ?? ""),
		);
	}
	return {
		status: res.status,
		headers: responseHeaders,
		bytes,
		url: res.url || current,
	};
}

/**
 * Send `input` and return the raw response (a 304 is a response, not an
 * error).
 *
 * @throws {C8ctlError} `invalid-input` for a bad URL; `connection-failed`,
 *   `unauthorized`, `forbidden`, `not-found`, `response-too-large`,
 *   `request-rejected` or `unknown` for a failed request; `cancelled`.
 */
export async function rawResponse(
	input: RawRequestInput,
	ctx: C8ctlContext = {},
): Promise<RawResponse> {
	const url = rawRequestUrl(input);
	if (isBinaryBody(input.body) && input.method.toUpperCase() === "GET") {
		throw invalid("A GET request cannot have a body", "body");
	}
	throwIfCancelled(ctx);
	const method = input.method.toUpperCase();
	const attempts =
		method === "GET" || method === "HEAD"
			? Math.max(1, input.attempts ?? 1)
			: 1;
	try {
		return await callCluster(async (signal) => {
			for (let attempt = 1; ; attempt++) {
				try {
					return await sendOnce(input, url, ctx, signal);
				} catch (error) {
					if (attempt >= attempts || signal?.aborted || !retryable(error)) {
						throw error;
					}
					await new Promise((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
				}
			}
		}, ctx);
	} catch (error) {
		// Name the server: "fetch failed" alone does not say which one.
		if (error instanceof C8ctlError && error.code === "connection-failed") {
			throw new C8ctlError(
				"connection-failed",
				`Cannot reach ${new URL(url).origin}: ${error.message}`,
				{ cause: error },
			);
		}
		throw error;
	}
}

/**
 * Send `input` and return the parsed response body: JSON for a JSON
 * response, a string for a text response, the bytes otherwise, and
 * `undefined` for an empty body.
 *
 * @throws {C8ctlError} as `rawResponse`.
 */
export async function rawRequest(
	input: RawRequestInput,
	ctx: C8ctlContext = {},
): Promise<unknown> {
	const res = await rawResponse(input, ctx);
	if (res.bytes.byteLength === 0) return undefined;
	const type = res.headers["content-type"] ?? "";
	if (/json/i.test(type)) {
		const text = new TextDecoder().decode(res.bytes);
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}
	if (/^text\/|xml|yaml/i.test(type)) {
		return new TextDecoder().decode(res.bytes);
	}
	return res.bytes;
}
