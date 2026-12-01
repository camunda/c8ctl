/**
 * `c8ctl cluster-api <resource> <verb>` — one generic handler for every
 * Orchestration Cluster operation, driven by the SDK's spec metadata.
 *
 * Path parameters are positionals, query parameters are flags and the body
 * is `--body` (JSON, or `@file`). The command builds one client call; the
 * same value is sent, or previewed by `--dry-run`, so the two cannot drift.
 */

import { readFileSync } from "node:fs";
import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/orchestration-cluster-api/operations";
import {
	C8ctlError,
	callCluster,
	restAddressExactForProfile,
	restBaseUrlForProfile,
} from "../core/index.ts";
import { defineCommand, showClusterApiHelp } from "../framework/index.ts";
import {
	type ClusterApiCommand,
	clusterApiQueryFlags,
	findClusterApiCommand,
} from "../utils/index.ts";

function invalid(message: string, field?: string): C8ctlError {
	return new C8ctlError("invalid-input", message, field ? { field } : {});
}

/** Parse `--body`: inline JSON, or `@<path>` to read JSON from a file. */
function parseBody(raw: string): Record<string, unknown> {
	const text = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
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

/**
 * The flattened client-method input of a command: path parameters, query
 * parameters and body fields in one object, as `CamundaClient` takes it.
 */
export function clusterApiInput({
	command,
	args,
	values,
}: {
	command: ClusterApiCommand;
	args: readonly string[];
	values: Readonly<Record<string, unknown>>;
}): Record<string, unknown> {
	const name = `cluster-api ${command.command.join(" ")}`;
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
	for (const flag of clusterApiQueryFlags().keys()) {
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

function isOperationId(name: string): name is OperationId {
	return Object.hasOwn(operations, name);
}

/** The client-method arguments of a command: its input, plus consistency for reads. */
function clientArgs(
	command: ClusterApiCommand,
	input: Record<string, unknown>,
): unknown[] {
	return command.eventuallyConsistent
		? [input, { consistency: { waitUpToMs: 0 } }]
		: [input];
}

/** Send the client call of a command; failures become `C8ctlError`s. */
function sendClusterApiCall(
	client: CamundaClient,
	command: ClusterApiCommand,
	input: Record<string, unknown>,
): Promise<unknown> {
	const method: unknown = Reflect.get(client, command.clientMethod);
	if (typeof method !== "function") {
		throw invalid(
			`The SDK has no client method ${command.clientMethod} for operation ${command.operationId}`,
		);
	}
	return callCluster(
		() =>
			Promise.resolve(
				Reflect.apply(method, client, clientArgs(command, input)),
			),
		{},
	);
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

export const clusterApiCommand = defineCommand(
	"cluster-api",
	"",
	async (ctx, flags) => {
		const words = ctx.resource
			? [ctx.resource, ...ctx.positionals]
			: ctx.positionals;
		if (words.length === 0) {
			showClusterApiHelp(ctx.logger);
			return undefined;
		}
		if (words[0] === "catalog") {
			showClusterApiHelp(ctx.logger, { json: true });
			return undefined;
		}
		const match = findClusterApiCommand(words);
		if (!match) {
			throw invalid(
				`Unknown cluster-api command: ${words.join(" ")}. Run 'c8ctl cluster-api --help' for the list.`,
			);
		}
		const { command } = match;
		const input = clusterApiInput({ command, args: match.args, values: flags });
		if (ctx.isDryRun) {
			if (!isOperationId(command.clientMethod)) {
				throw invalid(`The SDK has no operation ${command.clientMethod}`);
			}
			// The preview splits the same input the client is sent.
			const { method, url, body } = buildOperationRequest(
				command.clientMethod,
				input,
				restBaseUrlForProfile(ctx.profile),
				{ restAddressExact: restAddressExactForProfile(ctx.profile) },
			);
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: `cluster-api ${command.command.join(" ")}`,
					method,
					url,
					...(body !== undefined && { body }),
				},
			};
		}

		const result = await sendClusterApiCall(ctx.client, command, input);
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
	},
);
