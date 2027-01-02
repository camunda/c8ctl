/**
 * The generic handler of generated API commands
 * (`c8ctl <namespace> <resource> <verb>`), shared by every API catalogue
 * (`cluster-api`, `hub`). An API plugs in through an `ApiCommandDescriptor`:
 * its catalogue, its help, and how a command's input is completed, previewed
 * and sent.
 *
 * Parameters and body fields may be positionals; query parameters are flags
 * and the body may also be supplied as `--body` (JSON, or `@file`). The
 * command builds one client input; the same value is sent or previewed by
 * `--dry-run`, so the two cannot drift.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
	C8ctlError,
	isRecord,
	type Logger,
	redactNamedFields,
} from "../../core/index.ts";
import {
	type CommandContext,
	type CommandOptions,
	type CommandResult,
	defineCommand,
	type LoginTarget,
} from "../../framework/index.ts";
import {
	type ApiBodyFlag,
	type ApiCatalog,
	type ApiCommand,
	createSecretFile,
	type DiscardOutcome,
	discardSecretFile,
	isRefreshableApiCatalog,
	isVersionNewer,
	positionalLabels,
	type SecretFile,
	sanitizeTerminalText,
	versionedInputs,
	writeSecretFile,
} from "../../utils/index.ts";

/** A request as `--dry-run` shows it. */
export interface ApiRequestPreview {
	readonly method: string;
	readonly url: string;
	readonly body?: unknown;
	/** Set when the request would use a stored login. */
	readonly loginTarget?: LoginTarget;
}

/** How one API's generated commands are completed, previewed and sent. */
export interface ApiCommandDescriptor {
	readonly catalog: ApiCatalog;
	/** Show the command list (or, with `json`, the catalog as JSON). */
	showHelp(logger: Logger, options?: { json?: boolean }): void;
	/** Complete the client input before it is previewed or sent (e.g. defaults). */
	prepare?(
		ctx: CommandContext,
		command: ApiCommand,
		input: Record<string, unknown>,
	): Record<string, unknown>;
	/**
	 * The request `input` makes, built from the SDK's operation map. `parts`
	 * is the same input before flattening, for an API that keeps the body
	 * apart from the parameters.
	 */
	preview(
		ctx: CommandContext,
		command: ApiCommand,
		input: Record<string, unknown>,
		parts: ApiInputParts,
	): ApiRequestPreview | Promise<ApiRequestPreview>;
	/**
	 * `c8ctl <namespace> refresh`: rebuild the catalogue from a newer spec
	 * (or `--reset` it to the SDK's).
	 */
	refresh?(
		ctx: CommandContext,
		flags: Readonly<Record<string, unknown>>,
	): Promise<CommandResult>;
	/**
	 * The version of the target server, to warn about fields it predates.
	 * Called only when the command uses a field that states a version;
	 * `undefined` (or a failure) skips the warning.
	 */
	serverVersion?(ctx: CommandContext): Promise<string | undefined>;
	/**
	 * The response fields of `command` that carry a one-time secret. A
	 * command with such fields requires `--secret-file <path>`: the secret is
	 * saved there (mode 0600) and redacted from the output.
	 */
	secretFields?(command: ApiCommand): readonly string[];
	/**
	 * The response as the CLI renders it, with secret values the response
	 * carries under names it does not fix (e.g. user-named secrets) redacted.
	 * Only the rendering: the service result is unchanged.
	 */
	redactResponse?(command: ApiCommand, result: unknown): unknown;
	/** Send the request; failures become `C8ctlError`s. */
	send(
		ctx: CommandContext,
		command: ApiCommand,
		input: Record<string, unknown>,
		parts: ApiInputParts,
	): Promise<unknown>;
}

function invalid(message: string, field?: string): C8ctlError {
	return new C8ctlError("invalid-input", message, field ? { field } : {});
}

/** Read a file the user named; an unreadable file is invalid input for `field`. */
function readUserFile(path: string, field: string): Buffer {
	try {
		return readFileSync(path);
	} catch (error) {
		throw invalid(
			`Cannot read --${field} file ${path}: ${error instanceof Error ? error.message : String(error)}`,
			field,
		);
	}
}

