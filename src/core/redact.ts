// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching control characters is part of making text safe to print.
/**
 * Credential redaction: the one module that decides what of a URL, a
 * message or an error may be printed, logged or handed to a host.
 *
 * Every caller in c8ctl goes through it (guarded by
 * `tests/unit/redact-boundary.test.ts`), and every input kind has exactly
 * one rule:
 *
 * 1. **A known URL value** (a profile or extension base URL, an OAuth URL,
 *    a request URL, a redirect `Location`): parsed with the WHATWG `URL`
 *    API, its userinfo dropped and its query masked (`redactUrl`,
 *    `redactRequestUrl`). A value the parser would misread (a password with
 *    `/`, `@` or whitespace, a scheme-less `user:pw@host`) fails closed.
 * 2. **Free text** (messages, stack traces, rendered problems, log lines):
 *    one linear tokenizer (`redactText`). It is conservative by design:
 *    everything that *could* be userinfo is masked, i.e. from a URL's
 *    authority start to the last `@` before the authority ends. Before a
 *    `/`, `?`, `#` or `\` the authority does not end at whitespace (a
 *    password may contain a space: `https://alice:123 456@host`); it ends at
 *    a line break or the next `scheme://`. So prose such as
 *    `https://host failed, mail ops@example.com` loses the text between
 *    the host and the `@`: we prefer over-masking to leaking. A scheme-less
 *    `user:pw@host` in free text is left alone (it reads as an e-mail
 *    address); a single value is redacted by rule 1 instead.
 * 3. **Errors and their causes** (`redactError`): never walked as arbitrary
 *    objects. An error is copied through an allow-list (`name`, `message`,
 *    `stack`, `code`, `status`, the RFC 9457 problem fields, `cause` and an
 *    aggregate's `errors`, recursively, with depth and size caps), every
 *    string through rule 2. Everything else is dropped.
 *
 * Terminal control sequences are stripped BEFORE any rule runs: the WHATWG
 * parser percent-encodes ESC (`%1B`), after which a sequence can no longer
 * be recognised and its payload would reach the terminal; an escape inside
 * userinfo could also split it so a pattern misses it.
 *
 * Every function runs in linear time in the length of its input (#1513):
 * no backtracking regex rescans a run of `.`, `-` or `password=`.
 */

import type { ProblemDetail } from "./c8ctl-error.ts";

// ─── Terminal text ──────────────────────────────────────────────────────────

/**
 * Make untrusted text (an extension's OpenAPI spec, a plugin's help, an
 * error message) safe to print to a terminal.
 *
 * Removes ANSI/VT escape sequences (CSI such as colours and cursor moves, OSC
 * such as window title or clipboard writes, DCS/SOS/PM/APC strings, and
 * two-byte ESC sequences), then every remaining C0 control character except
 * tab and newline, DEL, and C1 control characters (U+0080–U+009F). A carriage
 * return is dropped too, since it can overwrite the start of a line.
 */
