/**
 * Logger component for c8ctl CLI
 * Handles output in multiple modes (text, json) based on session state
 */

import { isC8ctlError } from "./c8ctl-error.ts";
import { resolveEnvBaseUrl } from "./env-address.ts";
import { redactUrl, sanitizeTerminalText } from "./redact.ts";
import { c8ctl } from "./runtime.ts";

export type OutputMode = "text" | "json";

/**
 * Type guard: narrow unknown to Record<string, unknown>.
 * Excludes arrays and non-plain objects.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Fields that contain genuine credentials and must be redacted before logging.
 *
 * Fields that happen to have "auth" or "key" in their name but are NOT credentials
 * (e.g. oAuthUrl — a token endpoint URL, authorizationKey — a resource identifier)
 * are intentionally excluded from this set.
 */
const SENSITIVE_LOG_FIELDS = new Set([
	"password",
	"passwd",
	"clientSecret",
	"basicAuthPassword",
	"camundaCloudClientSecret",
	"secret",
]);

/**
 * Recursively redact credential fields from an object before it is logged.
 * Only fields in SENSITIVE_LOG_FIELDS are redacted; all others pass through.
 */
export function sanitizeForLogging(data: unknown): unknown {
	if (Array.isArray(data)) {
		return data.map(sanitizeForLogging);
	}
	if (data instanceof Error) {
		const sanitized: Record<string, unknown> = {
			name: data.name,
			message: data.message,
			stack: data.stack,
		};
		if (data.cause !== undefined) {
			sanitized.cause = sanitizeForLogging(data.cause);
		}
		// Preserve enumerable fields (e.g. code) with sanitization
		for (const [key, value] of Object.entries(data)) {
			sanitized[key] = SENSITIVE_LOG_FIELDS.has(key)
				? "[REDACTED]"
				: sanitizeForLogging(value);
		}
		return sanitized;
	}
	// Preserve common built-in types that have no useful enumerable properties
	if (data instanceof Date || data instanceof RegExp || data instanceof URL) {
		return data;
	}
	if (isRecord(data)) {
		// fromEntries defines each key, so a `__proto__` key is kept as data.
		return Object.fromEntries(
			Object.entries(data).map(([key, value]) => [
				key,
				SENSITIVE_LOG_FIELDS.has(key)
					? "[REDACTED]"
					: sanitizeForLogging(value),
			]),
		);
	}
	return data;
}

/**
 * Render a single table cell value as a string.
 * Objects and arrays are JSON-stringified; primitives use String().
 */
function renderCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

/**
 * Filter a single object to only include the specified fields.
 * Matching ignores case and non-alphanumeric separators so CLI field names
 * such as `businessId` select human-readable headers such as `Business ID`.
 */
function filterObjectFields(
	obj: Record<string, unknown>,
	fields: string[],
): Record<string, unknown> {
	const normalizeField = (field: string) =>
		field.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
	const normalizedFields = fields.map(normalizeField);
	return Object.fromEntries(
		Object.entries(obj).filter(([key]) =>
			normalizedFields.includes(normalizeField(key)),
		),
	);
}

/** Whether one of `fields` names a top-level field of `data`. */
function namesTopLevelField(
	data: unknown,
	fields: readonly string[] | undefined,
): boolean {
	if (!fields || !isRecord(data)) return false;
	const normalize = (field: string) =>
		field.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
	const keys = new Set(Object.keys(data).map(normalize));
	return fields.some((f) => keys.has(normalize(f.split(".")[0] ?? "")));
}

/**
 * Select dotted paths (`a.b.c`) from a value: each path keeps its nesting,
 * and applies to every element of an array it passes through.
 */
function selectPaths(data: unknown, paths: readonly string[][]): unknown {
	if (Array.isArray(data)) return data.map((item) => selectPaths(item, paths));
	if (!isRecord(data)) return data;
	const normalize = (field: string) =>
		field.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
	// A null-prototype map keeps a JSON key named `__proto__` as a field.
	const out: Record<string, unknown> = Object.create(null);
	for (const [key, value] of Object.entries(data)) {
		const matching = paths.filter(
			(p) => p.length > 0 && normalize(p[0] ?? "") === normalize(key),
		);
		if (matching.length === 0) continue;
		// A path that ends here selects the whole value.
		if (matching.some((p) => p.length === 1)) {
			out[key] = value;
			continue;
		}
		out[key] = selectPaths(
			value,
			matching.map((p) => p.slice(1)),
		);
	}
	return out;
}

