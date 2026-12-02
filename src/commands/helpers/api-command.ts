/**
 * The generic handler of generated API commands
 * (`c8ctl <namespace> <resource> <verb>`), shared by every API catalogue
 * (`cluster-api`, `hub`). An API plugs in through an `ApiCommandDescriptor`:
 * its catalogue, its help, and how a command's input is completed, previewed
 * and sent.
 *
 * Path parameters are positionals, query parameters are flags and the body
 * is `--body` (JSON, or `@file`). The command builds one client input; the
 * same value is sent, or previewed by `--dry-run`, so the two cannot drift.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { C8ctlError, type Logger } from "../../core/index.ts";
import {
	type CommandContext,
	type CommandResult,
	defineCommand,
} from "../../framework/index.ts";
import type { ApiCatalog, ApiCommand } from "../../utils/index.ts";

/** A request as `--dry-run` shows it. */
export interface ApiRequestPreview {
	readonly method: string;
	readonly url: string;
	readonly body?: unknown;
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
	/** The request `input` makes, built from the SDK's operation map. */
	preview(
		ctx: CommandContext,
		command: ApiCommand,
		input: Record<string, unknown>,
	): ApiRequestPreview;
	/** Send the request; failures become `C8ctlError`s. */
	send(
		ctx: CommandContext,
		command: ApiCommand,
		input: Record<string, unknown>,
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

/** Parse `--body`: inline JSON, or `@<path>` to read JSON from a file. */
function parseBody(raw: string): Record<string, unknown> {
	const text = raw.startsWith("@")
		? readUserFile(raw.slice(1), "body").toString("utf8")
		: raw;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw invalid(
			`--body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			"body",
		);
	}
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
		if (!accepted.has(flag) && fileList(values[flag]).length > 0) {
			throw invalid(`'${name}' does not take --${flag}`, flag);
		}
	}
	const parts: Record<string, unknown> = {};
	for (const field of command.fileFields) {
		const paths = fileList(values[field.flag]);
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
 * The flattened client-method input of a command: path parameters, query
 * parameters and body fields in one object, as the SDK clients take it.
 */
export function apiInput({
	catalog,
	command,
	args,
	values,
}: {
	catalog: ApiCatalog;
	command: ApiCommand;
	args: readonly string[];
	values: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
	const name = `${catalog.namespace} ${command.command.join(" ")}`;
	if (args.length < command.positionals.length) {
		const missing = command.positionals.slice(args.length);
		throw invalid(
			`Missing ${missing.map((p) => `<${p}>`).join(" ")} for '${name}'. Usage: c8ctl ${name} ${command.positionals.map((p) => `<${p}>`).join(" ")}`,
			missing[0],
		);
	}
	if (args.length > command.positionals.length) {
		throw invalid(
			`Unexpected argument(s) for '${name}': ${args.slice(command.positionals.length).join(" ")}`,
		);
	}
	const accepted = new Set(command.queryFlags.map((q) => q.flag));
	for (const flag of catalog.queryFlags().keys()) {
		if (values[flag] !== undefined && !accepted.has(flag)) {
			throw invalid(`'${name}' does not take --${flag}`, flag);
		}
	}
	const input: Record<string, unknown> = {};
	if (typeof values.body === "string") {
		if (!command.hasBody) {
			throw invalid(`'${name}' does not take a request body`, "body");
		}
		Object.assign(input, parseBody(values.body));
	}
	Object.assign(input, fileParts(catalog, command, name, values));
	command.positionals.forEach((param, i) => {
		input[param] = args[i];
	});
	for (const q of command.queryFlags) {
		const value = values[q.flag];
		if (typeof value === "string") input[q.param] = value;
		else if (q.required) {
			throw invalid(`--${q.flag} is required for '${name}'`, q.flag);
		}
	}
	return input;
}

/** Look up a client method by name and call it; a missing method is an error. */
export function callClientMethod(
	client: object,
	command: ApiCommand,
	args: readonly unknown[],
): Promise<unknown> {
	const method: unknown = Reflect.get(client, command.clientMethod);
	if (typeof method !== "function") {
		throw invalid(
			`The SDK has no client method ${command.clientMethod} for operation ${command.operationId}`,
		);
	}
	return Promise.resolve(Reflect.apply(method, client, [...args]));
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
	return { kind: "get", data: result };
}

/** The handler of every generated command under one namespace verb. */
export function defineApiCommand(
	verb: "cluster-api" | "hub",
	descriptor: ApiCommandDescriptor,
) {
	const { catalog } = descriptor;
	return defineCommand(verb, "", async (ctx, flags) => {
		const words = ctx.resource
			? [ctx.resource, ...ctx.positionals]
			: ctx.positionals;
		if (words.length === 0) {
			descriptor.showHelp(ctx.logger);
			return undefined;
		}
		if (words[0] === "catalog") {
			descriptor.showHelp(ctx.logger, { json: true });
			return undefined;
		}
		const match = catalog.find(words);
		if (!match) {
			throw invalid(
				`Unknown ${verb} command: ${words.join(" ")}. Run 'c8ctl ${verb} --help' for the list.`,
			);
		}
		const { command } = match;
		const raw = apiInput({ catalog, command, args: match.args, values: flags });
		const input = descriptor.prepare?.(ctx, command, raw) ?? raw;
		if (ctx.isDryRun) {
			// The preview splits the same input the client is sent.
			const { method, url, body } = descriptor.preview(ctx, command, input);
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: `${verb} ${command.command.join(" ")}`,
					method,
					url,
					...(body !== undefined && { body: previewBody(body) }),
				},
			};
		}
		return renderResponse(command, await descriptor.send(ctx, command, input));
	});
}