export function sanitizeTerminalText(text: string): string {
	return (
		text
			// OSC, DCS, SOS, PM, APC strings: ESC ] / P / X / ^ / _ (or their C1
			// forms) up to BEL or ST (ESC \ or U+009C) on the same line. An
			// unterminated string loses only its introducer (removed below), so
			// one hostile value cannot swallow the text that follows it.
			.replace(
				/(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\n\u0007\u001b\u0090\u0098\u009c-\u009f]*(?:\u0007|\u001b\\|\u009c)/g,
				"",
			)
			// CSI: ESC [ (or U+009B), parameters, intermediates, final byte.
			.replace(
				/(?:\u001b\[|\u009b)[\u0030-\u003f]*[\u0020-\u002f]*[\u0040-\u007e]?/g,
				"",
			)
			// Other ESC sequences: ESC, intermediates, final byte.
			.replace(/\u001b[\u0020-\u002f]*[\u0030-\u007e]?/g, "")
			// Remaining C0 (except tab and newline), DEL and C1.
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
	);
}

// ─── Shared lists ───────────────────────────────────────────────────────────

/** Query parameter names whose values are secrets. */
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

/** Whether a query parameter name (possibly percent-encoded) is a secret. */
export function isSecretParamName(name: string): boolean {
	const decoded = decodeParamName(name);
	// A name that decodes to anything but printable ASCII (an encoded control
	// or escape sequence, UTF-8 bytes such as `%C2%9B`, possibly split by a
	// `;` inside an OSC string) cannot be judged reliably: fail closed.
	if (/[^\x20-\x7e]/.test(decoded)) return true;
	return (
		SECRET_PARAM.test(decoded) ||
		SECRET_PARAM.test(sanitizeTerminalText(decoded).replace(/[\t\n\r]/g, ""))
	);
}

/** Credential-like key names in configuration assignments. */
const SECRET_KEY_WORD =
	"password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token";
const SECRET_KEY = `[A-Za-z0-9_.-]*?(?:${SECRET_KEY_WORD})`;

const SECRET_KEY_NAME = new RegExp(`^(?:${SECRET_KEY})$`, "i");

/** Whether a property or configuration key name looks like a credential. */
export function isSecretKeyName(key: string): boolean {
	return SECRET_KEY_NAME.test(key);
}

// ─── Rule 1: a known URL value ──────────────────────────────────────────────

/**
 * True when a value contains an `@` that is not inside an http(s) authority.
 * A scheme-less value such as `https:pw/segment@host` (username `https`) or
 * `user:pw@host` parses with the password as host/path, so redaction that
 * trusts `new URL()` would pass it through verbatim: fail closed instead.
 */
export function hasAtOutsideHttpAuthority(value: string): boolean {
	if (!value.includes("@")) return false;
	const authority = /^https?:\/\/([^/\\?#]*)/i.exec(value);
	return !authority || value.lastIndexOf("@") >= authority[0].length;
}

/**
 * A URL safe to print: credentials become `***`, and a query string or
 * fragment `?<redacted>`. A value that cannot be parsed safely (invalid, or
 * a scheme-less `user:pw@host`) becomes `fallback`.
 */
export function redactUrl(value: string, fallback = "(invalid URL)"): string {
	const clean = sanitizeTerminalText(value);
	if (hasAtOutsideHttpAuthority(clean)) return fallback;
	try {
		const url = new URL(clean);
		if (url.username || url.password) {
			url.username = "***";
			url.password = "";
		}
		const query = url.search || url.hash ? "?<redacted>" : "";
		url.search = "";
		url.hash = "";
		return `${url.toString()}${query}`;
	} catch {
		return fallback;
	}
}

/** A URL safe to print (see `redactUrl`). */
export function displayUrl(url: string): string {
	return redactUrl(url);
}

/**
 * `text` with the value of every secret-looking query parameter masked. In
 * free text a value ends at whitespace (prose follows a URL); in a single URL
 * value (`singleUrl`) whitespace is part of the value, so `auth=Bearer x`
 * masks `Bearer x` whole. Character classes only: linear time.
 */
function maskSecretParams(text: string, singleUrl: boolean): string {
	return text.replace(
		singleUrl
			? /([?&;]([^=?&;#]*)=)([^&;#]*)/g
			: /([?&;]([^=?&;#\s]*)=)([^&;#\s]*)/g,
		(match, prefix: string, name: string) =>
			isSecretParamName(name) ? `${prefix}***` : match,
	);
}

/** The value spans of every secret-looking `?name=value` in free text. */
function secretParamSpans(text: string): RedactionSpan[] {
	const spans: RedactionSpan[] = [];
	for (const m of text.matchAll(/([?&;]([^=?&;#\s]*)=)([^&;#\s]*)/g)) {
		if (!isSecretParamName(m[2])) continue;
		const start = (m.index ?? 0) + m[1].length;
		let end = start + m[3].length;
		// A quoted value may contain whitespace: mask it to its closing quote
		// (or the end of the line), whatever spelling its name had.
		const first = text[start];
		if (first === '"' || first === "'") {
			SECRET_VALUE.lastIndex = start;
			const v = SECRET_VALUE.exec(text);
			if (v) end = Math.max(end, start + v[0].length);
		}
		spans.push({ start, end, replacement: "***" });
	}
	return spans;
}

/**
 * Secret query values found both on `text` and on its WHATWG view (tabs and
 * line breaks removed: `?to\tken=x` and `?token=a\nb` are the parameter
 * `token`), the view's spans mapped back to `text` (fail closed: a span
 * crossing a removed character masks it too).
 */
function secretParamSpansWithView(text: string): RedactionSpan[] {
	const spans = secretParamSpans(text);
	if (!/[\t\n\r]/.test(text)) return spans;
	const { view, startOf, endOf } = urlView(text);
	for (const s of secretParamSpans(view)) {
		if (s.end === s.start) continue;
		spans.push({
			start: startOf(s.start),
			end: endOf(s.end),
			replacement: "***",
		});
	}
	return spans;
}

/**
 * A query string (`?a=1&b=2`, as the WHATWG serializer wrote it) whose
 * secret values were already masked by `maskSecretParameters`. It stays
 * readable only when every key decodes to plain printable ASCII; otherwise
 * (an encoded control or escape sequence, a malformed escape, a bare value
 * without `=`) the whole query is masked. With `strictParams` (control
 * sequences were stripped from the input) every value is masked.
 */
function maskQueryStructurally(search: string, strictParams: boolean): string {
	if (search === "" || search === "?") return "";
	const parts = search.slice(1).split("&");
	const out: string[] = [];
	for (const part of parts) {
		if (part === "") continue;
		const eq = part.indexOf("=");
		if (eq === -1) return "?<redacted>";
		const key = part.slice(0, eq);
		let decoded: string;
		try {
			decoded = decodeURIComponent(key.replace(/\+/g, " "));
		} catch {
			return "?<redacted>";
		}
		if (!/^[\x20-\x7e]*$/.test(decoded)) return "?<redacted>";
		out.push(strictParams ? `${key}=***` : part);
	}
	return out.length > 0 ? `?${out.join("&")}` : "";
}

/** A serialized path with the value of every `;name=value` parameter masked. */
function maskPathParams(path: string): string {
	return path.replace(/;([^;=/]*)=[^;/]*/g, ";$1=***");
}

/**
 * A request URL safe to print, redacted structurally: it is parsed with the
 * WHATWG URL API, its userinfo replaced by `***`, the value of every
 * secret query or `;name=value` path parameter masked (`maskSecretParameters`:
 * names are judged whole and fully decoded; ordinary values such as
 * `?page=2` stay readable, and every value is masked when control sequences
 * had to be stripped), and its fragment dropped. Query keys stay readable only when all of them
 * decode to plain printable ASCII; otherwise the whole query is masked.
 * Control characters are stripped before parsing, and the serializer
 * percent-encodes anything left, so nothing that reaches the terminal can
 * carry an escape sequence.
 *
 * A value whose `@` sits outside the parsed authority (a password with `/`,
 * `\` or whitespace) keeps only what follows its last `@`; when a `?` or `#`
 * precedes that `@`, the boundary is ambiguous and the value becomes
 * `(invalid URL)`. A URL the parser rejects keeps its scheme and is masked by
 * `redactSchemelessAddress` (userinfo and whole query). A root-relative path
 * is redacted the same way as a URL; any other
 * value that is not a URL goes through `redactSchemelessAddress`.
 */
export function redactRequestUrl(url: string): string {
	// The WHATWG parser removes tabs and line breaks anywhere in a URL.
	// Secret-named parameters are masked textually first, wherever they sit
	// (authority, path, query, a value the parser rejects or a non-URL), so
	// the structural pass below can only mask more, never expose one.
	const unstripped = url.replace(/[\t\n\r]/g, "");
	const raw = sanitizeTerminalText(unstripped).trim();
	// Stripped control sequences may have split a name the server still
	// reads whole (`to\u001b[…ken`): then no parameter can be judged, and
	// every query and path parameter value is masked (fail closed).
	const strictParams = sanitizeTerminalText(unstripped) !== unstripped;
	// The authority and path (before the first real parameter delimiter) are
	// scanned for secret assignments; a hit there masks everything after it.
	// Each parameter after it is classified on its own and only a secret
	// one's value is masked, up to the next real parameter boundary.
	const firstParam = raw.search(/[?;&#]/);
	const head = firstParam === -1 ? raw : raw.slice(0, firstParam);
	const maskedHead = maskSecretAssignments(head);
	const params =
		maskedHead === head && firstParam !== -1
			? maskSecretParameters(raw.slice(firstParam))
			: { text: "", hidesAt: false };
	const clean = `${maskedHead}${params.text}`;
	// The userinfo boundary is judged on `raw`: masking a secret value cuts
	// the text there and may drop the `@` that ends the userinfo. A masked
	// value that swallowed an `@` hides where userinfo ends, so whatever
	// follows could be a credential or a host: fail closed, with or without a
	// scheme.
	if (params.hidesAt) return "(invalid URL)";
	if (maskedHead !== head && raw.indexOf("@", maskedHead.length - 3) !== -1)
		return "(invalid URL)";
	if (hasEncodedUserinfo(clean)) return "(invalid URL)";
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(clean);
	const isUrl =
		scheme !== null &&
		(clean.startsWith("//", scheme[0].length) ||
			/^(?:https?|wss?|ftp|file)$/i.test(scheme[1]));
	if (isUrl) {
		const authority = /^[a-z][a-z0-9+.-]*:[/\\]*[^/\\?#]*/i.exec(clean);
		const end = authority ? authority[0].length : 0;
		const at = clean.lastIndexOf("@");
		if (at >= end) {
			// The parser would read part of the userinfo as a path, query or
			// fragment: keep only what follows the last `@`.
			if (/[?#;]/.test(clean.slice(0, at))) return "(invalid URL)";
			const host = clean.slice(at + 1);
			const rest = redactParsed(`${scheme[1]}://${host}`, strictParams);
			return rest === undefined
				? `${scheme[1]}://***@${maskAuthorityPassword(redactSchemelessAddress(host))}`
				: rest.replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, "$1***@");
		}
		// A value the parser rejects (`https://exa mple.com/?x=1`) is redacted
		// textually with the same structure: userinfo and query masked.
		return (
			redactParsed(clean, strictParams) ??
			`${scheme[1]}://${maskAuthorityPassword(redactSchemelessAddress(clean.slice(scheme[0].length).replace(/^[/\\]*/, "")))}`
		);
	}
	if (clean.startsWith("/") && !clean.startsWith("//")) {
		// An `@` in a relative path may follow userinfo (`/https://u:pw@h`):
		// mask everything before it, or all of it when ambiguous.
		if (clean.includes("@")) return redactSchemelessAddress(clean);
		try {
			const parsed = new URL(clean, "http://relative.invalid");
			return `${strictParams ? maskPathParams(parsed.pathname) : parsed.pathname}${maskQueryStructurally(parsed.search, strictParams)}`;
		} catch {
			return redactSchemelessAddress(clean);
		}
	}
	return redactSchemelessAddress(clean);
}

/**
 * `name` percent-decoded until it stops changing, or `undefined` when it
 * cannot be decoded (a malformed escape, or more layers than are decoded).
 */
function decodeNameFully(name: string): string | undefined {
	let decoded = name;
	for (let pass = 0; pass < 8; pass++) {
		const next = decoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
		if (next === decoded) return decoded.includes("%") ? undefined : decoded;
		decoded = next;
	}
	return undefined;
}

/**
 * Whether a whole raw parameter name must have its value masked: its fully
 * decoded form names a secret anywhere in it (`token`, `token,part`,
 * `token/name`, `token x`), holds a non-printable character, or it cannot
 * be decoded at all (fail closed).
 */
function isSecretRawParamName(name: string): boolean {
	const decoded = decodeNameFully(name);
	return decoded === undefined || isSecretParamName(decoded);
}

/**
 * `text` (starting at the first real parameter delimiter `?`, `;`, `&` or
 * `#`) with the value of every secret parameter masked. It is split on the
 * real delimiters first; each parameter's whole raw name (up to its first
 * `=`) is classified by `isSecretRawParamName`, and a secret one's value is
 * masked up to the next real delimiter, slashes included. A bare parameter
 * (no `=`) whose text is secret is masked whole. `hidesAt` reports a masked
 * span that held an `@` (the userinfo boundary is then unknown).
 */
function maskSecretParameters(text: string): {
	text: string;
	hidesAt: boolean;
} {
	let out = "";
	let hidesAt = false;
	let i = 0;
	while (i < text.length) {
		out += text[i];
		const start = i + 1;
		let end = start;
		while (end < text.length && !"?;&#".includes(text[end])) end++;
		const part = text.slice(start, end);
		const eq = part.indexOf("=");
		const name = eq === -1 ? part : part.slice(0, eq);
		if (part !== "" && isSecretRawParamName(name)) {
			const hidden = eq === -1 ? part : part.slice(eq + 1);
			if (hidden.includes("@")) hidesAt = true;
			out += eq === -1 ? "***" : `${name}=***`;
		} else {
			out += part;
		}
		i = end;
	}
	return { text: out, hidesAt };
}

/**
 * Whether the host part of `text`'s authority (after its last literal `@`)
 * decodes to an `@` (`https://user%3Apw%40host/`, also double-encoded): the
 * parser rejects such a host, and a textual fallback that only knows a
 * literal `@` would print the credentials. Fail closed.
 */
function hasEncodedUserinfo(text: string): boolean {
	// A root-relative path has no authority.
	if (text.startsWith("/") && !text.startsWith("//")) return false;
	const authority = /^(?:[a-z][a-z0-9+.-]*:)?[/\\]*([^/\\?#]*)/i.exec(text);
	const host = (authority?.[1] ?? "").split("@").pop() ?? "";
	return host.includes("%") && percentDecodedView(host).view.includes("@");
}

/**
 * `text` with secret-named `name=value` assignments masked, failing closed:
 * a name counts as secret when it does, or when it does once punctuation is
 * removed (`token!`, `token[]`), and everything from a secret value to the
 * end of `text` is masked, so a value holding `/`, `@` or `?` cannot leak a
 * suffix. A non-secret value ends at the next `/`, `&`, `;`, `#`, `?` or
 * `@`, so a secret assignment nested after it (`a=b/password=x`) is still
 * found.
 */
function maskSecretAssignments(text: string): string {
	// Detection runs on the percent-decoded view (`%74oken%3Dx`, `token%253Dx`
	// are `token=x` to a server, and the WHATWG parser decodes a host), and
	// the cut is mapped back to `text`, so the original span is masked.
	const { view, origin } = percentDecodedView(text);
	const cut = secretAssignmentCut(view);
	if (cut === -1) return text;
	return `${text.slice(0, origin[cut])}***`;
}

/**
 * `text` with its percent-escapes decoded (up to four times, so a double
 * encoding is decoded too), and for each view index plus its end the index
 * in `text` where that character's (outermost) escape starts.
 */
function percentDecodedView(text: string): { view: string; origin: number[] } {
	let view = text;
	let origin = Array.from({ length: text.length + 1 }, (_, i) => i);
	for (let pass = 0; pass < 4 && view.includes("%"); pass++) {
		let next = "";
		const map: number[] = [];
		for (let i = 0; i < view.length; i++) {
			if (view[i] === "%" && /^[0-9a-f]{2}$/i.test(view.slice(i + 1, i + 3))) {
				next += String.fromCharCode(
					Number.parseInt(view.slice(i + 1, i + 3), 16),
				);
				map.push(origin[i]);
				i += 2;
			} else {
				next += view[i];
				map.push(origin[i]);
			}
		}
		map.push(origin[view.length]);
		if (next === view) break;
		view = next;
		origin = map;
	}
	return { view, origin };
}

/**
 * The index just after the separator of the first secret-named assignment in
 * `text`, or -1. A name that still holds a `%` after decoding (a malformed
 * escape, or more encoding layers than are decoded) cannot be judged: it
 * counts as secret (fail closed).
 */
function secretAssignmentCut(text: string): number {
	// One linear pass over `name=value` and `name:value` assignments; a name
	// may be separated from its `=`/`:` by whitespace.
	// Only a plain space separates words: a decoded tab, line break or other
	// control stays inside the name, which then fails closed (`to%09ken=x`).
	const word = /[^&;#?/@,=: ]+/g;
	for (let m = word.exec(text); m; m = word.exec(text)) {
		let next = m.index + m[0].length;
		while (text.charAt(next) === " ") next++;
		if (text[next] !== "=" && text[next] !== ":") continue;
		// `host:port` in an authority (`//keycloak.example:8080/x`) is not an
		// assignment; a port followed by `@` would be a password, so it is.
		if (
			text[next] === ":" &&
			next === m.index + m[0].length &&
			(text.charAt(m.index - 1) === "@" ||
				text.startsWith("//", m.index - 2)) &&
			/^:\d{0,5}(?:[/?#\\]|$)/.test(text.slice(next, next + 7))
		)
			continue;
		const name = m[0];
		const bare = name.replace(/^.*[^A-Za-z0-9_.%~+\-![\]]/, "");
		const candidates = [
			name,
			bare,
			name.replace(/[^A-Za-z0-9_.%~+-]/g, ""),
			bare.replace(/[^A-Za-z0-9_.%~+-]/g, ""),
			...name.split(/[^A-Za-z0-9_.%~+-]+/),
		];
		if (
			name.includes("%") ||
			candidates.some((c) => c !== "" && isSecretParamName(c))
		) {
			return next + 1;
		}
	}
	return -1;
}

/** A parsed URL with userinfo, query values and fragment redacted. */
function redactParsed(
	value: string,
	strictParams: boolean,
): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return undefined;
	}
	const query = maskQueryStructurally(parsed.search, strictParams);
	if (parsed.username || parsed.password) {
		parsed.username = "***";
		parsed.password = "";
	}
	parsed.search = "";
	parsed.hash = "";
	const base = parsed.toString();
	if (!strictParams) return `${base}${query}`;
	const path = parsed.pathname;
	const prefix = base.slice(0, base.length - path.length);
	return base.endsWith(path)
		? `${prefix}${maskPathParams(path)}${query}`
		: `${base}${query}`;
}

/**
 * A request preview (`--dry-run`) safe to print: every request `url` goes through the core
 * `redactRequestUrl` (control sequences stripped first, then userinfo and
 * secret query values masked), whichever command built the preview.
 */
export function redactRequestPreview(
	info: Record<string, unknown>,
): Record<string, unknown> {
	const withUrl = (entry: Record<string, unknown>): Record<string, unknown> =>
		typeof entry.url === "string"
			? { ...entry, url: redactRequestUrl(entry.url) }
			: entry;
	const out = withUrl(info);
	return Array.isArray(out.requests)
		? {
				...out,
				requests: out.requests.map((r: unknown) =>
					typeof r === "object" && r !== null && !Array.isArray(r)
						? withUrl({ ...r })
						: r,
				),
			}
		: out;
}

/**
 * Redacts a single address-like value that has no scheme (`host/x?tok=…`,
 * `[::1]:80/x#tok=…`, `//u:pw@host/x`), which the WHATWG parser rejects.
 * Fails closed: everything from the first `?` or `#` is masked, and
 * everything before the last `@` that precedes it. When an `@` follows the
 * first `?` or `#`, the userinfo and query boundary is ambiguous
 * (`//u:pw?x@host` may hide a password before the `?`), so the whole value
 * is masked. Whitespace inside the value does not stop either mask.
 */
export function redactSchemelessAddress(value: string): string {
	const trimmed = sanitizeTerminalText(value).trim();
	const q = trimmed.search(/[?#]/);
	const semi = trimmed.indexOf(";");
	const ambiguous = Math.min(...[q, semi].filter((i) => i !== -1), Infinity);
	if (ambiguous !== Infinity && trimmed.indexOf("@", ambiguous) !== -1)
		return "<redacted>";
	let rest = q === -1 ? trimmed : trimmed.slice(0, q);
	let prefix = "";
	const at = rest.lastIndexOf("@");
	if (at !== -1) {
		prefix = rest.startsWith("//") ? "//***@" : "***@";
		rest = rest.slice(at + 1);
	}
	return `${prefix}${maskPathParams(rest)}${q === -1 ? "" : "?<redacted>"}`;
}

/**
 * An address whose authority (before the first `/`, `\\`, `?` or `#`) has a
 * non-numeric "port" (`user:CANARY/v2`, a malformed `user:password`): that
 * part is masked, since it may be a password the parser could not place.
 */
function maskAuthorityPassword(address: string): string {
	return address.replace(
		/^((?:\*\*\*@)?[^/\\?#:[]*):([^/\\?#]*)/,
		(whole, host: string, port: string) =>
			/^\d*$/.test(port) ? whole : `${host}:***`,
	);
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

/** Whether a field name denotes an address (`restAddress`, `oauthUrl`, …). */
function isAddressKey(key: string | undefined): boolean {
	return key !== undefined && /address|url|uri|endpoint|host/i.test(key);
}

// ─── Rule 2: free text ──────────────────────────────────────────────────────

/** How free text treats URL query strings. */
export interface RedactTextOptions {
	/**
	 * URLs the caller used (a configured base URL, a plugin source): each is
	 * replaced verbatim, and in its WHATWG-canonical spelling, by its
	 * `redactUrl` form before the tokenizer runs.
	 */
	readonly knownUrls?: readonly string[];
	/**
	 * `secret` (default): mask the values of secret-looking query
	 * parameters. `all`: mask the whole query and fragment of every URL as
	 * `?<redacted>` (for output that must never print a query value).
	 */
	readonly query?: "secret" | "all";
}

/** A character a URL scheme may contain after its first letter. */
function isSchemeChar(c: number): boolean {
	return (
		(c >= 97 && c <= 122) || // a-z
		(c >= 65 && c <= 90) || // A-Z
		(c >= 48 && c <= 57) || // 0-9
		c === 43 || // +
		c === 45 || // -
		c === 46 // .
	);
}

function isAsciiLetter(c: number): boolean {
	return (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
}

/** A regex word character (`[A-Za-z0-9_]`). */
function isWordChar(c: number): boolean {
	return isAsciiLetter(c) || (c >= 48 && c <= 57) || c === 95;
}

const WHITESPACE = /\s/;

function isSpace(c: number): boolean {
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		(c > 127 && WHITESPACE.test(String.fromCharCode(c)))
	);
}

/**
 * The start of the URL scheme that ends at the `:` at `sep`, as
 * `\b[a-z][a-z0-9+.-]*` (case-insensitive) would find it leftmost, or -1.
 * Linear in the scheme's length: the run of scheme characters before a `:`
 * belongs to that `:` only, so every character is walked back once.
 */
function urlSchemeStart(
	text: string,
	sep: number,
	brk?: Uint8Array,
	special = false,
	loose = false,
): number {
	let runStart = sep;
	while (runStart > 0 && isSchemeChar(text.charCodeAt(runStart - 1))) {
		runStart--;
	}
	for (let s = runStart; s < sep; s++) {
		if (
			isAsciiLetter(text.charCodeAt(s)) &&
			(loose ||
				s === 0 ||
				brk?.[s] === 1 ||
				!isWordChar(text.charCodeAt(s - 1))) &&
			(!special || SPECIAL_SCHEME.test(text.slice(s, sep)))
		) {
			return s;
		}
	}
	return -1;
}

/** Whether the scheme ending at the `:` at `colon` is `file`. */
function isFileScheme(text: string, colon: number, brk?: Uint8Array): boolean {
	const s = urlSchemeStart(text, colon, brk);
	return s >= 0 && /^file$/i.test(text.slice(s, colon));
}

/** Schemes the WHATWG parser reads with any number of `/` or `\`. */
const SPECIAL_SCHEME = /^(?:https?|wss?|ftp)$/i;

/** Characters that may come right before a scheme-relative `//`. */
const RELATIVE_BOUNDARY = new Set([..."\"'(<[{=,;"]);

interface UrlToken {
	/** Where the authority (and any userinfo) starts. */
	start: number;
	/** The last `@` that ends a possible userinfo, or -1. */
	at: number;
	/** The first `?` or `#`, or -1. */
	query: number;
	/** Where the URL token ends. */
	end: number;
	/**
	 * A `file:` URL whose userinfo was settled from its authority alone:
	 * the fail-closed pass must not extend it into the path or query.
	 */
	settled?: boolean;
}

/**
 * The authority start of a URL whose scheme ends at the `:` at `colon`, or
 * -1. `scheme://` in any scheme; for the special schemes (`http`, `https`,
 * `ws`, `wss`, `ftp`) also the noncanonical spellings the WHATWG parser
 * accepts: `http:/host`, `http:\\host`, `http:host`.
 */
function authorityAfterColon(
	text: string,
	colon: number,
	brk?: Uint8Array,
): { start: number; bare: boolean } | undefined {
	// A removed line break before a scheme (`failed\nhttps:u:pw@host`) is a
	// token boundary: prefer a special scheme starting at any boundary.
	const special = urlSchemeStart(text, colon, brk, true);
	let schemeStart = special >= 0 ? special : urlSchemeStart(text, colon, brk);
	// Text glued to a scheme (`401https://`, where a stripped control
	// character was the boundary) does not hide the URL: take the latest
	// special scheme, or for `://` any scheme, without a boundary (fail
	// closed).
	if (schemeStart < 0) {
		schemeStart = urlSchemeStart(text, colon, brk, true, true);
	}
	if (schemeStart < 0 && text.startsWith("//", colon + 1)) {
		schemeStart = urlSchemeStart(text, colon, brk, false, true);
	}
	if (schemeStart < 0) return undefined;
	if (text.startsWith("//", colon + 1)) {
		let start = colon + 3;
		if (SPECIAL_SCHEME.test(text.slice(schemeStart, colon))) {
			while (start < text.length && "/\\".includes(text[start])) start++;
		}
		return { start, bare: false };
	}
	if (!SPECIAL_SCHEME.test(text.slice(schemeStart, colon))) return undefined;
	// The WHATWG parser drops tabs and line breaks anywhere in a URL, so
	// `https:/\n/host` and `https:\nhost` are URLs too: skip them with the
	// slashes (fail closed).
	let start = colon + 1;
	let slashes = 0;
	while (start < text.length && "/\\\t\n\r".includes(text[start])) {
		if ("/\\".includes(text[start])) slashes++;
		start++;
	}
	if (start >= text.length) return undefined;
	if (isSpace(text.charCodeAt(start))) {
		// Leading whitespace before the authority (`http: u:pw@host`): a
		// WHATWG parser still reads userinfo there (fail closed). Classify
		// from the whitespace so a spaced username-only shape counts.
		const shape = userinfoShape(text, start);
		while (start < text.length && isSpace(text.charCodeAt(start))) start++;
		if (start >= text.length) return undefined;
		// A spaced authority with a query or fragment (`http: host/x?tok=…`)
		// is read as a URL too: its query may carry secrets (fail closed).
		if (shape !== "userinfo" && !wordHasQuery(text, start)) return undefined;
		return { start, bare: true };
	}
	// `http:host` without slashes reads as prose as often as a URL: it is a
	// URL token only up to the next whitespace.
	return { start, bare: slashes === 0 };
}

/**
 * Whether the word (up to the next whitespace) at `start` contains a `?` or
 * `#`: a query or fragment that may carry secrets.
 */
function wordHasQuery(text: string, start: number): boolean {
	for (let i = start; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (isSpace(c)) return false;
		if (c === 63 || c === 35) return true;
	}
	return false;
}

/** How far after the authority start an `@` may follow whitespace. */
const MAX_SPACED_USERINFO = 256;

/**
 * Scan the URL whose authority starts at `start`. Before the first `/`,
 * `?`, `#` or `\`, the token ends only at a line break or the next
 * `scheme://` (a password may contain whitespace); after it, or for a
 * `bare` token, also at whitespace. Every `@` in the token may end its
 * userinfo (a password may contain `/`, `?` or `#`), so the last one counts.
 */
function scanUrl(
	text: string,
	start: number,
	bare: boolean,
	nextAt: Int32Array,
	brk?: Uint8Array,
	nextColon?: Int32Array,
	nextSpace?: Int32Array,
	limit = text.length,
): UrlToken {
	// A first segment shaped like `user:password` (a `:` not followed by a
	// port) is userinfo: its password may contain `/`, `?`, `#`, `"`,
	// `scheme://` or whitespace, so none of them ends the token before its
	// `@` (fail closed), however far it is on the line. A first segment
	// shaped like `host:port/` is ambiguous (`u:123/password`): it is
	// userinfo when an `@` follows within `MAX_SPACED_USERINFO` characters.
	const shape = userinfoShape(text, start);
	const cred = shape === "userinfo";
	const maybe = cred || shape === "port";
	// The `:` that splits the userinfo (only searched when there is one).
	// Precomputed offsets keep this O(1) per token (no rescan per word).
	const split = maybe
		? nextColon
			? nextColon[start]
			: text.indexOf(":", start)
		: -1;
	let at = -1;
	let query = -1;
	let path = bare;
	let space = -1;
	// Userinfo resolved by an `@` before whitespace may still continue to a
	// later `@` (a password may contain `@` and whitespace): fail closed.
	let extended = false;
	// The last whitespace seen in the token, or -1.
	let lastSpace = -1;
	// The last `/` or `\` seen in the token, or -1.
	let lastSlash = -1;
	// Whether an `@` follows `k` on the same word (no whitespace before it):
	// that word continues the userinfo however long it is, so the lookahead
	// budget never cuts a password short of its `@` (fail closed).
	const wordAt = (k: number): boolean => {
		const next = nextAt[k];
		if (next < 0) return false;
		const ws = nextSpace ? nextSpace[k] : -1;
		if (nextSpace) return ws < 0 || ws > next;
		for (let j = k; j < next; j++)
			if (isSpace(text.charCodeAt(j))) return false;
		return true;
	};
	// Whether an `@` follows the whitespace at `k` within the budget, or on
	// the word right after it.
	const atAhead = (k: number): boolean => {
		const next = nextAt[k];
		return next >= 0 && (next - k <= MAX_SPACED_USERINFO || wordAt(k + 1));
	};
	let i = start;
	for (; i < limit; i++) {
		const c = text.charCodeAt(i);
		if (isSpace(c)) {
			lastSpace = i;
			// Past an `@` that followed whitespace, the next whitespace ends
			// it, unless another `@` follows within the lookahead budget (a
			// password may contain several `@` and whitespace: fail closed).
			if (space >= 0 && at > space) {
				if (!maybe || !atAhead(i)) break;
			}
			// Userinfo resolved before any whitespace: the URL ends here.
			if (maybe && space < 0 && at >= start) {
				// A `port` candidate (`u:123/pre@x y@host`) may be a password
				// with a numeric prefix: it continues too (fail closed).
				if (!atAhead(i)) break;
				extended = true;
			}
			// Userinfo already ended by an `@` may still continue through
			// whitespace to a later `@` on the same word (`pre@x/with
			// space@host`): a password may contain `@`, `/` and whitespace
			// (fail closed).
			if (path && !maybe && !(at >= start && spacedAtFollows(nextAt, i))) break;
			if (space < 0) space = i;
			// No `@` left on the line: the token ends at the first whitespace
			// whatever follows, so stop scanning (keeps the tokenizer linear).
			if (maybe && at < start && nextAt[i] < 0) break;
		}
		if (
			(!cred || extended) &&
			maybe &&
			space >= 0 &&
			at < space &&
			i - space > MAX_SPACED_USERINFO &&
			!wordAt(i)
		) {
			break;
		}
		// Inside unresolved userinfo, past its `:`, nothing but an `@`, a line
		// break or the lookahead ends it.
		const open = maybe && at < start && i > split;
		// After the path, a `"` closing a JSON string ends the URL: the
		// structure that follows is not part of it.
		// While a later `@` may still end the userinfo (a password may contain
		// `"`), the quote is not a boundary (fail closed).
		if (
			c === 34 /* " */ &&
			path &&
			!open &&
			closesJsonString(text, i) &&
			!(
				(maybe || at >= start) &&
				nextAt[i] >= 0 &&
				nextAt[i] - i <= MAX_SPACED_USERINFO
			)
		)
			break;
		if (
			c === 58 /* : */ &&
			i > start &&
			!open &&
			text.startsWith("//", i + 1)
		) {
			const scheme = urlSchemeStart(text, i, brk);
			// A password may contain `@` and `scheme://`: while a later `@`
			// may still end the userinfo, a scheme glued to an `@`
			// (`u:pre@x://suffix@host`) does not restart (fail closed).
			// Any `@` already in this token keeps the userinfo pending, also
			// when one word sits between it and the scheme (`u:pre@fix/x://…`).
			const pending =
				at >= start &&
				scheme > at &&
				lastSpace < at &&
				(scheme === at + 1 || lastSlash > at) &&
				!brk?.slice(at + 1, i + 1).includes(1) &&
				nextAt[i] >= 0 &&
				nextAt[i] - i <= MAX_SPACED_USERINFO;
			if (scheme >= 0 && !pending) {
				// Userinfo resolved by an `@` and continued through whitespace
				// (`u:pre@fix CANARY http://suffix@host`): the text before the
				// scheme may still be part of a password ending at a later `@`.
				// Mask it up to the last whitespace (fail closed): a dotted host
				// after an earlier `@` does not prove the password ended.
				if (
					maybe &&
					at >= start &&
					lastSpace > at &&
					nextAt[i] >= 0 &&
					nextAt[i] - i <= MAX_SPACED_USERINFO &&
					!brk?.slice(at + 1, i + 1).includes(1)
				)
					at = lastSpace;
				break;
			}
		}
		if (c === 64 /* @ */) at = i;
		else if (c === 47 || c === 92) {
			path = true;
			lastSlash = i;
		} else if (c === 63 || c === 35) {
			path = true;
			if (query < 0) query = i;
		}
	}
	if (maybe && space >= 0 && at < space) {
		// No `@` followed the whitespace: the token ends at the whitespace.
		// Userinfo without an `@` is masked up to it as a whole (fail
		// closed: it may be a password); a `host:port` stays readable.
		// A `port` candidate whose line goes on to an authority-shaped `@`
		// (`suffix@host/…`, beyond the lookahead) may be a numeric-prefix
		// password: mask it (fail closed). An e-mail address in prose
		// (`bob@example.com`) leaves a `host:port` readable.
		if (at < start)
			at = cred || authorityAtFollows(text, nextAt, space) ? space : -1;
		return {
			start,
			at,
			query: query >= 0 && query < space ? query : -1,
			end: space,
		};
	}
	// Whitespace before the first `/` belongs to the token only when an `@`
	// follows it within `MAX_SPACED_USERINFO` characters: otherwise the URL
	// ended at the whitespace (a long line of prose is not a password).
	// Measured from the whitespace, not the start: a long username before it
	// does not roll a close `@` back to an earlier one (fail closed).
	if (!maybe && space >= 0 && at > space && at - space > MAX_SPACED_USERINFO) {
		at = text.lastIndexOf("@", space);
		if (at < start) at = -1;
		return { start, at, query: -1, end: space };
	}
	if (!path && at < 0 && space >= 0) i = space;
	return { start, at, query, end: i };
}

/**
 * Whether the first `@` after `i` is followed by a host and a `/`, `\\`,
 * `?` or `#` (the end of a URL's userinfo rather than an e-mail address).
 */
function authorityAtFollows(
	text: string,
	nextAt: Int32Array,
	i: number,
): boolean {
	const a = nextAt[i];
	if (a < 0) return false;
	const m = /^[^\s@/\\?#]{1,253}[/\\?#]/.exec(text.slice(a + 1, a + 256));
	return m !== null;
}

/**
 * Whether an `@` follows the whitespace at `i` within
 * `MAX_SPACED_USERINFO` characters on the same line (a password may contain
 * several runs of whitespace: fail closed).
 */
function spacedAtFollows(nextAt: Int32Array, i: number): boolean {
	const next = nextAt[i];
	return next >= 0 && next - i <= MAX_SPACED_USERINFO;
}

/**
 * The shape of the authority at `start`: `userinfo` when it begins
 * `user:password` (a `:` before the first `/`, `\\`, `?`, `#`, `@` or
 * whitespace, not followed by a port), `port` when the `:` is followed by
 * digits and a `/`, `\\`, `?` or `#` (`host:8080/…`, or `u:123/password`),
 * else none.
 */
function userinfoShape(
	text: string,
	start: number,
): "userinfo" | "port" | undefined {
	let spaced = false;
	for (let i = start; i < text.length; i++) {
		const c = text.charCodeAt(i);
		// Budget exhausted on a run without whitespace: a long username may
		// still precede a password (fail closed).
		if (i - start > MAX_SPACED_USERINFO) return "userinfo";
		// The WHATWG parser drops line breaks and tabs inside a URL: a
		// username may continue on the next line (fail closed).
		if (c === 10 || c === 13 || c === 9) continue;
		if (isSpace(c)) {
			// A username may contain whitespace: keep looking for its `:`,
			// but treat the result as ambiguous (an `@` must follow).
			spaced = true;
			continue;
		}
		// A spaced username ended by `@` (`CANARY suffix@host`) is
		// username-only userinfo (fail closed).
		if (c === 64) return spaced ? "userinfo" : undefined;
		if (c === 47 || c === 92 || c === 63 || c === 35) {
			return undefined;
		}
		if (c === 58 /* : */) {
			// A spaced username with a `:` is still a credential candidate:
			// its password may contain `@` (fail closed).
			if (spaced) return "userinfo";
			let j = i + 1;
			while (
				j < text.length &&
				text.charCodeAt(j) >= 48 &&
				text.charCodeAt(j) <= 57
			)
				j++;
			if (j === text.length) return undefined;
			const n = text.charCodeAt(j);
			// `host:8080/…` or `host:8080 …` is a port, or a password
			// starting with digits (`u:123 pass@host`): ambiguous.
			if (
				j > i + 1 &&
				(n === 47 || n === 92 || n === 63 || n === 35 || isSpace(n))
			)
				return "port";
			return "userinfo";
		}
	}
	return undefined;
}

/** Whether the `"` at `i` is followed by JSON structure or the end. */
function closesJsonString(text: string, i: number): boolean {
	if (i + 1 >= text.length) return true;
	const next = text.charCodeAt(i + 1);
	// , } ] : or whitespace
	return (
		next === 44 || next === 125 || next === 93 || next === 58 || isSpace(next)
	);
}

/**
 * Every URL token in `text`, in order, in linear time, with offsets into
 * `text`. The WHATWG parser removes every tab, CR and LF anywhere in a URL
 * (`ht\ntps:\t//u:pw\n@host`), so tokens are found on a view of the text
 * without them and mapped back to the original offsets: a span that crosses
 * a removed character masks it too (fail closed), and a span never ends
 * after a trailing line break.
 */
interface UrlView {
	/** `text` without tabs and line breaks. */
	view: string;
	/** 1 where a removed character sat right before the view index. */
	brk: Uint8Array;
	startOf: (v: number) => number;
	endOf: (v: number) => number;
}

/**
 * The WHATWG view of `text` (tabs, CR and LF removed), with where removed
 * characters sat (they still separate tokens in the original text) and the
 * mapping of view offsets back to `text`.
 */
function urlView(text: string): UrlView {
	const map: number[] = [];
	const parts: string[] = [];
	const brk = new Uint8Array(text.length + 1);
	let removed = false;
	for (let k = 0; k < text.length; k++) {
		const c = text.charCodeAt(k);
		if (c === 9 || c === 10 || c === 13) {
			removed = true;
			continue;
		}
		if (removed) brk[map.length] = 1;
		removed = false;
		map.push(k);
		parts.push(text[k]);
	}
	return {
		view: parts.join(""),
		brk,
		startOf: (v) => (v < map.length ? map[v] : text.length),
		endOf: (v) => (v > 0 ? map[v - 1] + 1 : 0),
	};
}

function urlTokens(text: string): UrlToken[] {
	const { view, brk, startOf, endOf } = urlView(text);
	return viewUrlTokens(view, brk).map((t) => ({
		start: startOf(t.start),
		at: t.at < 0 ? -1 : t.at < t.start ? -1 : startOf(t.at),
		query: t.query < 0 ? -1 : startOf(t.query),
		end: Math.max(endOf(t.end), startOf(t.start)),
		settled: t.settled,
	}));
}

/**
 * Whether a slash pair glued to preceding text (`401//u:pw@host`, as left
 * when stripped control characters joined them) starts userinfo: an `@`
 * before the authority ends (fail closed).
 */
function gluedAuthority(text: string, from: number): boolean {
	let s = from;
	while (s < text.length && (text[s] === "/" || text[s] === "\\")) s++;
	// Leading whitespace (`401// u:pw@host`): a WHATWG parser still reads
	// spaced userinfo there (fail closed), as for an unglued authority.
	if (s < text.length && isSpace(text.charCodeAt(s))) {
		return userinfoShape(text, s) === "userinfo";
	}
	for (let k = s; k < text.length && k - s <= MAX_SPACED_USERINFO; k++) {
		const c = text.charCodeAt(k);
		// `@` starts userinfo; `?` or `#` a query or fragment that
		// `query: "all"` must still mask (fail closed).
		if (c === 64 || c === 63 || c === 35) return k > s;
		if (isSpace(c)) return false;
	}
	// Budget exhausted on one word: a long path may still hide a query or
	// userinfo further on (fail closed).
	return text.length - s > MAX_SPACED_USERINFO;
}

/**
 * A password may contain `@`, `:`, `?`, `#`, `/`, `scheme://` and
 * whitespace, so no heuristic boundary can tell where it ends before the
 * last `@`. Once a token holds userinfo (an `@`) or starts with a
 * `user:password`-like shape, every later `@` on the same line may still
 * end it: mask through the last one (fail closed; at worst some prose after
 * a credential URL is masked too).
 */
function extendUserinfo(
	text: string,
	token: UrlToken,
	nextAt: Int32Array,
	nextSpace: Int32Array,
	nextBrk: Int32Array,
	bound = text.length,
): void {
	const shape = userinfoShape(text, token.start);
	// Without an `@` yet, only a `user:password` shape is extended: a
	// `host:port/` prefix followed by prose stays readable, and a token cut
	// at a nested `scheme://` leaves the `@` to the URL that follows.
	if (
		token.at < token.start &&
		(shape !== "userinfo" ||
			(text.charCodeAt(token.end) === 58 &&
				text.startsWith("//", token.end + 1)))
	)
		return;
	// The line ends at the next removed line break (or tab), if any.
	const lineEnd = nextBrk[Math.max(token.at, token.start) + 1] ?? -1;
	const limit = Math.min(lineEnd < 0 ? text.length : lineEnd, bound);
	let last = token.at;
	let next = nextAt[Math.max(token.at, token.start) + 1] ?? -1;
	// A new URL that starts after a boundary (`… and ftp://…`, `…;https://…`)
	// ends the scan: its `@` belongs to it, not to this token's password.
	let j = Math.max(token.at, token.start) + 1;
	while (next >= 0 && next < limit) {
		for (; j < next; j++) {
			if (
				text.charCodeAt(j) === 58 /* : */ &&
				text.startsWith("//", j + 1) &&
				urlSchemeStart(text, j, undefined) >= 0 &&
				startsAfterBoundary(text, j)
			)
				break;
		}
		if (j < next) break;
		last = next;
		next = nextAt[next + 1] ?? -1;
	}
	if (last <= token.at) return;
	token.at = last;
	if (token.query >= 0 && token.query < last) token.query = -1;
	const ws = nextSpace[last + 1] ?? -1;
	let end = ws < 0 ? text.length : ws;
	if (end > limit) end = limit;
	if (end > token.end) token.end = end;
	if (token.query < 0) {
		for (let j = last + 1; j < token.end; j++) {
			const c = text.charCodeAt(j);
			if (c === 63 || c === 35) {
				token.query = j;
				break;
			}
		}
	}
}

/** Whether the scheme ending at the `:` at `colon` follows whitespace or `;`/`,`. */
function startsAfterBoundary(text: string, colon: number): boolean {
	let k = colon - 1;
	while (k >= 0 && /[A-Za-z0-9+.-]/.test(text[k])) k--;
	if (k < 0) return true;
	const c = text.charCodeAt(k);
	return isSpace(c) || c === 59 || c === 44 || c === 40 || c === 34 || c === 39;
}

/**
 * The URL authority the tokenizer finds at index `i` (a scheme's `:`, or a
 * scheme-relative `//`), or undefined.
 */
function urlStartAt(
	text: string,
	i: number,
	brk?: Uint8Array,
): { start: number; bare: boolean } | undefined {
	const c = text.charCodeAt(i);
	let found: { start: number; bare: boolean } | undefined;
	if (c === 58 /* : */) {
		found = authorityAfterColon(text, i, brk);
	} else if (
		(c === 47 || c === 92) &&
		(text.charCodeAt(i + 1) === 47 || text.charCodeAt(i + 1) === 92) &&
		(i === 0 ||
			brk?.[i] === 1 ||
			isSpace(text.charCodeAt(i - 1)) ||
			RELATIVE_BOUNDARY.has(text[i - 1]) ||
			(!":/\\".includes(text[i - 1]) && gluedAuthority(text, i + 2))) &&
		i + 2 < text.length
	) {
		// A scheme-relative `//userinfo@host` (any run of slashes, as in
		// `///u:pw@host`): a token up to whitespace.
		let s = i + 2;
		while (s < text.length && "/\\".includes(text[s])) s++;
		if (s < text.length && !isSpace(text.charCodeAt(s))) {
			found = { start: s, bare: true };
		} else {
			// Leading whitespace before the authority (`// u:pw@host`):
			// a WHATWG parser still reads userinfo there (fail closed).
			let w = s;
			while (w < text.length && isSpace(text.charCodeAt(w))) w++;
			// Classify from `s` so the whitespace marks a spaced shape and
			// username-only userinfo (`// CANARY@host`) counts.
			if (
				w < text.length &&
				(userinfoShape(text, s) === "userinfo" || wordHasQuery(text, w))
			) {
				found = { start: w, bare: true };
			}
		}
	}
	return found;
}

/** Every URL token in a text without tabs or line breaks. */
function viewUrlTokens(text: string, brk?: Uint8Array): UrlToken[] {
	const tokens: UrlToken[] = [];
	// The first `@` at or after each index, or -1.
	const nextAt = new Int32Array(text.length + 1).fill(-1);
	for (let k = text.length - 1; k >= 0; k--) {
		nextAt[k] = text.charCodeAt(k) === 64 ? k : nextAt[k + 1];
	}
	// The first `:` at or after each index, or -1.
	const nextColon = new Int32Array(text.length + 1).fill(-1);
	for (let k = text.length - 1; k >= 0; k--) {
		nextColon[k] = text.charCodeAt(k) === 58 ? k : nextColon[k + 1];
	}
	// The first whitespace at or after each index, or -1.
	const nextSpace = new Int32Array(text.length + 1).fill(-1);
	for (let k = text.length - 1; k >= 0; k--) {
		nextSpace[k] = isSpace(text.charCodeAt(k)) ? k : nextSpace[k + 1];
	}
	// The first removed line break (or tab) at or after each index, or -1.
	const nextBrk = new Int32Array(text.length + 1).fill(-1);
	for (let k = text.length; k >= 0; k--) {
		nextBrk[k] = brk?.[k] === 1 ? k : k < text.length ? nextBrk[k + 1] : -1;
	}
	let i = 0;
	while (i < text.length) {
		const c = text.charCodeAt(i);
		const found = urlStartAt(text, i, brk);
		if (!found) {
			i++;
			continue;
		}
		// In a `file:` URL only an `@` in the authority can end userinfo; an
		// `@` in its path (a stack frame under `node_modules/@scope/`) is
		// not a credential. The query and fragment stay masked.
		const file = c === 58 && isFileScheme(text, i, brk);
		let authEnd = found.start;
		let ambiguous = false;
		let cut = text.length;
		if (file) {
			while (
				authEnd < text.length &&
				!"/\\?#".includes(text[authEnd]) &&
				!isSpace(text.charCodeAt(authEnd))
			)
				authEnd++;
			// An authority with a `:` past a drive letter (`alice:123`) reads
			// as `user:password` that a WHATWG parser rejects; the path `@`
			// may end real userinfo (`file://alice:123/CANARY@host`), so keep
			// it, mask the whole span and cut nothing (fail closed).
			const colon = text.indexOf(":", found.start);
			ambiguous =
				colon >= 0 &&
				colon < authEnd &&
				// Only an actual drive designator (`C:`, its colon ending the
				// authority) is exempt; `u:123` stays ambiguous.
				!(
					colon === found.start + 1 &&
					authEnd === colon + 1 &&
					/[A-Za-z]/.test(text[found.start])
				);
			if (!ambiguous) {
				// A settled file token ends where another URL starts
				// (`file:///…/@scope/x.js;https://u:pw@host`), so that URL is
				// scanned (and redacted) on its own. Found before scanning, so
				// the scan stops there too: the next token starts at `cut`, so
				// the spans searched never overlap (linear time).
				for (let p = authEnd; p < text.length; p++) {
					if (urlStartAt(text, p, brk) === undefined) continue;
					let end = p;
					if (text.charCodeAt(p) === 58) {
						while (end > authEnd && isSchemeChar(text.charCodeAt(end - 1)))
							end--;
					}
					cut = end;
					break;
				}
			}
		}
		const token = scanUrl(
			text,
			found.start,
			found.bare,
			nextAt,
			brk,
			nextColon,
			nextSpace,
			cut,
		);
		extendUserinfo(text, token, nextAt, nextSpace, nextBrk, cut);
		if (file && !ambiguous) {
			if (token.end > cut) token.end = cut;
			if (token.at > authEnd) {
				// Keep genuine authority userinfo (`file://u@host/…/@scope`):
				// the last `@` inside the authority, if any.
				const a = text.lastIndexOf("@", authEnd - 1);
				token.at = a >= found.start ? a : -1;
			}
			if (token.at >= token.end) token.at = -1;
			// Recompute the query from the kept userinfo (or the authority
			// end): an extension past a path `@` may have dropped it.
			token.query = -1;
			for (let q = Math.max(authEnd, token.at + 1); q < token.end; q++) {
				const qc = text.charCodeAt(q);
				if (qc === 63 || qc === 35) {
					token.query = q;
					break;
				}
			}
			token.settled = true;
		}
		tokens.push(token);
		i = Math.max(token.end, i + 1);
	}
	return tokens;
}

/**
 * The start of a credential-like configuration assignment
 * (`clientSecret="…"`, `CAMUNDA_CLIENT_SECRET=…`, `"password": "…"`): the
 * key and separator only, so every assignment start is found even when an
 * earlier value's span overlaps it.
 */
const SECRET_ASSIGNMENT_START = new RegExp(
	String.raw`(?:${SECRET_KEY_WORD})(["']?\s*[=:]\s*)`,
	"gi",
);

/**
 * The value at an assignment's start. Double-quoted, single-quoted
 * (backslash escapes allowed in both; an unterminated quote runs to the end
 * of the line), or bare. A bare value runs to the next whitespace (fail
 * closed: punctuation may be part of the credential).
 */
const SECRET_VALUE =
	/"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'(?:[^'\\\n]|\\.)*(?:'|\\?$)|\S+/my;

/** A span of text to redact, with how to render it when it stands alone. */
export interface RedactionSpan {
	start: number;
	end: number;
	replacement: string;
}

/** The spans of every credential-like assignment value in `text`. */
function secretAssignmentSpans(text: string): RedactionSpan[] {
	const spans: RedactionSpan[] = [];
	// The key's prefix (`client` in `clientSecret=`) is not part of the
	// pattern: a lazy `[A-Za-z0-9_.-]*?` prefix rescans a long run of `.` or
	// `-` from every position, which is quadratic (#1513). Only the keyword
	// and separator are matched; the prefix cannot change where a value
	// starts, and the run of key characters before a keyword always begins
	// after a non-word character, so every keyword match is an assignment.
	// A bare value runs to the next whitespace, so one found inside an
	// earlier bare value ends where that one does: reuse its end instead of
	// rescanning (`password=password=…` would otherwise be quadratic).
	let bareStart = -1;
	let bareEnd = -1;
	for (const m of text.matchAll(SECRET_ASSIGNMENT_START)) {
		const at = (m.index ?? 0) + m[0].length;
		const first = text[at];
		let end: number;
		if (at > bareStart && at < bareEnd && first !== '"' && first !== "'") {
			end = bareEnd;
		} else {
			SECRET_VALUE.lastIndex = at;
			const v = SECRET_VALUE.exec(text);
			if (!v || v[0].length === 0) continue;
			end = at + v[0].length;
			if (first !== '"' && first !== "'") {
				bareStart = at;
				bareEnd = end;
			}
		}
		const quote = first === '"' || first === "'" ? first : "";
		spans.push({ start: at, end, replacement: `${quote}***${quote}` });
	}
	return spans;
}

/**
 * Applies redaction spans found against the same text. Overlapping spans
 * are merged and the merged region is replaced as a whole (fail closed: no
 * part of an overlapped credential stays visible).
 */
export function applyRedactionSpans(
	text: string,
	spans: readonly RedactionSpan[],
): string {
	const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
	let out = "";
	let pos = 0;
	for (let i = 0; i < sorted.length; ) {
		let { start, end, replacement } = sorted[i];
		let j = i + 1;
		while (j < sorted.length && sorted[j].start < end) {
			end = Math.max(end, sorted[j].end);
			replacement = "***";
			j++;
		}
		out += text.slice(pos, start) + replacement;
		pos = end;
		i = j;
	}
	return out + text.slice(pos);
}

/**
 * Redacts the values of credential-like configuration assignments quoted in
 * free text. Single- and double-quoted values may contain backslash-escaped
 * quotes; the quote style is kept and the value becomes `***`. An
 * unterminated quoted value is redacted to the end of its line (fail closed).
 * A value that runs into a following assignment is merged with it.
 */
export function redactSecretAssignments(text: string): string {
	return applyRedactionSpans(text, secretAssignmentSpans(text));
}

/** Replace every spelling of each known URL with its redacted form. */
function replaceKnownUrls(text: string, knownUrls: readonly string[]): string {
	// Collect every spelling of every known URL first and replace them all
	// longest first: a shorter known URL replaced before a longer one that
	// starts with it would strip the longer one's prefix and leave its
	// query (a credential) unmatched.
	const pairs = new Map<string, string>();
	for (const raw of knownUrls) {
		const known = sanitizeTerminalText(raw);
		if (!known || (!/[@?#]/.test(known) && !/[@?#]/.test(raw))) continue;
		const replacement = redactUrl(known, "(redacted URL)");
		// undici quotes the WHATWG-serialized href (lower-case scheme and host,
		// default port and dot segments removed, characters percent-encoded),
		// so replace that spelling too.
		const spellings = new Set([known]);
		// A diagnostic may serialize the raw URL before sanitization, so
		// match the href of both the raw and the sanitized spelling.
		for (const source of [known, raw]) {
			try {
				spellings.add(sanitizeTerminalText(new URL(source).href));
			} catch {
				// Not parseable: only the verbatim spelling can be matched.
			}
		}
		for (const spelling of spellings) {
			if (!pairs.has(spelling)) pairs.set(spelling, replacement);
		}
	}
	let result = text;
	for (const [spelling, replacement] of [...pairs].sort(
		(a, b) => b[0].length - a[0].length,
	)) {
		result = result.split(spelling).join(replacement);
	}
	return result;
}

/**
 * The last fail-closed net over a URL token, independent of the tokenizer's
 * heuristic boundaries (whitespace budgets, removed line breaks,
 * scheme-like password segments). A password may contain `@`, `:`, `/`,
 * whitespace, line breaks and `scheme://`, so once the authority is a
 * credential candidate no boundary is trusted:
 * - userinfo (an `@` in the token, or a `user:password` shape) is masked
 *   through the last `@` in the text;
 * - a `user:password` shape with no `@` after it is masked as a whole,
 *   also at the end of the text.
 * At worst some prose after a credential URL is masked too.
 */
function failClosedUserinfo(
	text: string,
	token: UrlToken,
	index: FailClosedIndex,
): void {
	// A token cut at a nested `scheme://` (`a://b://u:p@host`) leaves the
	// userinfo to the URL that follows.
	if (token.at < token.start && text.startsWith("://", token.end)) return;
	// A non-ambiguous `file:` token's userinfo is its authority's: a path or
	// query `@` (`?q=x@y`, `node_modules/@scope`) does not extend it.
	if (token.settled) return;
	const shape = userinfoShape(text, token.start);
	let last = -1;
	if (token.at >= token.start || shape === "userinfo") {
		// Through the last `@` in the text, as main's redactSecretText did.
		// Stopping at the next well-known URL is not safe: a password may
		// contain whitespace and `scheme://`, so a later `http://suffix@host`
		// can be the rest of this password (`https://u:pre@fix CANARY
		// http://suffix@host`). Masking a following URL too is the cost.
		last = index.prevAt[text.length - 1] ?? -1;
	}
	if (last > token.at && last >= token.start) {
		token.at = last;
		const ws = index.nextSpace[last + 1];
		const end = ws < 0 ? text.length : ws;
		if (end > token.end) token.end = end;
		const q = index.nextQuery[last + 1];
		token.query = q >= 0 && q < token.end ? q : -1;
		return;
	}
	if (token.at < token.start && shape === "userinfo") {
		// No `@` follows: the whole authority may be `user:password`, and a
		// password may contain `/`, `?`, `#` or `\\`: mask the whole token.
		if (token.end > token.start) {
			token.at = token.end;
			token.query = -1;
		}
	}
}

/** Precomputed lookups that keep `failClosedUserinfo` linear. */
interface FailClosedIndex {
	/** The last `@` at or before each index, or -1. */
	prevAt: Int32Array;
	/** The first whitespace at or after each index, or -1. */
	nextSpace: Int32Array;
	/** The first `?` or `#` at or after each index, or -1. */
	nextQuery: Int32Array;
}

function failClosedIndex(text: string): FailClosedIndex {
	const n = text.length;
	const prevAt = new Int32Array(n + 1).fill(-1);
	for (let k = 0; k < n; k++) {
		prevAt[k] = text.charCodeAt(k) === 64 ? k : k > 0 ? prevAt[k - 1] : -1;
	}
	const nextSpace = new Int32Array(n + 1).fill(-1);
	const nextQuery = new Int32Array(n + 1).fill(-1);
	for (let k = n - 1; k >= 0; k--) {
		const c = text.charCodeAt(k);
		nextSpace[k] = isSpace(c) ? k : nextSpace[k + 1];
		nextQuery[k] = c === 63 || c === 35 ? k : nextQuery[k + 1];
	}
	return { prevAt, nextSpace, nextQuery };
}

/**
 * With `query: "all"`, a query value that opens a quote (`?q="a b"`) runs to
 * its closing quote (or the end of the line), so no part of the quoted
 * value stays visible past whitespace.
 */
function extendQuotedQuery(
	text: string,
	token: UrlToken,
	scanned: { end: number },
): void {
	if (token.query < 0) return;
	// A query inside the span an earlier token's scan already covered is
	// masked by that span: reuse its end instead of rescanning (linear time
	// on repeated `?q=\"value ` tokens).
	if (token.query < scanned.end) {
		if (scanned.end > token.end) token.end = scanned.end;
		return;
	}
	// Escape-aware: a quoted value runs to its unescaped closing quote (or the
	// end of the line); after it the query goes on to the next whitespace, so
	// later parameters (`"a b"&next=…`) stay masked too.
	let open = -1;
	let j = token.query + 1;
	while (j < text.length) {
		const c = text.charCodeAt(j);
		if (open >= 0) {
			if (c === 10 || c === 13) break;
			if (c === 92) j++;
			else if (c === open) open = -1;
		} else if (j >= token.end && isSpace(c)) {
			break;
		} else if (c === 34 || c === 39) {
			open = c;
		}
		j++;
	}
	const end = Math.min(j, text.length);
	if (end > token.end) token.end = end;
	scanned.end = token.end;
}

/**
 * Free text with every credential it may carry redacted (rule 2): terminal
 * control sequences stripped first, then known URLs, the userinfo of every
 * URL (`scheme://***@host`), credential-like assignments
 * (`clientSecret="***"`), and query values (secret-looking parameters, or
 * every query with `query: "all"`). Linear time.
 */
export function redactText(
	text: string,
	options: RedactTextOptions = {},
): string {
	const clean = replaceKnownUrls(
		sanitizeTerminalText(text),
		options.knownUrls ?? [],
	);
	const spans: RedactionSpan[] = [];
	const queries: Array<{ start: number; end: number }> = [];
	const index = failClosedIndex(clean);
	const quoted = { end: -1 };
	for (const token of urlTokens(clean)) {
		failClosedUserinfo(clean, token, index);
		if (options.query === "all") extendQuotedQuery(clean, token, quoted);
		if (token.query >= 0) queries.push({ start: token.query, end: token.end });
		if (token.at >= token.start) {
			spans.push({ start: token.start, end: token.at, replacement: "***" });
		}
		if (options.query === "all" && token.query >= 0) {
			spans.push({
				start: token.query,
				end: token.end,
				replacement: "?<redacted>",
			});
		}
	}
	// A `name=value` inside a URL query is a parameter: the parameter rule
	// masks its value up to the next `&` or `;`, so later parameters stay
	// readable. Both lists are sorted by start: one linear pass.
	// A quote between the `?` and the value means the value is not part of
	// the query (compact JSON after a URL), so the assignment rule applies.
	// Only an assignment whose value is a secret parameter's value is left
	// to the parameter rule (`?password=…`); any other assignment in a query
	// (`?password:…`, `?q=clientSecret=…`) keeps its own span.
	const paramSpans = secretParamSpansWithView(clean);
	const paramStarts = new Set(paramSpans.map((p) => p.start));
	let q = 0;
	let quote = -1;
	let scanned = 0;
	for (const span of secretAssignmentSpans(clean)) {
		for (; scanned < span.start; scanned++) {
			const c = clean.charCodeAt(scanned);
			if (c === 34 || c === 39) quote = scanned;
		}
		while (q < queries.length && queries[q].end <= span.start) q++;
		// Only a bare value is left to the parameter rule: a quoted value may
		// contain whitespace the parameter rule would stop at.
		const first = clean[span.start];
		if (
			first !== '"' &&
			first !== "'" &&
			paramStarts.has(span.start) &&
			q < queries.length &&
			queries[q].start <= span.start &&
			quote < queries[q].start
		) {
			continue;
		}
		spans.push(span);
	}
	// Secret query values are found on the original text too, so an `@` in
	// a value cannot hide its `token=` name behind a userinfo span: the two
	// spans overlap and are masked together.
	spans.push(...paramSpans);
	return maskSecretParams(applyRedactionSpans(clean, spans), false);
}

// ─── Structured values ─────────────────────────────────────────────────────

/** Bounds of a structured walk (an error chain, a log event). */
const MAX_DEPTH = 8;
const MAX_NODES = 256;

/**
 * A string field of structured data (a log event, a config dump), redacted
 * by its shape: a URL as a single value (rule 1), a scheme-less address
 * (under an address-like `key`, or a value without whitespace) as an
 * address, anything else as free text (rule 2).
 */
export function redactField(
	value: string,
	key?: string,
	options: RedactTextOptions = {},
): string {
	const clean = sanitizeTerminalText(value);
	if (/[@?#]/.test(clean) && looksLikeUrl(clean)) {
		return redactUrl(clean.trim(), "(redacted URL)");
	}
	if (/[@?#]/.test(clean) && (!/\s/.test(clean.trim()) || isAddressKey(key))) {
		return redactSchemelessAddress(clean);
	}
	return redactText(clean, options);
}

/**
 * JSON-like data (a log event) with every string redacted by `redactField`.
 * Plain objects and arrays are copied, `Error`s (also nested) are copied by
 * `redactError` so their message, stack and cause survive, other values
 * pass through; past the
 * depth or size caps a branch becomes `"[truncated]"`.
 */
export function redactJson(
	value: unknown,
	options: RedactTextOptions = {},
): unknown {
	let nodes = 0;
	const walk = (v: unknown, depth: number, key?: string): unknown => {
		if (typeof v === "string") return redactField(v, key, options);
		if (v === null || typeof v !== "object") return v;
		if (depth >= MAX_DEPTH || ++nodes > MAX_NODES) return "[truncated]";
		// An Error's message, stack and cause are not enumerable: copy it
		// with the error serializer so its details stay visible, redacted.
		if (v instanceof Error) return redactError(v, options);
		if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
		return Object.fromEntries(
			Object.entries(v).map(([k, item]) => [k, walk(item, depth + 1, k)]),
		);
	};
	return walk(value, 0);
}

// ─── Rule 3: errors ─────────────────────────────────────────────────────────

/** RFC 9457 problem detail fields. */
const PROBLEM_FIELDS = ["type", "title", "status", "detail", "instance"];

/** Fields an error copy keeps, besides `name`, `message` and `stack`. */
const ERROR_FIELDS = ["code", "status", ...PROBLEM_FIELDS];

/** A problem detail with credentials in its string fields redacted. */
export function redactProblem(
	problem: ProblemDetail,
	options: RedactTextOptions = {},
): ProblemDetail {
	const out: ProblemDetail = {};
	for (const [key, value] of Object.entries(problem)) {
		out[key] =
			typeof value === "string"
				? redactText(value, options)
				: redactJson(value, options);
	}
	return out;
}

function safeGet(value: object, key: string): unknown {
	try {
		return Reflect.get(value, key);
	} catch {
		return undefined;
	}
}

/**
 * A copy of `error` that is safe to keep as a cause, log or serialize
 * (rule 3). An `Error` becomes a new `Error` with only its `name`,
 * `message`, `stack`, `code`, `status` and RFC 9457 problem fields, its
 * `cause` and an aggregate's `errors` copied the same way (at most 8 levels
 * and 256 errors); a plain object becomes a plain object with the same
 * fields; a string is redacted as free text. Every string goes through
 * `redactText`. Anything else (functions, buffers, URLs, headers, other
 * own properties) is dropped. Never throws.
 */
export function redactError(
	error: unknown,
	options: RedactTextOptions = {},
): unknown {
	let nodes = 0;
	const field = (v: unknown): unknown =>
		typeof v === "string"
			? redactText(v, options)
			: typeof v === "number" || typeof v === "boolean"
				? v
				: undefined;
	const copy = (value: unknown, depth: number): unknown => {
		// Every visit counts against the budget, so an aggregate of strings
		// or a huge sparse `errors` array stays bounded.
		if (++nodes > MAX_NODES) return undefined;
		// A string cause or aggregate member is a value, not prose: redact it
		// by shape so a scheme-less address (`host:port/x?tok=…`) is masked.
		if (typeof value === "string")
			return redactField(value, undefined, options);
		if (typeof value === "number" || typeof value === "boolean") return value;
		if (value === null || typeof value !== "object") return undefined;
		if (Array.isArray(value)) return undefined;
		if (depth >= MAX_DEPTH) return undefined;
		const isError = value instanceof Error;
		const fields: Record<string, unknown> = {};
		for (const key of ERROR_FIELDS) {
			const v = field(safeGet(value, key));
			if (v !== undefined) fields[key] = v;
		}
		const name = field(safeGet(value, "name"));
		const message = field(safeGet(value, "message"));
		const cause = copy(safeGet(value, "cause"), depth + 1);
		const rawErrors = safeGet(value, "errors");
		const errors: unknown[] = [];
		if (Array.isArray(rawErrors)) {
			const raw = safeGet(rawErrors, "length");
			const length = typeof raw === "number" ? raw : 0;
			for (let i = 0; i < length && nodes < MAX_NODES; i++) {
				// A throwing element getter drops that slot instead of throwing.
				const item = copy(safeGet(rawErrors, String(i)), depth + 1);
				if (item !== undefined) errors.push(item);
			}
		}
		if (!isError) {
			return {
				...(typeof name === "string" ? { name } : {}),
				...(typeof message === "string" ? { message } : {}),
				...fields,
				...(errors.length > 0 ? { errors } : {}),
				...(cause === undefined ? {} : { cause }),
			};
		}
		const text = typeof message === "string" ? message : "";
		// Keep an aggregate an aggregate, so `inspect` and callers that check
		// `instanceof AggregateError` see the same shape as before.
		const out =
			value instanceof AggregateError
				? new AggregateError([], text)
				: new Error(text);
		Object.defineProperty(out, "name", {
			value: typeof name === "string" ? name : "Error",
			writable: true,
			configurable: true,
		});
		const stack = field(safeGet(value, "stack"));
		Object.defineProperty(out, "stack", {
			value: typeof stack === "string" ? stack : `${out.name}: ${out.message}`,
			writable: true,
			configurable: true,
		});
		Object.assign(out, fields);
		if (errors.length > 0) {
			Object.defineProperty(out, "errors", {
				value: errors,
				writable: true,
				configurable: true,
			});
		}
		if (cause !== undefined) {
			Object.defineProperty(out, "cause", {
				value: cause,
				writable: true,
				configurable: true,
			});
		}
		return out;
	};
	return copy(error, 0);
}
