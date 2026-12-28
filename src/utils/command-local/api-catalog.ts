import { isMultipartBody } from "../shared/media-type.ts";

/**
 * A generated command catalogue: one command per API operation, read from an
 * SDK's spec metadata.
 *
 * The engine knows nothing about a particular API. An API is described by its
 * namespace (the c8ctl verb, e.g. `cluster-api` or `hub`) and its spec
 * metadata operations; command names (resource, verb, aliases, positionals)
 * come verbatim from each operation's `cli` block. Nothing here derives a name
 * from an operation ID or a path, so c8ctl cannot drift from other CLIs that
 * read the same metadata.
 */

import { isRecord } from "../../core/index.ts";

/**
 * Flag names a query parameter must not take: global c8ctl flags it would
 * shadow, and `__proto__`, which `node:util` `parseArgs` never returns.
 */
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
	"__proto__",
]);

/** The fields of one spec metadata operation the catalogue reads. */
export interface ApiSpecOperation {
	readonly operationId: string;
	/**
	 * The SDK client method of the operation, when the SDK names it apart
	 * from the `operationId` (the Console SDK's `methodName`).
	 */
	readonly methodName?: string;
	readonly path: string;
	readonly method: string;
	readonly summary?: string;
	readonly description?: string;
	readonly eventuallyConsistent: boolean;
	readonly hasRequestBody: boolean;
	readonly queryParams: readonly {
		readonly name: string;
		readonly required: boolean;
	}[];
	readonly optionalTenantIdInBody: boolean;
	readonly optionalTenantIdsInBody: boolean;
	/** Union body variants that take an optional `tenantId` (by-ID variants). */
	readonly optionalTenantIdInBodyVariants?: readonly unknown[];
	readonly requestBodyContentTypes: readonly string[];
	readonly vendorExtensions?: Readonly<Record<string, unknown>>;
	/**
	 * Documentation of the path and query parameters (description, example,
	 * type), when the source has it: the SDK spec metadata
	 * (`spec-metadata-docs.ts`) and extension specs.
	 */
	readonly parameterDocs?: readonly ApiParamDoc[];
	/**
	 * The top-level request body fields (JSON bodies), when the source has
	 * the request schema. Each becomes a `--<field>` flag.
	 */
	readonly requestBodyFields?: readonly ApiSchemaField[];
	/** The success response schema as a field tree, when the source has it. */
	readonly response?: ApiResponseShape;
	readonly cli?: {
		readonly resource: string;
		readonly verb: string;
		readonly command: readonly string[];
		readonly aliases: readonly (readonly string[])[];
		readonly audience: "public" | "operator";
		readonly positional: readonly string[];
		/** The last positional takes all remaining arguments as an array body field. */
		readonly variadic?: boolean;
	} | null;
}

/** Documentation of one path or query parameter. */
export interface ApiParamDoc {
	readonly name: string;
	readonly in: "path" | "query";
	readonly required: boolean;
	readonly type?: string;
	readonly description?: string;
	readonly example?: unknown;
	/** The earliest server version with the parameter, when the spec states it. */
	readonly addedInVersion?: string;
}

/**
 * One field of a request or response schema. `type` is a JSON type
 * (`string`, `integer`, `object`, `array<object>`, …); `fields` are the
 * nested fields of an object (or of an array's items). A recursive schema
 * stops where it repeats (no `fields`), so the tree is finite.
 */
export interface ApiSchemaField {
	readonly name: string;
	readonly type: string;
	readonly required: boolean;
	readonly description?: string;
	/** The earliest server version with the field, when the spec states it. */
	readonly addedInVersion?: string;
	/** True when the field also takes JSON `null`. */
	readonly nullable?: boolean;
	readonly fields?: readonly ApiSchemaField[];
}

/** The success response of an operation: its type and field tree. */
export interface ApiResponseShape {
	readonly type: string;
	readonly fields?: readonly ApiSchemaField[];
}

/** A top-level request body field as a flag of a generated command. */
export interface ApiBodyFlag {
	/** The body field name. */
	readonly field: string;
	/** The flag name: the field name, or `body-<name>` when it would shadow another flag. */
	readonly flag: string;
	readonly type: string;
	readonly required: boolean;
	readonly description?: string;
	/**
	 * Whether the field also takes JSON `null`; undefined when unknown (a
	 * field tree cached before it was recorded), which accepts null.
	 */
	readonly nullable?: boolean;
	/** True when the flag takes JSON (objects, arrays, unions). */
	readonly json: boolean;
	/** The earliest server version with the field, when the spec states it. */
	readonly addedInVersion?: string;
}