/**
 * `JSON.parse` that refuses an integer literal c8ctl cannot send exactly,
 * instead of rounding it: one beyond ±Number.MAX_SAFE_INTEGER written with
 * more than 15 significant digits, or one that overflows (see
 * `losesIntegerPrecision`). The bound is Number.MAX_SAFE_INTEGER, not int64.
 */
function parseExactJson(text: string, field: string): unknown {
	const reviver = (
		key: string,
		value: unknown,
		context?: { source?: string },
	): unknown => {
		const source = context?.source;
		if (
			typeof value === "number" &&
			source !== undefined &&
			losesIntegerPrecision(source, value)
		) {
			throw new UnsafeIntegerError(source, key);
		}
		return value;
	};
	try {
		return JSON.parse(text, reviver);
	} catch (error) {
		if (error instanceof UnsafeIntegerError) {
			throw invalid(unsafeIntegerMessage(`--${field}`), field);
		}
		// The parser's message quotes the input, which can carry a secret:
		// report the syntax error without it.
		throw invalid(`--${field} is not valid JSON`, field);
	}
}

/**
 * Whether the numeric literal `source` cannot be sent exactly: it overflows
 * to a non-finite double (sent as `null`), or it denotes an integer outside
 * the safe range written with more significant digits than a double holds,
 * however it is spelled (`9007199254740993`, `9007199254740993.0`,
 * `.9007199254740993e16`). Such an integer is refused even when the double
 * equals it, because `JSON.stringify` may print it differently
 * (`1000000000000000128` is sent as `1000000000000000100`). Non-integer
 * literals and short scientific values (`1e20`, `6.02e23`) are accepted.
 */
function losesIntegerPrecision(source: string, value: number): boolean {
	if (!Number.isFinite(value)) return true;
	if (Number.isSafeInteger(value)) return false;
	const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(source);
	if (!m) return false;
	const [, , intPart = "", frac = "", expText = "0"] = m;
	if (intPart === "" && frac === "") return false;
	let mantissa = (intPart + frac).replace(/^0+(?=\d)/, "");
	let exp = Number(expText) - frac.length;
	while (exp < 0 && mantissa.length > 1 && mantissa.endsWith("0")) {
		mantissa = mantissa.slice(0, -1);
		exp++;
	}
	if (exp < 0) return false; // a fraction remains: not an integer literal
	// A literal with at most 15 significant digits (`1e300`, `6.02e23`) is
	// scientific shorthand: the double nearest to it is what was meant.
	return mantissa.replace(/^0+/, "").replace(/0+$/, "").length > 15;
}

class UnsafeIntegerError extends Error {
	readonly source: string;
	constructor(source: string, key: string) {
		super(`unsafe integer at ${key}`);
		this.source = source;
	}
}

/**
 * The literal itself is never quoted: an unquoted digits-only secret in
 * `--body` or a flag would otherwise reach stderr.
 */
function unsafeIntegerMessage(where: string): string {
	return `${where}: a number is not finite or is outside the range c8ctl can send exactly (beyond ±${Number.MAX_SAFE_INTEGER} only with at most 15 significant digits)`;
}

/** Parse `--body`: inline JSON, or `@<path>` to read JSON from a file. */
function parseBody(raw: string): Record<string, unknown> {
	const text = raw.startsWith("@")
		? readUserFile(raw.slice(1), "body").toString("utf8")
		: raw;
	const parsed = parseExactJson(text, "body");
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw invalid("--body must be a JSON object", "body");
	}
	return Object.fromEntries(Object.entries(parsed));
}

function fileList(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return Array.isArray(value)
		? value.filter((v): v is string => typeof v === "string")
		: [];
}

/**
 * The file uploads of a multipart command, as the SDK's `File` parts: each
 * body field is filled from its own flag (`--file`, or e.g. `--readme`).
 */
function fileParts(
	catalog: ApiCatalog,
	command: ApiCommand,
	name: string,
	values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	const accepted = new Set(command.fileFields.map((f) => f.flag));
	for (const flag of catalog.fileFlags().keys()) {
		if (!accepted.has(flag) && fileList(own(values, flag)).length > 0) {
			throw invalid(`'${name}' does not take --${flag}`, flag);
		}
	}
	const parts = nameMap();
	for (const field of command.fileFields) {
		const paths = fileList(own(values, field.flag));
		if (paths.length === 0) {
			throw invalid(`--${field.flag} is required for '${name}'`, field.flag);
		}
		if (!field.multiple && paths.length > 1) {
			throw invalid(`'${name}' takes exactly one --${field.flag}`, field.flag);
		}
		const files = paths.map(
			(path) =>
				new File([readUserFile(path, field.flag)], basename(path), {
					type: "application/octet-stream",
				}),
		);
		parts[field.name] = field.multiple ? files : files[0];
	}
	return parts;
}

