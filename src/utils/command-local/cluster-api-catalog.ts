/**
 * The `c8ctl cluster-api` catalog: one command per Orchestration Cluster
 * operation, read from the SDK's spec metadata.
 *
 * Command names (resource, verb, aliases, positionals) come verbatim from the
 * metadata's `cli` block, which the SDK and d8ctl share. Nothing here derives
 * a name from an operation ID or a path, so the two CLIs cannot drift.
 */

import { specMetadata } from "@camunda8/orchestration-cluster-api/spec-metadata";

/** Global c8ctl flag names a query parameter must not shadow. */
const RESERVED_FLAG_NAMES: ReadonlySet<string> = new Set([
	"help",
	"version",
	"profile",
	"dry-run",
	"verbose",
	"quiet",
	"fields",
	"json",
	"yes",
	"body",
	"file",
]);

/**
 * The body field that carries the uploaded files of each multipart operation,
 * which `--file` fills. The coverage test fails when the SDK adds a multipart
 * operation that is missing here.
 */
const MULTIPART_FILE_FIELDS: Readonly<
	Record<string, { readonly name: string; readonly multiple: boolean }>
> = {
	createDeployment: { name: "resources", multiple: true },
	createDocument: { name: "file", multiple: false },
	createDocuments: { name: "files", multiple: true },
};

/** A query parameter as a flag of a cluster-api command. */
export interface ClusterApiQueryFlag {
	/** The query parameter name in the request. */
	readonly param: string;
	/** The flag name: the parameter name, or `query-<name>` when it would shadow a c8ctl flag. */
	readonly flag: string;
	readonly required: boolean;
}

/** One generated `c8ctl cluster-api <resource> <verb>` command. */
export interface ClusterApiCommand {
	/** The spec `operationId`. */
	readonly operationId: string;
	/** The `CamundaClient` method (the operationId with `XML` spelled `Xml`). */
	readonly clientMethod: string;
	readonly resource: string;
	readonly verb: string;
	/** The command path after `cluster-api`. */
	readonly command: readonly string[];
	/** Further command paths after `cluster-api`. */
	readonly aliases: readonly (readonly string[])[];
	/** Path parameters, in positional order. */
	readonly positionals: readonly string[];
	readonly queryFlags: readonly ClusterApiQueryFlag[];
	/** True when the operation takes a request body (`--body`). */
	readonly hasBody: boolean;
	/** True when the body is multipart (files), which `--body` JSON cannot express. */
	readonly multipart: boolean;
	/** The multipart body field `--file` fills, and whether it takes several files. */
	readonly fileField?: { readonly name: string; readonly multiple: boolean };
	/**
	 * The tenant field the client fills from its configured default tenant when
	 * the body omits it (`tenantId`, or `tenantIds` for job/probe activation).
	 */
	readonly tenantDefault?: "tenantId" | "tenantIds";
	readonly eventuallyConsistent: boolean;
	readonly method: string;
	readonly path: string;
	readonly summary: string;
	readonly description: string;
	readonly audience: "public" | "operator";
	/** The earliest server version with the operation, when the spec states it. */
	readonly addedInVersion?: string;
}

/** Operations the metadata excludes from CLIs (`cli: null`), with their ID. */
export interface ClusterApiExclusion {
	readonly operationId: string;
}

function queryFlagName(param: string): string {
	return RESERVED_FLAG_NAMES.has(param) ? `query-${param}` : param;
}

function buildCatalog(): {
	commands: ClusterApiCommand[];
	excluded: ClusterApiExclusion[];
} {
	const commands: ClusterApiCommand[] = [];
	const excluded: ClusterApiExclusion[] = [];
	for (const op of specMetadata.operations) {
		if (!op.cli) {
			excluded.push({ operationId: op.operationId });
			continue;
		}
		const added = op.vendorExtensions?.["x-added-in-version"];
		const fileField = Object.hasOwn(MULTIPART_FILE_FIELDS, op.operationId)
			? MULTIPART_FILE_FIELDS[op.operationId]
			: undefined;
		const tenantDefault = op.optionalTenantIdsInBody
			? "tenantIds"
			: op.optionalTenantIdInBody
				? "tenantId"
				: undefined;
		commands.push({
			operationId: op.operationId,
			clientMethod: op.operationId.replace(/XML/g, "Xml"),
			resource: op.cli.resource,
			verb: op.cli.verb,
			command: op.cli.command,
			aliases: op.cli.aliases,
			positionals: op.cli.positional,
			queryFlags: op.queryParams.map((q) => ({
				param: q.name,
				flag: queryFlagName(q.name),
				required: q.required,
			})),
			hasBody: op.hasRequestBody,
			multipart: op.requestBodyContentTypes.some((t) =>
				t.startsWith("multipart/"),
			),
			...(fileField && { fileField }),
			...(tenantDefault && { tenantDefault }),
			eventuallyConsistent: op.eventuallyConsistent,
			method: op.method.toUpperCase(),
			path: op.path,
			summary: op.summary ?? "",
			description: op.description ?? "",
			audience: op.cli.audience,
			...(typeof added === "string" && { addedInVersion: added }),
		});
	}
	commands.sort((a, b) =>
		a.command.join(" ").localeCompare(b.command.join(" ")),
	);
	return { commands, excluded };
}