/**
 * Apply --fields filtering to arbitrary data.
 * - Array: filter each element's keys
 * - Object: filter object keys
 * - Primitive: return as-is
 *
 * A dotted field (`items.processInstanceKey`) keeps nesting and applies to
 * each element of the arrays on its path. When every field selects inside a
 * list response's `items`, the response's other top-level fields (`page`)
 * are kept.
 */
function filterFields(data: unknown, fields: string[]): unknown {
	if (fields.some((f) => f.includes("."))) {
		const normalize = (field: string) =>
			field.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
		const paths = fields
			.map((f) => f.split(".").filter(Boolean))
			.filter((p) => p.length > 0);
		const selected = selectPaths(data, paths);
		if (
			isRecord(data) &&
			isRecord(selected) &&
			Array.isArray(data.items) &&
			paths.length > 0 &&
			paths.every((p) => normalize(p[0] ?? "") === "items")
		) {
			return Object.fromEntries(
				Object.entries(data).map(([key, value]) => [
					key,
					key === "items" ? selected.items : value,
				]),
			);
		}
		return selected;
	}
	if (Array.isArray(data)) {
		return data.map((item) =>
			isRecord(item) ? filterObjectFields(item, fields) : item,
		);
	}
	if (isRecord(data)) {
		return filterObjectFields(data, fields);
	}
	return data;
}

export type LogWriter = {
	log(...data: unknown[]): void;
	error(...data: unknown[]): void;
};

/**
 * Detect if an error is a connection/network failure when using the local cluster,
 * and return an actionable hint for the user if so.
 */
function getLocalClusterHint(error?: Error): string | undefined {
	if (!error) return undefined;

	// Only emit the hint when the active profile is 'local' (the default) or not set
	// and no CAMUNDA_* env vars are configured (env vars point elsewhere)
	if (c8ctl.activeProfile !== undefined && c8ctl.activeProfile !== "local")
		return undefined;
	if (!c8ctl.activeProfile && resolveEnvBaseUrl()) return undefined;

	const isConnectionError = isNetworkError(error);
	if (!isConnectionError) return undefined;

	return "Hint: Is the local cluster running? Start it with: c8ctl start c8-cluster";
}

/**
 * Return true when the error indicates that a TCP connection could not be established.
 */
function isNetworkError(error: Error): boolean {
	const message = error.message || "";
	// Node.js native fetch surfaces this when the TCP connection is refused
	if (message.toLowerCase().includes("fetch failed")) return true;
	if (isC8ctlError(error)) return error.code === "connection-failed";

	// Check for Node.js system error codes (e.g. ECONNREFUSED). The `code` and
	// `cause` properties are carried by Node's system errors but not declared on
	// the base `Error` type, so read them through a guard rather than a cast.
	const err: unknown = error;
	const code = isRecord(err)
		? typeof err.code === "string"
			? err.code
			: isRecord(err.cause) && typeof err.cause.code === "string"
				? err.cause.code
				: undefined
		: undefined;
	if (code) {
		return [
			"ECONNREFUSED",
			"ENOTFOUND",
			"EHOSTUNREACH",
			"ECONNRESET",
			"ETIMEDOUT",
		].includes(code);
	}
	// Fetch abort (timeout) is also a connectivity issue
	if (error.name === "AbortError") return true;

	return false;
}

const defaultLogWriter: LogWriter = {
	log(...data: unknown[]): void {
		console.log(...data); // codeql[js/clear-text-logging] - oAuthUrl is a token-endpoint URL, not a credential; structured data is sanitized via sanitizeForLogging at call sites (json/table/debug)
	},
	error(...data: unknown[]): void {
		console.error(...data); // codeql[js/clear-text-logging] - oAuthUrl is a token-endpoint URL, not a credential; structured data is sanitized via sanitizeForLogging at call sites (json/table/debug)
	},
};