/** A dry-run body with uploaded files shown by name and size. */
function previewBody(body: unknown): unknown {
	if (body instanceof File) return { file: body.name, size: body.size };
	if (Array.isArray(body)) return body.map(previewBody);
	if (typeof body === "object" && body !== null) {
		return Object.fromEntries(
			Object.entries(body).map(([k, v]) => [k, previewBody(v)]),
		);
	}
	return body;
}

/**
 * The own value of `key` in `record`: a parameter named like an inherited
 * property (`constructor`, `toString`, `__proto__`) is not read from the
 * prototype.
 */
function own(record: Readonly<Record<string, unknown>>, key: string): unknown {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** A map keyed by spec-derived names: no prototype, so `__proto__` is a key. */
function nameMap(): Record<string, unknown> {
	return Object.create(null);
}

/** The value of a body field flag, parsed by the field's type. */
function bodyFlagValue(f: ApiBodyFlag, raw: string): unknown {
	// A scalar flag never turns the text `null` into JSON null: a string
	// field gets the string "null". JSON null comes only from JSON input.
	if (f.type === "string") return raw;
	if (f.type === "integer" || f.type === "number") {
		const pattern =
			f.type === "integer"
				? /^-?\d+$/
				: /^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
		const n = Number(raw);
		if (!pattern.test(raw.trim()) || Number.isNaN(n)) {
			throw invalid(`--${f.flag} must be a ${f.type}`, f.flag);
		}
		if (losesIntegerPrecision(raw, n)) {
			throw invalid(unsafeIntegerMessage(`--${f.flag}`), f.flag);
		}
		return n;
	}
	if (f.type === "boolean") {
		if (raw === "true") return true;
		if (raw === "false") return false;
		throw invalid(`--${f.flag} must be true or false`, f.flag);
	}
	if (f.type === "union") {
		// A union may take a plain string: a value that is not JSON is sent
		// as one, and the cluster validates it against the variants.
		try {
			JSON.parse(raw);
		} catch {
			return raw;
		}
	}
	const parsed = parseExactJson(raw, f.flag);
	// JSON null is refused only where the schema is known to refuse it; a
	// flag from a field tree cached before nullability was recorded keeps
	// accepting it.
	if (parsed === null && f.nullable === false) {
		throw invalid(`--${f.flag} does not take null`, f.flag);
	}
	return parsed;
}

/** The body fields given as flags, or undefined when none is. */
function bodyFlagValues(
	command: ApiCommand,
	values: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
	let fields: Record<string, unknown> | undefined;
	for (const f of command.bodyFlags) {
		const value = own(values, f.flag);
		if (value === undefined) continue;
		// An empty string is a value of a string field, not a missing one.
		if (
			typeof value !== "string" ||
			(value === "" && f.type !== "string" && f.type !== "union")
		) {
			throw invalid(`--${f.flag} needs a value`, f.flag);
		}
		fields ??= nameMap();
		fields[f.field] = bodyFlagValue(f, value);
	}
	return fields;
}

/** A command's input before flattening. */
export interface ApiInputParts {
	/** Positional parameters (path, query or body-bound), by name. */
	readonly params: Record<string, unknown>;
	/**
	 * Query parameters given as flags, by name: kept apart from `params` so a
	 * query parameter may share a path parameter's name.
	 */
	readonly query: Record<string, unknown>;
	/** The parsed `--body`, when given (even `{}`). */
	readonly body?: Record<string, unknown>;
	/** Multipart file fields. */
	readonly files: Record<string, unknown>;
}

/**
 * The flattened client-method input of a command: path parameters, query
 * parameters and body fields in one object, as the SDK clients take it.
 */
export function apiInput(
	args: Parameters<typeof apiInputParts>[0],
): Record<string, unknown> {
	return flatten(apiInputParts(args));
}

function flatten(parts: ApiInputParts): Record<string, unknown> {
	return Object.assign(
		nameMap(),
		parts.body,
		parts.files,
		parts.query,
		parts.params,
	);
}

/** The input of a command: its parameters, body and files, apart. */
export function apiInputParts({
	catalog,
	command,
	args,
	values,
}: {
	catalog: ApiCatalog;
	command: ApiCommand;
	args: readonly string[];
	values: Readonly<Record<string, unknown>>;
}): ApiInputParts {
	const name = `${catalog.namespace} ${command.command.join(" ")}`;
	const usage = `Usage: c8ctl ${name} ${positionalLabels(command).join(" ")}`;
	// A variadic last positional takes every remaining argument.
	const variadic = command.variadic ? command.positionals.at(-1) : undefined;
	const variadicFlag =
		variadic === undefined
			? undefined
			: command.bodyFlags.find((f) => f.field === variadic)?.flag;
	const variadicByFlag =
		variadicFlag !== undefined && own(values, variadicFlag) !== undefined;
	// The variadic positional's flag fills it, so it needs no argument then.
	const fixed =
		variadic === undefined
			? command.positionals.length
			: command.positionals.length - 1;
	const needed = variadic === undefined || variadicByFlag ? fixed : fixed + 1;
	if (args.length < needed) {
		const missing = command.positionals.slice(args.length, needed);
		throw invalid(
			`Missing ${positionalLabels(command).slice(args.length, needed).join(" ")} for '${name}'. ${usage}`,
			missing[0],
		);
	}
	if (variadic === undefined && args.length > command.positionals.length) {
		throw invalid(
			`Unexpected argument(s) for '${name}': ${args.slice(command.positionals.length).join(" ")}`,
		);
	}
	const accepted = new Set([
		...command.queryFlags.map((q) => q.flag),
		...command.bodyFlags.map((f) => f.flag),
	]);
	for (const flag of [
		...catalog.queryFlags().keys(),
		...catalog.bodyFlags().keys(),
	]) {
		if (own(values, flag) !== undefined && !accepted.has(flag)) {
			throw invalid(`'${name}' does not take --${flag}`, flag);
		}
	}
	if (typeof values.body === "boolean" || values.body === "") {
		throw invalid("--body needs a value: JSON, or @<file>", "body");
	}
	let body: Record<string, unknown> | undefined;
	if (typeof values.body === "string") {
		if (!command.hasBody) {
			throw invalid(`'${name}' does not take a request body`, "body");
		}
		body = parseBody(values.body);
	}
	const fieldValues = bodyFlagValues(command, values);
	if (fieldValues) {
		// `--body` wins over a body field flag on conflict.
		body = Object.assign(nameMap(), fieldValues, body);
	}
	const files = fileParts(catalog, command, name, values);
	const params = nameMap();
	command.positionals.forEach((param, i) => {
		if (param === variadic) {
			// The flag wins over the arguments on conflict.
			if (!variadicByFlag && args.length > i) params[param] = args.slice(i);
		} else params[param] = args[i];
	});
	const query = nameMap();
	for (const q of command.queryFlags) {
		const value = own(values, q.flag);
		if (typeof value === "boolean" || value === "") {
			throw invalid(`--${q.flag} needs a value`, q.flag);
		}
		if (typeof value === "string") query[q.param] = value;
		else if (
			q.required &&
			!(params[q.param] !== undefined && !command.path.includes(`{${q.param}}`))
		) {
			// A required query parameter is supplied only by a positional bound
			// to the query, not by a path parameter of the same name.
			throw invalid(`--${q.flag} is required for '${name}'`, q.flag);
		}
	}
	return { params, query, ...(body !== undefined && { body }), files };
}

function isBinary(value: unknown): value is Blob | ArrayBuffer | Uint8Array {
	return (
		value instanceof ArrayBuffer ||
		value instanceof Uint8Array ||
		(typeof Blob !== "undefined" && value instanceof Blob)
	);
}

async function writeBinary(value: Blob | ArrayBuffer | Uint8Array) {
	const bytes =
		value instanceof Uint8Array
			? value
			: new Uint8Array(
					value instanceof ArrayBuffer ? value : await value.arrayBuffer(),
				);
	process.stdout.write(bytes);
}

/** Render the response of a generated command. */
async function renderResponse(
	command: ApiCommand,
	result: unknown,
): Promise<CommandResult> {
	if (isBinary(result)) {
		await writeBinary(result);
		return { kind: "none" };
	}
	if (typeof result === "string") return { kind: "raw", content: result };
	if (result === undefined || result === null || result === "") {
		return {
			kind: "success",
			message: `${command.summary || command.operationId} succeeded`,
		};
	}
	return { kind: "get", data: withoutSdkInternals(command, result) };
}

/**
 * The SDK enriches each activated job with its own `log` and `clock`
 * objects (and an `acknowledged` flag): they are not REST response
 * fields, so they are not printed.
 */
const SDK_JOB_INTERNALS = new Set(["log", "clock", "acknowledged"]);

function withoutSdkInternals(command: ApiCommand, result: unknown): unknown {
	if (command.operationId !== "activateJobs" || !isRecord(result)) {
		return result;
	}
	const { jobs } = result;
	if (!Array.isArray(jobs)) return result;
	return {
		...result,
		jobs: jobs.map((job: unknown) =>
			isRecord(job)
				? Object.fromEntries(
						Object.entries(job).filter(
							([key, value]) =>
								!SDK_JOB_INTERNALS.has(key) && typeof value !== "function",
						),
					)
				: job,
		),
	};
}

/**
 * Run one generated command of a namespace: `words` are the command words
 * and positionals after the namespace verb.
 */
export async function runApiCommand(
	verb: string,
	descriptor: ApiCommandDescriptor,
	ctx: CommandContext,
	words: readonly string[],
	flags: Readonly<Record<string, unknown>>,
): Promise<CommandResult | undefined> {
	const { catalog } = descriptor;
	if (words.length === 0) {
		descriptor.showHelp(ctx.logger);
		return undefined;
	}
	if (words.length === 1 && words[0] === "catalog") {
		descriptor.showHelp(ctx.logger, { json: true });
		return undefined;
	}
	if (words.length === 1 && words[0] === "refresh" && descriptor.refresh) {
		return descriptor.refresh(ctx, flags);
	}
	if (isRefreshableApiCatalog(catalog)) {
		const origin = catalog.origin();
		if (origin.kind === "sdk" && origin.warning)
			ctx.logger.warn(origin.warning);
	}
	const match = catalog.find(words);
	if (!match) {
		throw invalid(
			`Unknown ${verb} command: ${words.join(" ")}. Run 'c8ctl ${verb} --help' for the list.`,
		);
	}
	const { command } = match;
	const parts = apiInputParts({
		catalog,
		command,
		args: match.args,
		values: flags,
	});
	const raw = flatten(parts);
	const input = descriptor.prepare?.(ctx, command, raw) ?? raw;
	if (ctx.isDryRun) {
		// The preview splits the same input the client is sent.
		const { method, url, body, loginTarget } = await descriptor.preview(
			ctx,
			command,
			input,
			parts,
		);
		return {
			kind: "dryRun",
			info: {
				dryRun: true,
				command: `${verb} ${command.command.join(" ")}`,
				method,
				url,
				...(body !== undefined && { body: previewBody(body) }),
			},
			loginTarget,
		};
	}
	const secretFields = descriptor.secretFields?.(command) ?? [];
	const secretFile = openSecretFileFlag(verb, command, secretFields, flags);
	await warnNewerFields(descriptor, ctx, command, parts);
	if (!secretFile) {
		const result = await descriptor.send(ctx, command, input, parts);
		return renderResponse(
			command,
			descriptor.redactResponse
				? descriptor.redactResponse(command, result)
				: result,
		);
	}
	// Once the request is handed off, Console may already have issued the
	// secret: Ctrl+C or a termination signal must not end the process before
	// it is saved or its loss reported.
	const releaseInterrupt = deferInterrupt(ctx);
	try {
		return await sendAndSaveSecret(
			ctx,
			verb,
			command,
			descriptor,
			input,
			parts,
			secretFields,
			secretFile,
		);
	} finally {
		releaseInterrupt();
	}
}

/**
 * The signals held while a secret is in flight, with the exit code each one
 * gives (128 + its number). Windows has no SIGTERM to handle.
 */
const HELD_SIGNALS: ReadonlyMap<NodeJS.Signals, number> = new Map<
	NodeJS.Signals,
	number
>([
	["SIGINT", 130],
	["SIGHUP", 129],
	...(process.platform === "win32"
		? []
		: [["SIGTERM", 143] satisfies [NodeJS.Signals, number]]),
]);

/**
 * Hold SIGINT, SIGTERM and SIGHUP until the returned release is called: a
 * signal in between is reported, not acted on, and the exit code names the
 * first one. fetch's own header and body timeouts still bound the wait.
 */
function deferInterrupt(ctx: CommandContext): () => void {
	let exitCode: number | undefined;
	const onInterrupt = (signal: NodeJS.Signals) => {
		if (exitCode === undefined) {
			exitCode = HELD_SIGNALS.get(signal);
			ctx.logger.warn(
				"Interrupt received: waiting for the credential-issuing request to finish so its secret is saved or its loss reported.",
			);
		}
	};
	for (const signal of HELD_SIGNALS.keys()) process.on(signal, onInterrupt);
	return () => {
		for (const signal of HELD_SIGNALS.keys()) {
			process.removeListener(signal, onInterrupt);
		}
		if (exitCode === undefined) return;
		process.exitCode = exitCode;
		// A failed request is rendered by the error handler, which calls
		// process.exit(1): keep the interrupt status on that path too.
		process.once("exit", () => {
			process.exitCode = exitCode;
		});
	};
}

async function sendAndSaveSecret(
	ctx: CommandContext,
	verb: string,
	command: ApiCommand,
	descriptor: ApiCommandDescriptor,
	input: Parameters<ApiCommandDescriptor["send"]>[2],
	parts: Parameters<ApiCommandDescriptor["send"]>[3],
	secretFields: Parameters<typeof openSecretFileFlag>[2],
	secretFile: SecretFile,
): Promise<CommandResult | undefined> {
	let result: unknown;
	try {
		result = await descriptor.send(ctx, command, input, parts);
	} catch (error) {
		const kept = keptNotice(discardSecretFile(secretFile), secretFile, false);
		// No definite answer (timeout, connection lost after sending): the
		// secret may have been issued, and it was not saved.
		if (error instanceof C8ctlError && error.code === "outcome-unknown") {
			throw new C8ctlError(
				"outcome-unknown",
				`${error.message} '${verb} ${command.command.join(" ")}' may have succeeded and issued a new secret, which was NOT saved to ${secretFile.path}: ${lostSecretRecovery(command, true)}${kept}`,
				{
					...(error.field !== undefined && { field: error.field }),
					...(error.problem !== undefined && { problem: error.problem }),
					...(error.details !== undefined && { details: error.details }),
				},
			);
		}
		if (kept !== "" && error instanceof Error) error.message += kept;
		throw error;
	}
	return renderResponse(
		command,
		saveSecrets(ctx, verb, command, secretFields, secretFile, result),
	);
}

const SECRET_FILE_FLAG = "secret-file";

/**
 * The note for a secret file c8ctl left in place: its directory lets other
 * users replace entries, so removing it by path could delete their file.
 */
function keptNotice(
	outcome: DiscardOutcome,
	file: SecretFile,
	mayHoldSecret: boolean,
): string {
	if (outcome !== "kept") return "";
	return ` c8ctl did not remove ${file.path}, because other users can change its directory; delete it yourself${mayHoldSecret ? " (it may hold part of the secret)" : ""}.`;
}

/**
 * What to do about a secret that was (or may have been) issued but not
 * saved. A create has no rotation: the created resource is found and
 * deleted before a replacement is created. Anything else is rotated again.
 */
function lostSecretRecovery(command: ApiCommand, uncertain: boolean): string {
	if (command.verb === "create") {
		return uncertain
			? `list the ${command.resource} entries to check whether it was created, and if it was, delete it before creating a replacement.`
			: `delete the created ${command.resource} and create a replacement.`;
	}
	return uncertain
		? "check the credential, or rotate it again."
		: "rotate it again.";
}

/**
 * Create the `--secret-file` of a command whose response carries a secret,
 * before anything is sent: without the flag, or when the file exists or
 * cannot be created, the command is refused and no request is sent.
 */
function openSecretFileFlag(
	verb: string,
	command: ApiCommand,
	secretFields: readonly string[],
	flags: Readonly<Record<string, unknown>>,
): SecretFile | undefined {
	const name = `${verb} ${command.command.join(" ")}`;
	const value = own(flags, SECRET_FILE_FLAG);
	if (secretFields.length === 0) {
		if (value !== undefined) {
			throw invalid(
				`'${name}' does not take --${SECRET_FILE_FLAG}: its response carries no secret`,
				SECRET_FILE_FLAG,
			);
		}
		return undefined;
	}
	if (typeof value !== "string" || value === "") {
		throw invalid(
			`'${name}' returns a secret (${secretFields.join(", ")}) that is shown only once and is never printed. Pass --${SECRET_FILE_FLAG} <path> to save it to a new file; nothing was sent.`,
			SECRET_FILE_FLAG,
		);
	}
	try {
		return createSecretFile(value);
	} catch (error) {
		const code = isRecord(error) ? error.code : undefined;
		throw invalid(
			code === "EEXIST" || code === "ELOOP"
				? `--${SECRET_FILE_FLAG} ${value} already exists; c8ctl never overwrites a secret file. Name a new file; nothing was sent.`
				: `Cannot create --${SECRET_FILE_FLAG} ${value}: ${error instanceof Error ? error.message : String(error)}. Nothing was sent.`,
			SECRET_FILE_FLAG,
		);
	}
}

/**
 * Write the secret of `result` to `file`, and return `result` with the
 * secret redacted and the file named (`secretFile`). A failed write is
 * reported without the secret: it was issued but not saved.
 */
function saveSecrets(
	ctx: CommandContext,
	verb: string,
	command: ApiCommand,
	secretFields: readonly string[],
	file: SecretFile,
	result: unknown,
): unknown {
	const record = isRecord(result) ? result : {};
	const values = secretFields
		.map((field) => own(record, field))
		.filter((v): v is string => typeof v === "string" && v !== "");
	try {
		if (values.length === 0) {
			throw new Error("the response carries no secret");
		}
		writeSecretFile(file, values.join("\n"));
	} catch (error) {
		const kept = keptNotice(discardSecretFile(file), file, true);
		const message = `'${verb} ${command.command.join(" ")}' succeeded and the secret was issued, but it was NOT saved to ${file.path}: ${error instanceof Error ? error.message : String(error)}. It cannot be shown again: ${lostSecretRecovery(command, false)}${kept}`;
		// JSON output carries the stable code and field; text output says it once.
		ctx.logger.error(
			message,
			ctx.logger.mode === "text"
				? undefined
				: new C8ctlError("secret-not-saved", message, {
						field: SECRET_FILE_FLAG,
					}),
		);
		process.exitCode = 1;
		return redactNamedFields(record, secretFields);
	}
	return { ...redactNamedFields(record, secretFields), secretFile: file.path };
}

/**
 * Warn when the command uses a field or query parameter that the spec says
 * was added in a newer server version than the target runs.
 */
async function warnNewerFields(
	descriptor: ApiCommandDescriptor,
	ctx: CommandContext,
	command: ApiCommand,
	parts: ApiInputParts,
): Promise<void> {
	if (!descriptor.serverVersion) return;
	const used = versionedInputs(command, parts);
	if (used.length === 0) return;
	let server: string | undefined;
	try {
		server = await descriptor.serverVersion(ctx);
	} catch {
		return;
	}
	if (!server) return;
	const product = descriptor.catalog.versionProduct;
	for (const u of used) {
		if (isVersionNewer(u.addedInVersion, server) !== true) continue;
		const warning = `${u.label} needs ${product ? `${product} ` : "version "}${u.addedInVersion} or later; the cluster runs ${server}. It may reject or ignore it.`;
		ctx.logger.warn(sanitizeTerminalText(warning));
	}
}

/** The handler of every generated command under one namespace verb. */
export function defineApiCommand(
	verb: "cluster-api" | "hub" | "console",
	descriptor: ApiCommandDescriptor,
	options: CommandOptions = {},
) {
	return defineCommand(
		verb,
		"",
		async (ctx, flags) =>
			runApiCommand(
				verb,
				descriptor,
				ctx,
				ctx.resource ? [ctx.resource, ...ctx.positionals] : ctx.positionals,
				flags,
			),
		options,
	);
}