const CATALOG = buildCatalog();

/** Every generated cluster-api command, sorted by command path. */
export function clusterApiCommands(): readonly ClusterApiCommand[] {
	return CATALOG.commands;
}

/** Operations the SDK metadata marks as having no CLI command. */
export function clusterApiExclusions(): readonly ClusterApiExclusion[] {
	return CATALOG.excluded;
}

/** The distinct resource words (first command word), sorted. */
export function clusterApiResources(): string[] {
	return [
		...new Set(
			CATALOG.commands.flatMap((c) => [
				c.command[0],
				...c.aliases.map((a) => a[0]),
			]),
		),
	]
		.filter((r) => r !== undefined && r !== "")
		.sort();
}

/**
 * The operation words that follow each resource word, over every command
 * path and alias path (e.g. `process-instance` → `get`, `search`, …).
 */
export function clusterApiOperationWords(): Record<string, string[]> {
	const words = new Map<string, Set<string>>();
	for (const c of CATALOG.commands) {
		for (const [resource, operation] of [c.command, ...c.aliases]) {
			if (!resource || !operation) continue;
			const set = words.get(resource) ?? new Set<string>();
			set.add(operation);
			words.set(resource, set);
		}
	}
	return Object.fromEntries(
		[...words].map(([resource, set]) => [resource, [...set].sort()]),
	);
}

/** Every distinct query flag across all commands, by flag name. */
export function clusterApiQueryFlags(): ReadonlyMap<string, string[]> {
	const flags = new Map<string, string[]>();
	for (const c of CATALOG.commands) {
		for (const q of c.queryFlags) {
			flags.set(q.flag, [...(flags.get(q.flag) ?? []), c.operationId]);
		}
	}
	return flags;
}

/** A command found from the words a user typed, and the leftover positionals. */
export interface ClusterApiMatch {
	readonly command: ClusterApiCommand;
	readonly args: string[];
}

function startsWith(words: readonly string[], path: readonly string[]) {
	return path.length > 0 && path.every((w, i) => words[i] === w);
}

/**
 * Find the command the words after `cluster-api` name. Accepts the command
 * path, any alias path, and — for two-word commands — the reversed order
 * (`create process-instance` as well as `process-instance create`). The
 * longest matching path wins.
 */
export function findClusterApiCommand(
	words: readonly string[],
): ClusterApiMatch | undefined {
	let best: ClusterApiMatch | undefined;
	const consider = (command: ClusterApiCommand, path: readonly string[]) => {
		if (!startsWith(words, path)) return;
		if (best && best.args.length <= words.length - path.length) return;
		best = { command, args: words.slice(path.length) };
	};
	for (const command of CATALOG.commands) {
		for (const path of [command.command, ...command.aliases]) {
			consider(command, path);
			if (path.length === 2) consider(command, [path[1], path[0]]);
		}
	}
	return best;
}

/** Commands whose path starts with `resource` (for per-resource help). */
export function clusterApiCommandsFor(
	resource: string,
): readonly ClusterApiCommand[] {
	return CATALOG.commands.filter(
		(c) =>
			c.command[0] === resource ||
			c.command[1] === resource ||
			c.aliases.some((a) => a[0] === resource),
	);
}

/** The usage line of a command, e.g. `cluster-api process-instance get <processInstanceKey>`. */
export function clusterApiUsage(command: ClusterApiCommand): string {
	const parts = [
		"cluster-api",
		...command.command,
		...command.positionals.map((p) => `<${p}>`),
		...command.queryFlags.map((q) =>
			q.required ? `--${q.flag} <value>` : `[--${q.flag} <value>]`,
		),
		...(command.hasBody ? ["[--body <json|@file>]"] : []),
	];
	return parts.join(" ");
}