export class Logger {
	private _debugEnabled: boolean = false;
	private _logWriter: LogWriter;

	constructor(logWriter: LogWriter = defaultLogWriter) {
		this._logWriter = logWriter;

		// Enable debug mode if DEBUG or C8CTL_DEBUG env var is set
		this._debugEnabled =
			process.env.DEBUG === "1" ||
			process.env.DEBUG === "true" ||
			process.env.C8CTL_DEBUG === "1" ||
			process.env.C8CTL_DEBUG === "true";
	}

	get mode(): OutputMode {
		// Always get the mode from c8ctl runtime to ensure it reflects current session state
		return c8ctl.outputMode;
	}

	set mode(mode: OutputMode) {
		// Update the c8ctl runtime when mode is set directly on logger
		c8ctl.outputMode = mode;
	}

	get debugEnabled(): boolean {
		return this._debugEnabled;
	}

	set debugEnabled(enabled: boolean) {
		this._debugEnabled = enabled;
	}

	private _writeLog(...data: unknown[]): void {
		this._logWriter.log(...data);
	}

	private _writeError(...data: unknown[]): void {
		this._logWriter.error(...data);
	}

	/**
	 * Informational message. Hidden by `--quiet` unless `essential` — use
	 * that for a command's answer (e.g. `which profile`) and for hints that
	 * explain a warning or error. `stream` overrides where it is written.
	 */
	info(
		message: string,
		{
			stream,
			essential = false,
		}: { stream?: "stdout" | "stderr"; essential?: boolean } = {},
	): void {
		if (c8ctl.quiet && !essential) return;
		const content =
			this.mode === "text"
				? message
				: JSON.stringify({ status: "info", message });
		const outputStream = stream ?? (this.mode === "text" ? "stdout" : "stderr");
		if (outputStream === "stdout") {
			this._writeLog(content);
		} else {
			this._writeError(content);
		}
	}

	/**
	 * How many warnings and errors this logger has printed. The plugin loader
	 * reads it to notice diagnostics a plugin prints while it loads (#1660).
	 */
	diagnostics = 0;

	warn(message: string): void {
		this.diagnostics++;
		if (this.mode === "text") {
			this._writeError(`⚠ ${message}`);
		} else {
			this._writeError(JSON.stringify({ status: "warning", message }));
		}
	}

	debug(message: string, ...args: unknown[]): void {
		if (this._debugEnabled) {
			const sanitizedArgs = args.map((a) => sanitizeForLogging(a));
			if (this.mode === "text") {
				const timestamp = new Date().toISOString();
				this._writeError(`[DEBUG ${timestamp}] ${message}`, ...sanitizedArgs);
			} else {
				this._writeError(
					JSON.stringify({
						level: "debug",
						message,
						timestamp: new Date().toISOString(),
						args: sanitizedArgs,
					}),
				);
			}
		}
	}

	/**
	 * Success confirmation. Hidden by `--quiet`, except that a `key` is
	 * data (e.g. a new process instance's key): quiet text mode prints it
	 * bare on stdout, and JSON mode keeps the record, which carries it
	 * unless `--fields` names some of the record's fields but not `key`
	 * (e.g. `--fields status`): then the key is left out, with or without
	 * `--quiet`.
	 *
	 * In JSON mode a record with a `key` goes to stdout and one without to
	 * stderr. Set `dataFollows` when the command prints its data after this
	 * record: the record then stays on stderr, so that stdout holds one JSON
	 * document.
	 *
	 * `--fields` selects from the record on stdout, but only when it names one
	 * of its fields: an empty result would lose the key, and a script that
	 * retries creates a duplicate. Records on stderr are never filtered.
	 */
	success(
		message: string,
		key?: string | number,
		{ dataFollows = false }: { dataFollows?: boolean } = {},
	): void {
		if (c8ctl.quiet && key === undefined) return;
		if (c8ctl.quiet && this.mode === "text") {
			this._writeLog(String(key));
			return;
		}
		if (this.mode === "text") {
			if (key !== undefined) {
				this._writeLog(`✓ ${message} [Key: ${key}]`);
			} else {
				this._writeLog(`✓ ${message}`);
			}
		} else if (key !== undefined && !dataFollows) {
			const record = { status: "success", message, key };
			// The record is flat, so a dotted path (`status.detail`) names none
			// of its fields. Drop such paths first: filterObjectFields ignores
			// punctuation and would match `sta.tus` to `status`.
			const names = (c8ctl.fields ?? []).filter((f) => !f.includes("."));
			const selected = filterObjectFields(record, names);
			this._writeLog(
				JSON.stringify(Object.keys(selected).length > 0 ? selected : record),
			);
		} else {
			// JSON.stringify leaves out an undefined `key`.
			this._writeError(JSON.stringify({ status: "success", message, key }));
		}
	}