/** Describes one API for the catalogue engine. */
export interface ApiCatalogSource {
	/** The c8ctl verb the commands live under, e.g. `cluster-api`. */
	readonly namespace: string;
	/** The spec metadata operations. */
	readonly operations: readonly ApiSpecOperation[];
	/**
	 * The body fields that carry the uploaded files of each multipart
	 * operation, and the flag that fills each.
	 */
	readonly multipartFileFields?: Readonly<
		Record<string, readonly ApiFileField[]>
	>;
	/**
	 * Further flag names of the namespace's command (e.g. `refresh`'s
	 * `--spec` and `--reset`) that a query parameter must not take: such a
	 * parameter gets a `query-<name>` flag instead.
	 */
	readonly reservedFlags?: readonly string[];
	/**
	 * The product or API that `x-added-in-version` versions belong to, e.g.
	 * `Camunda`. Help says `Available from <product> <version>`, or the
	 * neutral `Added in version <version>` when it is not set.
	 */
	readonly versionProduct?: string;
}

/** A multipart body field filled with files from a flag. */
export interface ApiFileField {
	/** The body field (multipart part name). */
	readonly name: string;
	/** True when the field takes several files (the flag repeats). */
	readonly multiple: boolean;
	/** The flag that names the files, e.g. `file`. */
	readonly flag: string;
}

/** A query parameter as a flag of a generated command. */
export interface ApiQueryFlag {
	/** The query parameter name in the request. */
	readonly param: string;
	/** The flag name: the parameter name, or `query-<name>` when it would shadow a c8ctl flag. */
	readonly flag: string;
	readonly required: boolean;
}

