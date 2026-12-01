/**
 * `c8ctl saas <resource> <verb>` for every Hub Public API v2 operation,
 * generated at runtime from `@camunda8/hub-api` metadata.
 *
 * - Commands come from `specMetadata`: one per operation, named by the
 *   bundler's `cli` object (which honours `x-cli` overrides in the Hub spec).
 *   No operation is listed by hand, so a new SDK operation is a new command.
 * - `cli.positional` names the path parameters given as positional arguments.
 *   Everything else (remaining path parameters, query parameters and the
 *   request body fields) comes from `--input '<json>'` or `--input @file.json`,
 *   in the SDK's flattened input shape.
 * - `--dry-run` prints `{ dryRun, command, method, url, body? }` (the shape of
 *   the cluster commands' dry run) from the SDK operation map, built from the
 *   same input that the real call sends. It needs no login.
 */

import { readFileSync } from "node:fs";
import type { HubClient } from "@camunda8/hub-api";
import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/hub-api/operations";
import {
	type SpecOperationCli,
	specMetadata,
} from "@camunda8/hub-api/spec-metadata";
import { isRecord } from "./jwt.ts";
import { publicApiError } from "./publicapi.ts";

export interface HubCommand {
	/** SDK operation (also the HubClient method name). */
	operation: OperationId;
	/** Command words after `saas`, e.g. `["project", "get"]`. */
	words: readonly string[];
	/** Path parameters taken as positional arguments, in order. */
	positional: readonly string[];
	summary: string;
}

/** Narrow a spec operationId to an operation of the SDK map. */
function isOperationId(id: string): id is OperationId {
	return Object.hasOwn(operations, id);
}

const commandKey = (words: readonly string[]) => words.join(" ");

function buildCommands(): Map<string, HubCommand> {
	const table = new Map<string, HubCommand>();
	const add = (words: readonly string[], cmd: HubCommand) => {
		const key = commandKey(words);
		const clash = table.get(key);
		if (clash)
			throw new Error(
				`saas: '${key}' names both ${clash.operation} and ${cmd.operation}`,
			);
		table.set(key, cmd);
	};
	for (const op of specMetadata.operations) {
		const cli: SpecOperationCli | null = op.cli;
		if (!cli) throw new Error(`saas: ${op.operationId} has no cli naming`);
		if (!isOperationId(op.operationId))
			throw new Error(`saas: ${op.operationId} is not in the operation map`);
		const cmd: HubCommand = {
			operation: op.operationId,
			words: cli.command,
			positional: cli.positional,
			summary: op.summary ?? op.operationId,
		};
		add(cli.command, cmd);
		for (const alias of cli.aliases) add(alias, cmd);
	}
	return table;
}

/** Every Hub operation's command, keyed by its words (aliases included). */
export const HUB_COMMANDS: ReadonlyMap<string, HubCommand> = buildCommands();

/** First command words: one help/completion entry per resource. */
export function hubResources(): { name: string; description: string }[] {
	const verbs = new Map<string, Set<string>>();
	for (const cmd of HUB_COMMANDS.values()) {
		const [resource, ...rest] = cmd.words;
		if (!verbs.has(resource)) verbs.set(resource, new Set());
		verbs.get(resource)?.add(rest.join(" "));
	}
	return [...verbs]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, v]) => ({
			name,
			description: `Hub API: ${[...v].sort().join(", ")}`,
		}));
}

/** The longest command matching the start of `args`, and the rest. */
export function matchHubCommand(
	args: readonly string[],
): { cmd: HubCommand; rest: string[] } | undefined {
	for (let n = Math.min(args.length, 3); n > 0; n--) {
		const cmd = HUB_COMMANDS.get(commandKey(args.slice(0, n)));
		if (cmd) return { cmd, rest: args.slice(n) };
	}
	return undefined;
}

export function usage(cmd: HubCommand): string {
	const pos = cmd.positional.map((p) => `<${p}>`).join(" ");
	return `c8ctl saas ${commandKey(cmd.words)}${pos ? ` ${pos}` : ""} [--input <json|@file>]`;
}

/** Parse `--input`: inline JSON or `@path` to a JSON file; must be an object. */
export function parseInput(raw: unknown): Record<string, unknown> {
	if (raw === undefined) return {};
	if (typeof raw !== "string")
		throw new Error("--input takes a JSON object or @file.json");
	const text = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new Error(
			`--input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isRecord(value)) throw new Error("--input must be a JSON object");
	return value;
}

/** The SDK's flattened input: `--input` plus the positional path parameters. */
export function operationInput(
	cmd: HubCommand,
	positionals: readonly string[],
	rawInput: unknown,
): Record<string, unknown> {
	if (positionals.length !== cmd.positional.length)
		throw new Error(
			`Expected ${cmd.positional.length} argument(s), got ${positionals.length}. Usage: ${usage(cmd)}`,
		);
	const input = parseInput(rawInput);
	cmd.positional.forEach((name, i) => {
		input[name] = positionals[i];
	});
	const missing = operations[cmd.operation].pathParams.filter(
		(p) => input[p] === undefined,
	);
	if (missing.length)
		throw new Error(
			`Missing ${missing.join(", ")} (set in --input). Usage: ${usage(cmd)}`,
		);
	return input;
}

export const apiBase = (hubUrl: string) =>
	`${hubUrl.replace(/\/+$/, "")}/api/v2`;

/** The dry-run result, in the shape of the cluster commands' `ctx.dryRun`. */
export interface HubDryRun {
	dryRun: true;
	command: string;
	method: string;
	url: string;
	body?: unknown;
}

export function dryRunPreview(
	cmd: HubCommand,
	input: Record<string, unknown>,
	hubUrl: string,
): HubDryRun {
	const req = buildOperationRequest(cmd.operation, input, apiBase(hubUrl));
	return {
		dryRun: true,
		command: `saas ${commandKey(cmd.words)}`,
		method: req.method,
		url: req.url,
		...(req.body !== undefined && { body: req.body }),
	};
}

/** Call the operation through the SDK client, with the same flattened input. */
export async function runHubCommand(
	client: HubClient,
	cmd: HubCommand,
	input: Record<string, unknown>,
): Promise<unknown> {
	// The operation map is keyed by HubClient method name (tested); look the
	// method up dynamically so every operation runs through the same input.
	const method: unknown = Reflect.get(client, cmd.operation);
	if (typeof method !== "function")
		throw new Error(`HubClient has no method ${cmd.operation}`);
	try {
		return await Reflect.apply(method, client, [input]);
	} catch (error) {
		throw publicApiError(error, cmd.operation);
	}
}