	error(message: string, error?: Error, options: { code?: string } = {}): void {
		this.diagnostics++;
		if (this.mode === "text") {
			// Error text can carry server or spec text: never print control
			// sequences to the terminal.
			this._writeError(`✗ ${sanitizeTerminalText(message)}`);
			if (error) {
				const urlInfo =
					isNetworkError(error) && c8ctl.resolvedBaseUrl
						? ` (${redactUrl(c8ctl.resolvedBaseUrl)})`
						: "";
				this._writeError(`  ${sanitizeTerminalText(error.message)}${urlInfo}`);
			}
			const hint = getLocalClusterHint(error);
			if (hint) {
				this._writeError(`  ${hint}`);
			}
		} else {
			const output: Record<string, unknown> = { status: "error", message };
			if (options.code !== undefined) output.code = options.code;
			if (error) {
				output.error = error.message;
				// The stable code is the machine-readable part of the error
				// contract; scripts and agents branch on it, not on `error`.
				if (isC8ctlError(error)) {
					output.code = error.code;
					if (error.field !== undefined) output.field = error.field;
					if (error.problem !== undefined) output.problem = error.problem;
					// An unknown outcome names the operation and its attempts, so a
					// script can check whether it was applied before retrying.
					if (error.code === "outcome-unknown" && error.details) {
						const { operationId, attempts } = error.details;
						const details = {
							...(operationId !== undefined ? { operationId } : {}),
							...(attempts !== undefined ? { attempts } : {}),
						};
						if (Object.keys(details).length > 0) output.details = details;
					}
				}
				if (isNetworkError(error) && c8ctl.resolvedBaseUrl) {
					output.url = redactUrl(c8ctl.resolvedBaseUrl);
				}
				if (error.stack) {
					output.stack = error.stack;
				}
			}
			const hint = getLocalClusterHint(error);
			if (hint) {
				output.hint = hint;
			}
			this._writeError(JSON.stringify(output));
		}
	}

	table(data: unknown[]): void {
		const fields = c8ctl.fields;
		// Apply --fields filtering when set (only for object elements)
		const filtered =
			fields && fields.length > 0
				? data.map((obj) =>
						isRecord(obj) ? filterObjectFields(obj, fields) : obj,
					)
				: data;
		// Redact credentials before rendering. sanitizeForLogging returns
		// `unknown`; narrow back to table rows with a guard instead of a cast —
		// non-object rows (which have no columns) are dropped.
		const sanitized = sanitizeForLogging(filtered);
		const filteredData: Record<string, unknown>[] = Array.isArray(sanitized)
			? sanitized.filter(isRecord)
			: [];

		if (this.mode === "text") {
			if (filteredData.length === 0) {
				this._writeLog("No data to display");
				return;
			}

			// Get all unique keys from all objects
			const keys = Array.from(
				new Set(filteredData.flatMap((obj) => Object.keys(obj))),
			);

			// Calculate column widths
			const widths: Record<string, number> = {};
			keys.forEach((key) => {
				widths[key] = Math.max(
					key.length,
					...filteredData.map((obj) => renderCell(obj[key]).length),
				);
			});

			// Print header
			const header = keys.map((key) => key.padEnd(widths[key])).join(" | ");
			this._writeLog(header);
			this._writeLog(keys.map((key) => "-".repeat(widths[key])).join("-+-"));

			// Print rows
			filteredData.forEach((obj) => {
				const row = keys
					.map((key) => renderCell(obj[key]).padEnd(widths[key]))
					.join(" | ");
				this._writeLog(row);
			});
		} else {
			this._writeLog(JSON.stringify(filteredData, null, 2));
		}
	}