/** One generated `c8ctl <namespace> <resource> <verb>` command. */
export interface ApiCommand {
	/** The spec `operationId`. */
	readonly operationId: string;
	/**
	 * The client method: the operation's `methodName` when the SDK names one,
	 * else the operationId with `XML` spelled `Xml`.
	 */
	readonly clientMethod: string;
	readonly resource: string;
	readonly verb: string;
	/** The command path after the namespace. */
	readonly command: readonly string[];
	/** Further command paths after the namespace. */
	readonly aliases: readonly (readonly string[])[];
	/** Path parameters, in positional order. */
	readonly positionals: readonly string[];
	/**
	 * The last positional is variadic: it takes all remaining arguments and
	 * sends them as an array body field (`x-cli.positional: [name...]`).
	 */
	readonly variadic?: boolean;
	readonly queryFlags: readonly ApiQueryFlag[];
	/** Path and query parameter documentation (empty when the source has none). */
	readonly params: readonly ApiParamDoc[];
	/** Top-level body fields as flags (empty when the source has no request schema). */
	readonly bodyFlags: readonly ApiBodyFlag[];
	/** The success response shape, when the source has it. */
	readonly response?: ApiResponseShape;
	/**
	 * The earliest server version of each body field that states one
	 * (including fields without a flag), by JSON Pointer (RFC 6901): `/colour`,
	 * or `/shape/sides` for a nested field (array items share their array's
	 * path). A pointer cannot collide when a property name contains a dot
	 * (`/a.b` vs `/a/b`); `bodyFieldDisplay` gives the dotted form to show.
	 */
	readonly bodyFieldVersions?: Readonly<Record<string, string>>;
	/** True when the operation takes a request body (`--body`). */
	readonly hasBody: boolean;
	/** True when the body is multipart (files), which `--body` JSON cannot express. */
	readonly multipart: boolean;
	/** The multipart body fields, and the flag that fills each (empty when none). */
	readonly fileFields: readonly ApiFileField[];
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
export interface ApiExclusion {
	readonly operationId: string;
}

/** A command's positionals as usage labels: `<name>`, or `<name>...` when variadic. */
export function positionalLabels(command: {
	readonly positionals: readonly string[];
	readonly variadic?: boolean;
}): string[] {
	return command.positionals.map((p, i) =>
		command.variadic && i === command.positionals.length - 1
			? `<${p}>...`
			: `<${p}>`,
	);
}

/**
 * The body flag that fills a variadic positional's field, when there is one:
 * the positional and this flag are alternative inputs, so neither is
 * required on its own.
 */
export function variadicBodyFlag(command: {
	readonly positionals: readonly string[];
	readonly variadic?: boolean;
	readonly bodyFlags: readonly {
		readonly field: string;
		readonly flag: string;
	}[];
}): string | undefined {
	if (!command.variadic) return undefined;
	const field = command.positionals.at(-1);
	return command.bodyFlags.find((f) => f.field === field)?.flag;
}

/** A command found from the words a user typed, and the leftover positionals. */
export interface ApiMatch {
	readonly command: ApiCommand;
	readonly args: string[];
}

/** The generated commands of one API, and lookups over them. */
export interface ApiCatalog {
	readonly namespace: string;
	/** The product `addedInVersion` belongs to (see `ApiCatalogSource`). */
	readonly versionProduct?: string;
	/** Every generated command, sorted by command path. */
	commands(): readonly ApiCommand[];
	/** Operations the SDK metadata marks as having no CLI command. */
	exclusions(): readonly ApiExclusion[];
	/** The distinct resource words (first command word), sorted. */
	resources(): string[];
	/** The operation words that follow each resource word, over every command and alias path. */
	operationWords(): Record<string, string[]>;
	/** Every distinct query flag across all commands, by flag name. */
	queryFlags(): ReadonlyMap<string, string[]>;
	/** Every distinct file flag across all commands, by flag name. */
	fileFlags(): ReadonlyMap<string, string[]>;
	/** Every distinct body field flag across all commands, by flag name. */
	bodyFlags(): ReadonlyMap<string, string[]>;
	/**
	 * Find the command the words after the namespace name. Accepts the
	 * command path, any alias path, and — for two-word commands — the
	 * reversed order. The longest matching path wins.
	 */
	find(words: readonly string[]): ApiMatch | undefined;
	/** Commands whose path starts with `resource` (for per-resource help). */
	commandsFor(resource: string): readonly ApiCommand[];
	/** The usage line of a command, e.g. `cluster-api process-instance get <processInstanceKey>`. */
	usage(command: ApiCommand): string;
}

/**
 * The flag of each query parameter. A parameter keeps its own name unless it
 * is reserved; a reserved one takes `query-<name>`, prefixed again until it
 * names no other parameter's flag, so every parameter gets its own flag.
 */
function queryFlagNames(
	params: readonly string[],
	reserved: ReadonlySet<string>,
): string[] {
	const taken = new Set(params.filter((p) => !reserved.has(p)));
	return params.map((param) => {
		if (!reserved.has(param)) return param;
		let flag = `query-${param}`;
		while (taken.has(flag)) flag = `query-${flag}`;
		taken.add(flag);
		return flag;
	});
}

const SCALAR_TYPES = new Set(["string", "integer", "number", "boolean"]);

/**
 * The flag of each body field: its own name, unless it is reserved or a
 * query or file flag of the same command, then `body-<name>`.
 */
function bodyFlagsOf(
	fields: readonly ApiSchemaField[],
	reserved: ReadonlySet<string>,
	taken: ReadonlySet<string>,
): ApiBodyFlag[] {
	const used = new Set(taken);
	const flags: ApiBodyFlag[] = [];
	for (const f of fields) {
		let flag = f.name;
		while (reserved.has(flag) || used.has(flag)) flag = `body-${flag}`;
		used.add(flag);
		flags.push({
			field: f.name,
			flag,
			type: f.type,
			required: f.required,
			...(f.description && { description: f.description }),
			// Unknown (undefined) for a field tree cached before nullability
			// was recorded: such a flag keeps accepting null, as before.
			...(f.nullable !== undefined && { nullable: f.nullable }),
			json: !SCALAR_TYPES.has(f.type),
			...(f.addedInVersion && { addedInVersion: f.addedInVersion }),
		});
	}
	return flags;
}

function toCommand(
	op: ApiSpecOperation,
	cli: NonNullable<ApiSpecOperation["cli"]>,
	source: ApiCatalogSource,
	reserved: ReadonlySet<string>,
): ApiCommand {
	const added = op.vendorExtensions?.["x-added-in-version"];
	const fields = source.multipartFileFields ?? {};
	const fileFields = Object.hasOwn(fields, op.operationId)
		? fields[op.operationId]
		: [];
	const tenantDefault = op.optionalTenantIdsInBody
		? "tenantIds"
		: op.optionalTenantIdInBody
			? "tenantId"
			: undefined;
	const queryFlags = queryFlagNames(
		op.queryParams.map((q) => q.name),
		reserved,
	);
	const multipart = isMultipartBody(op.requestBodyContentTypes);
	const bodyFlags =
		op.hasRequestBody && !multipart && op.requestBodyFields
			? bodyFlagsOf(
					op.requestBodyFields,
					reserved,
					new Set([...queryFlags, ...fileFields.map((f) => f.flag)]),
					// A body field bound to a positional is filled by it, not a
					// flag; a positional that fills a path or query parameter
					// leaves a body field of the same name to its flag. A variadic
					// positional's field keeps its flag, which wins on conflict.
				).filter(
					(f) =>
						SAFE_FLAG.test(f.flag) &&
						!(
							!(cli.variadic && f.field === cli.positional.at(-1)) &&
							cli.positional.includes(f.field) &&
							!op.path.includes(`{${f.field}}`) &&
							!op.queryParams.some((q) => q.name === f.field)
						),
				)
			: [];
	const bodyFieldVersions = op.requestBodyFields
		? fieldVersions(
				op.requestBodyFields,
				typeof added === "string" ? added : undefined,
			)
		: undefined;
	return {
		operationId: op.operationId,
		clientMethod: op.methodName ?? op.operationId.replace(/XML/g, "Xml"),
		resource: cli.resource,
		verb: cli.verb,
		command: cli.command,
		aliases: cli.aliases,
		positionals: cli.positional,
		...(cli.variadic && { variadic: true }),
		queryFlags: op.queryParams.map((q, i) => ({
			param: q.name,
			flag: queryFlags[i],
			required: q.required,
		})),
		params: op.parameterDocs ?? [],
		bodyFlags,
		...(op.response && { response: op.response }),
		...(bodyFieldVersions && { bodyFieldVersions }),
		hasBody: op.hasRequestBody,
		multipart,
		fileFields,
		...(tenantDefault && { tenantDefault }),
		eventuallyConsistent: op.eventuallyConsistent,
		method: op.method.toUpperCase(),
		path: op.path,
		summary: op.summary ?? "",
		description: op.description ?? "",
		audience: cli.audience,
		...(typeof added === "string" && { addedInVersion: added }),
	};
}

/** One JSON Pointer reference token: `~` as `~0`, `/` as `~1` (RFC 6901). */
export function escapePointer(segment: string): string {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** The segments of a body field's JSON Pointer (`/a/b` → `["a", "b"]`). */
export function bodyFieldSegments(pointer: string): string[] {
	if (pointer === "") return [];
	return pointer
		.slice(1)
		.split("/")
		.map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/**
 * A body field's pointer as shown to users: the dotted path (`shape.sides`),
 * with a segment that is not a plain name quoted in brackets (`["a.b"]`,
 * `a["b.c"]`), so a name containing a dot stays distinct from nesting.
 */
export function bodyFieldDisplay(pointer: string): string {
	return bodyFieldSegments(pointer)
		.map((seg, i) =>
			/^[^.[\]"]+$/.test(seg)
				? `${i === 0 ? "" : "."}${seg}`
				: `[${JSON.stringify(seg)}]`,
		)
		.join("");
}

/** A record keyed by body field pointer, re-keyed for display. */
export function bodyFieldVersionsForDisplay(
	versions: Readonly<Record<string, string>>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(versions).map(([p, v]) => [bodyFieldDisplay(p), v]),
	);
}

/**
 * The versions of the fields that state one, by JSON Pointer. Every top-level
 * field that states a version is listed; a nested field only when it is newer
 * than the operation and than its nearest ancestor that states a version,
 * since using it on an older server already uses that ancestor (or the
 * operation). The spec states a version on most filter operators, so this
 * keeps help and catalogs small.
 */
function fieldVersions(
	fields: readonly ApiSchemaField[],
	operationVersion: string | undefined,
): Record<string, string> | undefined {
	const entries: [string, string][] = [];
	const walk = (
		list: readonly ApiSchemaField[],
		prefix: string,
		floor: string | undefined,
	) => {
		for (const f of list) {
			const path = `${prefix}/${escapePointer(f.name)}`;
			const v = f.addedInVersion;
			const newer =
				v !== undefined &&
				(floor === undefined || isVersionNewer(v, floor) !== false);
			if (v && (prefix === "" || newer)) entries.push([path, v]);
			if (f.fields) walk(f.fields, path, newer ? v : floor);
		}
	};
	walk(fields, "", operationVersion);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** A body field name usable as a flag (and in shell completions). */
const SAFE_FLAG = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

function startsWith(words: readonly string[], path: readonly string[]) {
	return path.length > 0 && path.every((w, i) => words[i] === w);
}

/** Build the command catalogue of one API from its spec metadata. */
/**
 * The value placeholder of a body flag, shared by the usage line and the
 * help's body field list so they cannot drift: a union field also takes
 * plain text (sent as a string), so it shows `json|string`.
 */
export function bodyFlagValueHint(f: {
	readonly type: string;
	readonly json?: boolean;
}): string {
	if (f.type === "union") return "json|string";
	return f.json ? "json" : f.type;
}

export function createApiCatalog(source: ApiCatalogSource): ApiCatalog {
	const commands: ApiCommand[] = [];
	const excluded: ApiExclusion[] = [];
	// A query flag must not shadow a global flag, a flag of the namespace's
	// own commands, or a file flag of any of its multipart operations.
	const reserved = new Set([
		...RESERVED_FLAG_NAMES,
		...(source.reservedFlags ?? []),
		...Object.values(source.multipartFileFields ?? {}).flatMap((fields) =>
			fields.map((f) => f.flag),
		),
	]);
	for (const op of source.operations) {
		if (!op.cli) {
			excluded.push({ operationId: op.operationId });
			continue;
		}
		commands.push(toCommand(op, op.cli, source, reserved));
	}
	commands.sort((a, b) =>
		a.command.join(" ").localeCompare(b.command.join(" ")),
	);

	return {
		namespace: source.namespace,
		...(source.versionProduct && { versionProduct: source.versionProduct }),
		commands: () => commands,
		exclusions: () => excluded,
		resources: () =>
			[
				...new Set(
					commands.flatMap((c) => [
						c.command[0],
						...c.aliases.map((a) => a[0]),
					]),
				),
			]
				.filter((r) => r !== undefined && r !== "")
				.sort(),
		operationWords: () => {
			const words = new Map<string, Set<string>>();
			for (const c of commands) {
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
		},
		queryFlags: () => {
			const flags = new Map<string, string[]>();
			for (const c of commands) {
				for (const q of c.queryFlags) {
					flags.set(q.flag, [...(flags.get(q.flag) ?? []), c.operationId]);
				}
			}
			return flags;
		},
		fileFlags: () => {
			const flags = new Map<string, string[]>();
			for (const c of commands) {
				for (const f of c.fileFields) {
					flags.set(f.flag, [...(flags.get(f.flag) ?? []), c.operationId]);
				}
			}
			return flags;
		},
		bodyFlags: () => {
			const flags = new Map<string, string[]>();
			for (const c of commands) {
				for (const f of c.bodyFlags) {
					flags.set(f.flag, [...(flags.get(f.flag) ?? []), c.operationId]);
				}
			}
			return flags;
		},
		find: (words) => {
			let best: ApiMatch | undefined;
			const consider = (command: ApiCommand, path: readonly string[]) => {
				if (!startsWith(words, path)) return;
				if (best && best.args.length <= words.length - path.length) return;
				best = { command, args: words.slice(path.length) };
			};
			for (const command of commands) {
				for (const path of [command.command, ...command.aliases]) {
					consider(command, path);
					if (path.length === 2) consider(command, [path[1], path[0]]);
				}
			}
			return best;
		},
		commandsFor: (resource) =>
			commands.filter(
				(c) =>
					c.command[0] === resource ||
					c.command[1] === resource ||
					c.aliases.some((a) => a[0] === resource),
			),
		usage: (command) =>
			[
				source.namespace,
				...command.command,
				...positionalLabels(command),
				...command.queryFlags.map((q) =>
					q.required ? `--${q.flag} <value>` : `[--${q.flag} <value>]`,
				),
				...command.bodyFlags.map((f) =>
					f.required && f.flag !== variadicBodyFlag(command)
						? `--${f.flag} <${bodyFlagValueHint(f)}>`
						: `[--${f.flag} <${bodyFlagValueHint(f)}>]`,
				),
				...(command.hasBody ? ["[--body <json|@file>]"] : []),
			].join(" "),
	};
}

function versionParts(version: string): number[] | undefined {
	const m = /^\s*v?(\d+(?:\.\d+)*)/.exec(version);
	return m?.[1] ? m[1].split(".").map(Number) : undefined;
}

/**
 * Whether `required` (e.g. `8.10`) is newer than the server version
 * `actual` (e.g. `8.9.2`, `8.10.0-SNAPSHOT`), compared on the segments
 * `required` names. `undefined` when either cannot be read.
 */
export function isVersionNewer(
	required: string,
	actual: string,
): boolean | undefined {
	const need = versionParts(required);
	const have = versionParts(actual);
	if (!need || !have) return undefined;
	for (let i = 0; i < need.length; i++) {
		const a = have[i] ?? 0;
		const n = need[i] ?? 0;
		if (n !== a) return n > a;
	}
	return false;
}

/** A field or parameter a command invocation uses, with its version. */
export interface ApiVersionedInput {
	/** What the user gave, e.g. `--page-size` or `body field 'priority'`. */
	readonly label: string;
	readonly addedInVersion: string;
}

/**
 * The fields and query parameters of `command` that an invocation uses and
 * that state the server version that added them.
 */
export function versionedInputs(
	command: ApiCommand,
	used: {
		readonly query: Readonly<Record<string, unknown>>;
		/** Positional values by name (path, or a query parameter they bind). */
		readonly params?: Readonly<Record<string, unknown>>;
		readonly body?: Readonly<Record<string, unknown>>;
	},
): ApiVersionedInput[] {
	const out: ApiVersionedInput[] = [];
	// A query parameter bound to a positional (no path parameter of its name).
	for (const name of command.positionals) {
		if (used.params?.[name] === undefined) continue;
		if (command.params.some((p) => p.name === name && p.in === "path")) {
			continue;
		}
		const v = command.params.find(
			(p) => p.name === name && p.in === "query",
		)?.addedInVersion;
		if (v) out.push({ label: `<${name}>`, addedInVersion: v });
	}
	for (const q of command.queryFlags) {
		if (!Object.hasOwn(used.query, q.param)) continue;
		const v = command.params.find(
			(p) => p.name === q.param && p.in === "query",
		)?.addedInVersion;
		if (v) out.push({ label: `--${q.flag}`, addedInVersion: v });
	}
	const versions = command.bodyFieldVersions ?? {};
	const paths = Object.keys(versions);
	const seen = new Set<string>();
	// Walks objects and array items, only below paths that lead to a version.
	const walk = (value: unknown, prefix: string, depth: number): void => {
		if (depth > 32) return;
		if (Array.isArray(value)) {
			for (const item of value) walk(item, prefix, depth + 1);
			return;
		}
		if (!isRecord(value)) return;
		for (const [key, child] of Object.entries(value)) {
			const path = `${prefix}/${escapePointer(key)}`;
			const v = Object.hasOwn(versions, path) ? versions[path] : undefined;
			if (v && !seen.has(path)) {
				seen.add(path);
				out.push({
					label: `body field '${bodyFieldDisplay(path)}'`,
					addedInVersion: v,
				});
			}
			if (paths.some((p) => p.startsWith(`${path}/`))) {
				walk(child, path, depth + 1);
			}
		}
	};
	// A positional bound to neither a path nor a query parameter is sent as a
	// body field and, as in the request, takes precedence over `--body`.
	const bodyPositionals: Record<string, unknown> = {};
	for (const name of command.positionals) {
		if (used.params?.[name] === undefined) continue;
		if (
			command.params.some(
				(p) => p.name === name && (p.in === "path" || p.in === "query"),
			)
		) {
			continue;
		}
		bodyPositionals[name] = used.params[name];
	}
	walk(
		Object.keys(bodyPositionals).length > 0
			? { ...(isRecord(used.body) ? used.body : {}), ...bodyPositionals }
			: used.body,
		"",
		0,
	);
	return out;
}