	/**
	 * Print `data` as JSON, with `--fields` selecting from it. With
	 * `options.fields` `"preview"` (a dry-run preview, which is a request),
	 * `--fields` selects only when it names a field of the preview; fields
	 * meant for the response (`items.key`) leave the preview whole instead
	 * of emptying it.
	 */
	json(data: unknown, options: { fields?: "preview" } = {}): void {
		const fields =
			options.fields === "preview" && !namesTopLevelField(data, c8ctl.fields)
				? undefined
				: c8ctl.fields;
		// Apply --fields filtering when set
		const filtered =
			fields && fields.length > 0 ? filterFields(data, fields) : data;
		// Redact credentials before serialisation
		const filteredData = sanitizeForLogging(filtered);

		if (this.mode === "text") {
			this._writeLog(JSON.stringify(filteredData, null, 2));
		} else {
			this._writeLog(JSON.stringify(filteredData));
		}
	}

	/**
	 * Write primary command output to stdout as-is, regardless of output mode.
	 * Use this for non-structured content (e.g. XML, plain text).
	 */
	output(content: string): void {
		this._writeLog(content);
	}
}

/**
 * Sort table data by a given column name.
 * If the column doesn't exist, a warning is logged and the original data is returned unchanged.
 */
export type SortOrder = "asc" | "desc";

export function sortTableData<T extends Record<string, unknown>>(
	data: T[],
	sortBy: string | undefined,
	logger: Logger,
	sortOrder: SortOrder = "asc",
): T[] {
	if (!sortBy || data.length === 0) return data;

	// Find actual key using case-insensitive match
	const keys = Object.keys(data[0]);
	const matchedKey = keys.find((k) => k.toLowerCase() === sortBy.toLowerCase());

	if (!matchedKey) {
		logger.warn(
			`Column '${sortBy}' not found in output. Available columns: ${keys.join(", ")}`,
		);
		return data;
	}

	const direction = sortOrder === "desc" ? -1 : 1;

	// Total order: null/undefined always last; otherwise numeric
	// values (finite, non-blank) before non-numeric ones, numbers by value,
	// text by code unit. Ties keep input order (Array.prototype.sort is stable).
	const rank = (v: unknown): { n: number } | { s: string } => {
		const s = String(v);
		const n = s.trim() === "" ? Number.NaN : Number(s);
		return Number.isFinite(n) ? { n } : { s };
	};
	return [...data].sort((a, b) => {
		const va = a[matchedKey];
		const vb = b[matchedKey];
		const aMissing = va === undefined || va === null;
		const bMissing = vb === undefined || vb === null;
		if (aMissing || bMissing)
			return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
		const ra = rank(va);
		const rb = rank(vb);
		let cmp: number;
		if ("n" in ra && "n" in rb) cmp = ra.n - rb.n;
		else if ("n" in ra) cmp = -1;
		else if ("n" in rb) cmp = 1;
		else if ("s" in ra && "s" in rb)
			cmp = ra.s < rb.s ? -1 : ra.s > rb.s ? 1 : 0;
		else cmp = 0;
		return cmp * direction;
	});
}

// Singleton instance to be used across the CLI
let loggerInstance: Logger | null = null;

export function getLogger(mode?: OutputMode): Logger {
	if (!loggerInstance) {
		loggerInstance = new Logger();
	}
	// Note: mode parameter is deprecated - logger now always reflects c8ctl.outputMode
	// If mode is provided, update c8ctl.outputMode for backwards compatibility
	if (mode !== undefined) {
		c8ctl.outputMode = mode;
	}
	return loggerInstance;
}
