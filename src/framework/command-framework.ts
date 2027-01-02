/**
 * Type-safe command definition framework.
 *
 * Provides `defineCommand(verb, resource, handler)` — flags and positionals
 * are derived from the command registry, so handlers receive branded SDK types
 * without any ceremony or `as` casts.
 *
 * Handlers return a `CommandResult` discriminated union. The framework renders
 * results and catches errors in a single place, eliminating per-handler
 * boilerplate for table/json output, empty-list messages, dry-run emission,
 * sorting, and error handling.
 *
 * Phase 2 of #230.
 */

import { styleText } from "node:util";
import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import {
	buildOperationRequest,
	buildOperationUrl,
	type OperationId,
	operations,
	type PathParamsOf,
} from "@camunda8/orchestration-cluster-api/operations";
import type {
	C8ctlContext,
	ClientCall,
	ClusterInput,
	Target,
} from "../core/index.ts";
import {
	assertNoDotSegmentOperationParams,
	displayRequestPreview,
	getLogger,
	handleCommandError,
	isC8ctlError,
	type Logger,
	restAddressExactForProfile,
	restBaseUrlForProfile,
	type SortOrder,
	sortTableData,
} from "../core/index.ts";
import {
	callOperationByName,
	callOperationRequest,
} from "../services/index.ts";
import {
	COMMAND_REGISTRY,
	type CommandDef,
	commandRegistryEntries,
	type FlagDef,
	isKnownResource,
	type OperationCommandDef,
	type PositionalDef,
} from "./command-registry.ts";
import {
	type LoginTarget,
	loginTargetForProfile,
	showLoginTarget,
} from "./login-target.ts";

export type { PositionalDef };

// ─── Registry type ───────────────────────────────────────────────────────────

/** Narrow type of the registry — preserves literal keys and `as const` values. */
type Registry = typeof COMMAND_REGISTRY;

// ─── ResolvedFlags / ResolvedPositionals ─────────────────────────────────────

/**
 * Resolve the flag schema for a verb×resource pair.
 *
 * If the verb has `resourceFlags[R]`, use it. Otherwise fall back to
 * the verb-level `flags` superset.
 */
export type ResolvedFlags<
	V extends keyof Registry,
	R extends string,
> = Registry[V] extends {
	resourceFlags: Record<string, Record<string, FlagDef>>;
}
	? R extends keyof Registry[V]["resourceFlags"]
		? Registry[V]["resourceFlags"][R]
		: Registry[V]["flags"]
	: Registry[V]["flags"];

/**
 * Resolve the positional schema for a verb×resource pair.
 *
 * If the verb has `resourcePositionals[R]`, use it. Otherwise the
 * command has no positional arguments.
 */
export type ResolvedPositionals<
	V extends keyof Registry,
	R extends string,
> = Registry[V] extends {
	resourcePositionals: Record<string, readonly PositionalDef[]>;
}
	? R extends keyof Registry[V]["resourcePositionals"]
		? Registry[V]["resourcePositionals"][R]
		: readonly []
	: readonly [];

// ─── InferFlags ──────────────────────────────────────────────────────────────

/**
 * Map a flag schema to typed handler parameters.
 *
 * - `multiple: true` flags → `R[]` when combined with `validate` (each
 *   element validated), else `string[]` — `| undefined` unless
 *   `required: true`. Checked before `validate`/`type` so a flag combining
 *   `multiple` with `validate` infers an array — matching
 *   `deserializeFlags`, which always returns an array for a `multiple`
 *   flag regardless of `validate`.
 * - Flags with `validate` (non-`multiple`) → the validator's return type
 * - Boolean flags → boolean
 * - Everything else → string
 *
 * A flag is non-optional in the handler's view iff it is declared
 * `required: true` in the FlagDef. `required: true` is enforced at the
 * framework boundary by validateFlags (#308) — including for `multiple`
 * flags: `validateFlags` treats a repeated flag's array as present when
 * *any* element is a non-empty string (not just the last, since every
 * element of a `multiple` flag is independently meaningful), so the
 * handler is guaranteed to see a value there too.
 *
 * The type parameter is unconstrained so conditional types like
 * `ResolvedFlags<V, R>` can be passed through without constraint errors.
 */
// biome-ignore lint/suspicious/noExplicitAny: unconstrained to accept conditional types
export type InferFlags<F extends Record<string, any>> = {
	[K in keyof F]: F[K] extends { multiple: true }
		? F[K] extends { validate: (v: string) => infer R }
			? F[K] extends { required: true }
				? R[]
				: R[] | undefined
			: F[K] extends { required: true }
				? string[]
				: string[] | undefined
		: F[K] extends { validate: (v: string) => infer R }
			? F[K] extends { required: true }
				? R
				: R | undefined
			: F[K] extends { type: "boolean" }
				? F[K] extends { required: true }
					? boolean
					: boolean | undefined
				: F[K] extends { required: true }
					? string
					: string | undefined;
};

// ─── InferPositionals ────────────────────────────────────────────────────────

/**
 * Map a readonly positional schema tuple to a named record of typed values.
 *
 * - Positionals with `validate` → the validator's return type
 * - Positionals without `validate` → string
 * - Required positionals → non-optional
 * - Optional positionals → `| undefined`
 *
 * Accepts any type and uses a conditional guard so deferred types
 * like `ResolvedPositionals<V, R>` pass through cleanly.
 */
export type InferPositionals<P> = P extends readonly PositionalDef[]
	? {
			[K in P[number] as K["name"]]: K extends {
				validate: (v: string) => infer R;
			}
				? K extends { required: true }
					? R
					: R | undefined
				: K extends { required: true }
					? string
					: string | undefined;
		}
	: Record<string, never>;

// ─── CommandResult ───────────────────────────────────────────────────────────

/**
 * Discriminated union returned by command handlers.
 *
 * The framework's `execute` method renders these centrally — handlers
 * never call `logger.table()` or `logger.json()` directly.
 */

/** List/search command: render as table or JSON array. */
export interface ListResult {
	readonly kind: "list";
	/** Already-mapped display rows (e.g. { Key, "Process ID", State }). */
	readonly items: Record<string, unknown>[];
	/** Message when items is empty (e.g. "No process instances found"). */
	readonly emptyMessage: string;
}

/** Get command: render a single object as JSON. */
export interface GetResult {
	readonly kind: "get";
	/** The raw API response object. */
	readonly data: unknown;
	/** Optional info message logged before the JSON data (e.g. source hint). */
	readonly message?: string;
}

/** Raw output: emit a string verbatim (e.g. BPMN XML). */
export interface RawResult {
	readonly kind: "raw";
	/** String content to output verbatim. */
	readonly content: string;
}

/** Dry-run: handler determined a dry-run was emitted and wants to stop. */
export interface DryRunResult {
	readonly kind: "dryRun";
	/** Dry-run info object (passed to logger.json). */
	readonly info: Record<string, unknown>;
	/** Set when the previewed request would use a stored login; shown on stderr. */
	readonly loginTarget?: LoginTarget;
}

/** Info message: no data to display, just a message (e.g. "User task has no form"). */
export interface InfoResult {
	readonly kind: "info";
	/** Message to display. */
	readonly message: string;
}

/** Success message: a mutating operation succeeded (e.g. "Incident 77777 resolved"). */
export interface SuccessResult {
	readonly kind: "success";
	/** Human-readable success message. */
	readonly message: string;
	/** Optional resource key to display alongside the message. */
	readonly key?: string | number;
}

/** No result: side-effectful command that handles its own output (e.g. deploy, run, open). */
export interface NoResult {
	readonly kind: "none";
}

/** Never-returning command: runs indefinitely or takes over the process (e.g. watch, mcp-proxy). */
export interface NeverResult {
	readonly kind: "never";
}

export type CommandResult =
	| ListResult
	| GetResult
	| RawResult
	| DryRunResult
	| InfoResult
	| SuccessResult
	| NoResult
	| NeverResult;

// ─── CommandContext ───────────────────────────────────────────────────────────

/**
 * Shared dependencies injected into every command handler.
 *
 * Replaces the current pattern where each handler independently calls
 * createClient(), resolveTenantId(), getLogger().
 */
export interface CommandContext {
	/** Authenticated SDK client for the active profile. */
	client: CamundaClient;
	/** Logger configured for the current output mode. */
	logger: Logger;
	/** Tenant ID from the active profile (undefined if not multi-tenant). */
	tenantId: string | undefined;
	/** Normalised resource name (e.g. "process-instance"). */
	resource: string;
	/** Positional arguments after verb and resource (e.g. the key in `get pi <key>`). */
	positionals: string[];
	/** Sort direction from --asc / --desc flags. */
	sortOrder: SortOrder;
	/** Sort field from --sortBy flag. */
	sortBy: string | undefined;
	/** Pagination limit from --limit flag (parsed to number). */
	limit: number | undefined;
	/** Whether --all was set (fetch every page; it does not change any filter). */
	all: boolean | undefined;
	/** Date range from --between flag (e.g. "7d", "2024-01-01..2024-12-31"). */
	between: string | undefined;
	/** Date field for --between filter. */
	dateField: string | undefined;
	/** Version filter (parsed from --version flag). */
	version?: number | undefined;
	/** Whether --dry-run was set (for handlers that emit a custom dry-run payload). */
	isDryRun: boolean;
	/**
	 * Dry-run helper bound to this invocation: returns a `DryRunResult` when
	 * --dry-run is active, else null. Captures the flag at construction, so
	 * handlers never read dry-run state off the global runtime.
	 */
	dryRun: DryRunFn;
	/** Whether --verbose was set. */
	verbose: boolean;
	/** Whether --quiet was set (the logger already hides info and success messages). */
	quiet: boolean;
	/** Active profile name (for client/tenant resolution). */
	profile: string | undefined;
	/** Whether --yes was set (skip confirmation prompts). */
	yes: boolean;
	/**
	 * Set when a deprecated command runs through its replacement: the
	 * replacement keeps the deprecated command's output (e.g. plain keys).
	 */
	deprecatedAlias?: boolean;
}

// ─── CommandHandler ──────────────────────────────────────────────────────────

/**
 * Brand symbol stamped on every value returned by `defineCommand`.
 *
 * This is the structural seam tested by `command-dispatch-structure.test.ts`
 * (#290): every value in `COMMAND_DISPATCH` must carry this marker, which
 * guarantees the entry was produced by the framework factory and therefore
 * goes through flag deserialization, dry-run handling, result rendering, and
 * the `handleCommandError` wrapper. A hand-rolled function with the right
 * signature cannot satisfy this marker.
 */
export const DEFINE_COMMAND_MARKER: unique symbol = Symbol(
	"c8ctl.defineCommand",
);

/**
 * Return type of `defineCommand`. Stores the verb, resource, and an
 * `execute` method that deserializes raw CLI input and calls the handler
 * with fully typed flags and positionals.
 */
export interface CommandHandler<V extends keyof Registry, R extends string> {
	verb: V;
	resource: R;
	execute: (
		ctx: CommandContext,
		rawValues: Record<string, unknown>,
		rawArgs: string[],
	) => Promise<void>;
	/** Brand attached by `defineCommand`. See `DEFINE_COMMAND_MARKER`. */
	readonly [DEFINE_COMMAND_MARKER]: true;
}

/**
 * Test-time guard: returns true iff `value` was produced by `defineCommand`.
 *
 * Uses an own-property check so a forged marker on a prototype cannot satisfy
 * the brand — only objects that explicitly carry the symbol on themselves
 * (i.e. those produced by `defineCommand`) pass.
 */
export function isDefinedCommand(value: unknown): value is AnyCommandHandler {
	if (typeof value !== "object" || value === null) return false;
	if (!Object.hasOwn(value, DEFINE_COMMAND_MARKER)) return false;
	return Reflect.get(value, DEFINE_COMMAND_MARKER) === true;
}

/**
 * Type-erased command handler for use in dispatch maps.
 * Preserves the `execute` signature without carrying generic type params.
 */
export type AnyCommandHandler = CommandHandler<keyof Registry, string>;

// ─── defineCommand ───────────────────────────────────────────────────────────

/**
 * Define a command handler for a verb×resource pair.
 *
 * Flags and positionals are derived from the command registry —
 * no ceremony, no duplication. The handler receives fully typed
 * parameters.
 *
 * ```ts
 * export const getProcessDefinition = defineCommand(
 *   "get",
 *   "process-definition",
 *   async (ctx, flags, args) => {
 *     // ctx.client is CamundaClient
 *     // flags.xml is boolean | undefined
 *     // args.key is ProcessDefinitionKey
 *   },
 * );
 * ```
 */
/** Options of `defineCommand`. */
export interface CommandOptions {
	/**
	 * Hints printed after the error message of a failed command, e.g. how
	 * to check whether a create whose outcome is unknown was applied.
	 * Returns `undefined` for the framework's default hints.
	 */
	errorHints?(error: unknown): string[] | undefined;
}

/**
 * The default hints for an `outcome-unknown` error: the request was sent
 * but its answer was lost, so it may have been applied.
 */
function outcomeUnknownHints(error: unknown): string[] | undefined {
	if (!isC8ctlError(error) || error.code !== "outcome-unknown")
		return undefined;
	return [
		"The request may have been applied: the cluster's answer was lost. Check the cluster before you retry it.",
	];
}

export function defineCommand<V extends keyof Registry, R extends string>(
	verb: V,
	resource: R,
	handler: (
		ctx: CommandContext,
		flags: InferFlags<ResolvedFlags<V, R>>,
		args: InferPositionals<ResolvedPositionals<V, R>>,
	) => Promise<CommandResult | undefined>,
	options: CommandOptions = {},
): CommandHandler<V, R> {
	// Widen to CommandDef so optional properties are accessible regardless of which verb V is
	const entry: CommandDef = COMMAND_REGISTRY[verb];
	const flagDefs = entry.resourceFlags?.[resource] ?? entry.flags;
	const positionalDefs = entry.resourcePositionals?.[resource] ?? [];

	// Build the handler and stamp the brand as a non-enumerable own property
	// so it doesn't appear in `Object.keys`, spreads, or JSON output but is
	// still detectable by `isDefinedCommand` via `Object.hasOwn`.
	const execute: CommandHandler<V, R>["execute"] = async (
		ctx,
		rawValues,
		rawArgs,
	) => {
		const flags = deserializeFlags(rawValues, flagDefs);
		const args = deserializePositionals(
			rawArgs,
			positionalDefs,
			verb,
			resource,
			ctx.verbose,
		);
		try {
			const result = await handler(
				ctx,
				// biome-ignore lint/plugin: framework-internal assertion — flagDefs resolved from COMMAND_REGISTRY[V][R]
				flags as InferFlags<ResolvedFlags<V, R>>,
				// biome-ignore lint/plugin: framework-internal assertion — positionalDefs resolved from COMMAND_REGISTRY[V][R]
				args as InferPositionals<ResolvedPositionals<V, R>>,
			);
			if (result) await renderCommandResult(result, ctx);
		} catch (error) {
			// Build the framework error prefix.
			//
			// `ctx.resource` is meaningful only for verbs that declare
			// enumerated resources in the registry (e.g. `list process-instance`,
			// `completion bash|zsh|fish|install`). For verbs WITHOUT enumerated
			// resources (deploy/run/watch/…), `ctx.resource` holds the FIRST
			// POSITIONAL argument (e.g. a `.bpmn` file path) per `src/index.ts`,
			// not a resource identifier. Using it in the prefix would leak user
			// input — `Failed to deploy /tmp/foo.bpmn` instead of `Failed to deploy`.
			//
			// Rule:
			//   - enumerated-resource verb → use `ctx.resource` (the actual
			//     user-facing resource, which may differ from the registration
			//     resource for verbs like `completion` that register against
			//     "install" for typing convenience but dispatch many resources).
			//   - resourceless verb → omit the resource segment entirely.
			//   - free-text form (`search <text>`) → the positional is the
			//     user's text, not a resource: omit it too.
			const freeText =
				Object.hasOwn(entry.resourceFlags ?? {}, "") &&
				!isKnownResource(entry, ctx.resource);
			const enumerated =
				(entry.resources?.length ?? 0) > 0 &&
				entry.errorsNameResource !== false &&
				!freeText;
			const errorResource = enumerated ? ctx.resource.replace(/-/g, " ") : "";
			const errorPrefix = errorResource
				? `Failed to ${verb} ${errorResource}`
				: `Failed to ${verb}`;
			handleCommandError(
				ctx.logger,
				errorPrefix,
				error,
				options.errorHints?.(error) ?? outcomeUnknownHints(error),
			);
		}
	};
	return brandHandler<CommandHandler<V, R>>({ verb, resource, execute });
}

/**
 * Stamp the `defineCommand` brand on a handler as a non-enumerable own
 * property, so it doesn't appear in `Object.keys`, spreads, or JSON output
 * but is still detectable by `isDefinedCommand` via `Object.hasOwn`.
 */
function brandHandler<H extends AnyCommandHandler>(
	handler: Omit<H, typeof DEFINE_COMMAND_MARKER>,
): H {
	Object.defineProperty(handler, DEFINE_COMMAND_MARKER, {
		value: true,
		enumerable: false,
		writable: false,
		configurable: false,
	});
	// biome-ignore lint/plugin: framework-internal assertion — brand stamped via defineProperty above to satisfy CommandHandler's required marker
	return handler as H;
}

// ─── deserializeFlags ────────────────────────────────────────────────────────

/**
 * Deserialize raw parseArgs values into typed flags.
 *
 * For each flag in the schema:
 * - If the flag is boolean, extract the boolean value.
 * - If the flag is `multiple: true`, collect every supplied value into an
 *   array (`undefined` when never supplied), applying `validate` to each
 *   element when present.
 * - If the flag has a `validate` function and the raw value is a non-empty
 *   string, call the validator (which returns a branded type).
 * - Otherwise, extract the string value.
 *
 * Validators that throw are intentionally NOT caught here — validation
 * errors should propagate to the top-level error handler.
 */
export function deserializeFlags<F extends Record<string, FlagDef>>(
	values: Record<string, unknown>,
	flagDefs: F,
): InferFlags<F> {
	// Null-prototype: a flag may be named `__proto__` or `constructor`.
	const result: Record<string, unknown> = Object.create(null);

	for (const [key, def] of Object.entries(flagDefs)) {
		const raw = values[key];

		if (raw === undefined || raw === false) {
			result[key] = undefined;
			continue;
		}

		if (def.type === "boolean") {
			result[key] = typeof raw === "boolean" ? raw : undefined;
		} else if (def.multiple) {
			// node:util parseArgs collects repeated `multiple: true` flags into
			// an array. A single occurrence still arrives as a plain string.
			const items = Array.isArray(raw) ? raw : [raw];
			const strings = items.filter(
				(v): v is string => typeof v === "string" && v !== "",
			);
			result[key] =
				strings.length > 0
					? def.validate
						? strings.map((s) => def.validate?.(s))
						: strings
					: undefined;
		} else if (raw === "" && def.keepEmpty === true) {
			result[key] = "";
		} else if (typeof raw === "string" && raw !== "") {
			result[key] = def.validate ? def.validate(raw) : raw;
		} else {
			result[key] = undefined;
		}
	}

	// biome-ignore lint/plugin: internal assertion — result is built key-by-key from flagDefs, matching InferFlags<F> structurally
	return result as InferFlags<F>;
}

// ─── deserializePositionals ──────────────────────────────────────────────────

/**
 * Deserialize raw positional strings into a typed named record.
 *
 * For each positional in the schema (in order):
 * - If required and missing, exits with an error message.
 * - If a `validate` function is present, calls it to produce a branded type.
 * - Otherwise, passes the raw string through.
 *
 * Returns a named record keyed by each positional's `name`.
 */
export function deserializePositionals<P extends readonly PositionalDef[]>(
	raw: string[],
	positionalDefs: P,
	verb: string,
	resource: string,
	verbose = false,
): InferPositionals<P> {
	const result: Record<string, unknown> = {};

	for (let i = 0; i < positionalDefs.length; i++) {
		const def = positionalDefs[i];
		const value = raw[i];

		if (!value) {
			if (def.required) {
				// Build a human-readable label from the positional name:
				// "roleId" → "role ID", "mappingRuleId" → "mapping rule ID", "key" → "key"
				const expandedName = def.name
					.replace(/([a-z])([A-Z])/g, "$1 $2")
					.toLowerCase()
					.replace(/\bid\b/gi, "ID");

				// If the expanded name already starts with the resource name,
				// use it directly (e.g. "username" for resource "user" → "Username required").
				// Otherwise, prepend the resource as context (e.g. "key" for "user-task" → "User task key required").
				const resourceNorm = resource.replace(/-/g, " ");
				const alreadyDescriptive = expandedName
					.toLowerCase()
					.startsWith(resourceNorm.toLowerCase());

				let displayLabel: string;
				if (alreadyDescriptive) {
					displayLabel =
						expandedName.charAt(0).toUpperCase() + expandedName.slice(1);
				} else {
					// Singularize trailing "s" for the prefix (e.g. "jobs" → "Job")
					const prefix = resourceNorm.replace(/s$/, "");
					displayLabel =
						prefix.charAt(0).toUpperCase() +
						prefix.slice(1) +
						" " +
						expandedName;
				}

				getLogger().error(
					`${displayLabel} required. Usage: c8 ${verb} ${resource} <${def.name}>`,
				);
				process.exit(1);
			}
			result[def.name] = undefined;
			continue;
		}

		if (!def.validate) {
			result[def.name] = value;
			continue;
		}
		try {
			result[def.name] = def.validate(value);
		} catch (error) {
			// Under --verbose, let the raw validator error reach the top-level
			// handler so its full diagnostics (stack included) are shown.
			if (verbose) throw error;
			getLogger().error(
				invalidPositionalMessage(def.name, resource, value, error),
				undefined,
				{ code: "invalid-input" },
			);
			process.exit(1);
		}
	}

	// biome-ignore lint/plugin: internal assertion — result is built key-by-key from positionalDefs, matching InferPositionals<P> structurally
	return result as InferPositionals<P>;
}

/**
 * Build the user-facing message for a positional whose `validate` rejected
 * its value (e.g. an SDK branded key that is not a number), instead of
 * surfacing the SDK's raw constraint error with a stack trace.
 */
export function invalidPositionalMessage(
	name: string,
	resource: string,
	value: string,
	error: unknown,
): string {
	const expandedName = name
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.replace(/\bid\b/gi, "ID");
	const resourceNorm = resource.replace(/-/g, " ").replace(/s$/, "");
	const label = expandedName.startsWith(resourceNorm.toLowerCase())
		? expandedName
		: `${resourceNorm} ${expandedName}`;
	const raw = error instanceof Error ? error.message : String(error);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI colour codes from SDK messages
	const clean = raw.replace(/\x1b\[[0-9;]*m/g, "");
	const reason = clean.includes("^-?[0-9]+$")
		? "it must be a number"
		: clean.split("Needs to match")[0].trim();
	return `Invalid ${label} '${value}': ${reason}`;
}

// ─── renderResult ────────────────────────────────────────────────────────────

/**
 * Render a `CommandResult` to the user via the logger.
 *
 * This is the single rendering point for all command output —
 * handlers never call logger.table/json/output/info directly.
 *
 * During migration, handlers that still do their own I/O return
 * `undefined` (implicit void) — renderResult is a no-op in that case.
 */
export function renderResult(result: CommandResult, ctx: CommandContext): void {
	if (!result) return;
	const { logger, sortBy, sortOrder } = ctx;

	switch (result.kind) {
		case "list":
			if (result.items.length > 0) {
				const sorted = sortTableData(result.items, sortBy, logger, sortOrder);
				logger.table(sorted);
			} else {
				logger.info(result.emptyMessage, { essential: true });
			}
			break;
		case "get":
			if (result.message) logger.info(result.message);
			logger.json(result.data);
			break;
		case "raw":
			logger.output(result.content);
			break;
		case "dryRun":
			// --fields meant for the response must not empty the preview.
			logger.json(displayRequestPreview(result.info), { fields: "preview" });
			break;
		case "info":
			// An info result is the command's answer (e.g. "no form").
			logger.info(result.message, { essential: true });
			break;
		case "success":
			logger.success(result.message, result.key);
			break;
		case "none":
		case "never":
			break;
	}
}

/**
 * `renderResult`, after naming the login a previewed request would use.
 */
export async function renderCommandResult(
	result: CommandResult,
	ctx: CommandContext,
): Promise<void> {
	if (result.kind === "dryRun") {
		await showLoginTarget(ctx.logger, result.loginTarget);
	}
	renderResult(result, ctx);
}

// ─── dryRun ──────────────────────────────────────────────────────────────────

/** Query-string values a previewed request may carry. */
export type DryRunQuery = Readonly<Record<string, string | number | boolean>>;

type PathParamsArg<Op extends OperationId> = [keyof PathParamsOf<Op>] extends [
	never,
]
	? { readonly pathParams?: undefined }
	: { readonly pathParams: PathParamsOf<Op> };

/**
 * One request a command would send, named by the SDK operation it calls.
 *
 * Method and path come from the SDK's operation map, so a preview cannot
 * drift from the request the client sends. `pathParams` is required exactly
 * when the operation's path has placeholders.
 */
export type DryRunRequest<Op extends OperationId = OperationId> =
	Op extends OperationId
		? {
				readonly operation: Op;
				readonly query?: DryRunQuery;
				readonly body?: unknown;
			} & PathParamsArg<Op>
		: never;

/** A request to preview: named parts, or a service's client call. */
export type PreviewableRequest = DryRunRequest | ClientCall;

/** What a command passes to `ctx.dryRun()`: one request, or several in order. */
export type DryRunOptions = {
	readonly command: string;
	readonly profile?: string;
} & (PreviewableRequest | { readonly requests: readonly PreviewableRequest[] });

/** A previewed request as printed: method, full URL and optional body. */
export interface DryRunRequestPreview {
	readonly method: string;
	readonly url: string;
	readonly body?: unknown;
}

/**
 * `buildOperationUrl` seen through a non-generic signature. The SDK types it per
 * operation (`PathParamsOf<Op>`), which a value of the `OperationId` union cannot
 * satisfy; `DryRunRequest` already ties each operation to its own path
 * parameters at the call site, so the widening happens only here. A method
 * signature is used because its parameters are checked bivariantly.
 */
interface OperationUrlBuilder {
	build(
		operation: OperationId,
		pathParams: Readonly<Record<string, string | number | bigint>>,
		restBaseUrl: string,
		options: { restAddressExact: boolean },
	): string;
}
const operationUrl: OperationUrlBuilder = { build: buildOperationUrl };

/**
 * Resolve a request to the method and full URL the SDK client would use for
 * `profile`: the profile's REST base (with the SDK's `/v2` rule and
 * `exactBaseUrl`), the operation's server and path, and the query string.
 */
export function previewRequest(
	request: PreviewableRequest,
	profile?: string,
): DryRunRequestPreview {
	assertNoDotSegmentOperationParams(
		request.operation,
		"input" in request ? request.input : request.pathParams,
	);
	if ("input" in request) {
		const { method, url, body } = buildOperationRequest(
			request.operation,
			{ ...request.input },
			restBaseUrlForProfile(profile),
			{ restAddressExact: restAddressExactForProfile(profile) },
		);
		return { method, url, ...(body !== undefined && { body }) };
	}
	const meta = operations[request.operation];
	const url = new URL(
		operationUrl.build(
			request.operation,
			request.pathParams ?? {},
			restBaseUrlForProfile(profile),
			{ restAddressExact: restAddressExactForProfile(profile) },
		),
	);
	for (const [name, value] of Object.entries(request.query ?? {})) {
		url.searchParams.set(name, String(value));
	}
	return {
		method: meta.method,
		url: url.toString(),
		...(request.body !== undefined && { body: request.body }),
	};
}

/**
 * Build the `ctx.dryRun()` helper bound to this invocation's --dry-run state.
 *
 * When dry-run is active it returns a `DryRunResult` describing the request
 * that *would* be sent; otherwise it returns null so the handler proceeds. The
 * dry-run flag is captured once at context construction (the composition root),
 * so handlers obtain it from `ctx` and never read it off the global runtime.
 *
 * A single request prints `{ method, url, body? }`; a command that sends
 * several requests passes `requests` and prints them as `requests: [...]`.
 *
 * Usage in handlers:
 * ```ts
 * const dr = ctx.dryRun({ command: "get pi", operation: "getProcessInstance", pathParams: { processInstanceKey: key }, profile: ctx.profile });
 * if (dr) return dr;
 * ```
 */
export type DryRunFn = (opts: DryRunOptions) => DryRunResult | null;

export function createDryRun(isDryRun: boolean): DryRunFn {
	return (opts) => {
		if (!isDryRun) return null;
		const preview =
			"requests" in opts
				? {
						requests: opts.requests.map((r) => previewRequest(r, opts.profile)),
					}
				: previewRequest(opts, opts.profile);
		return {
			kind: "dryRun",
			info: { dryRun: true, command: opts.command, ...preview },
			loginTarget: loginTargetForProfile(opts.profile),
		};
	};
}

// ─── defineServiceCommand ──────────────────────────────────────────────────

/** Context fields a command's flags may map to a service input. */
export type CommandScope = Pick<
	CommandContext,
	| "tenantId"
	| "limit"
	| "all"
	| "between"
	| "dateField"
	| "sortBy"
	| "sortOrder"
	| "version"
	| "resource"
	| "positionals"
	| "deprecatedAlias"
>;

/**
 * A CLI command backed by a service (`src/services/`): how flags
 * become the service input, what `--dry-run` shows, and how the result
 * is rendered.
 */
export interface ServiceBinding<
	V extends keyof Registry,
	R extends string,
	Input extends object,
	Output,
> {
	/** Map parsed flags, positionals and context to the service input. */
	toInput(
		flags: InferFlags<ResolvedFlags<V, R>>,
		args: InferPositionals<ResolvedPositionals<V, R>>,
		scope: CommandScope,
	): Input;
	/** What `--dry-run` shows instead of running the service. */
	dryRun?: {
		command: string;
		request(
			input: Input,
			tenantId: string | undefined,
		): DryRunRequest | ClientCall;
	};
	/** The service; the host adds the target and tenant. */
	service(
		input: Input & { target: Target; tenantId?: string },
		ctx: C8ctlContext,
	): Promise<Output>;
	/**
	 * One line naming the default filters that apply to this input, printed
	 * dimmed before the result (on stderr in JSON mode, like all info
	 * messages); undefined when none apply.
	 */
	defaultCriteria?(input: Input): string | undefined;
	/** Render the result for the terminal (table, JSON, message). */
	render(output: Output, input: Input, scope: CommandScope): CommandResult;
	/** Hints printed after the error message (see `CommandOptions`). */
	errorHints?(error: unknown): string[] | undefined;
}

/**
 * The cluster input of a service the CLI runs: the client it resolved
 * from `--profile`, session and env, and the active tenant.
 */
export function clusterInputOf(ctx: CommandContext): ClusterInput {
	return { target: { client: ctx.client }, tenantId: ctx.tenantId };
}

/**
 * Define a command whose work is a service. The CLI handler builds the
 * input, handles `--dry-run`, runs the service with the client the CLI
 * resolved from `--profile`, session and env, and renders the result.
 */
export function defineServiceCommand<
	V extends keyof Registry,
	R extends string,
	Input extends object,
	Output,
>(
	verb: V,
	resource: R,
	binding: ServiceBinding<V, R, Input, Output>,
): CommandHandler<V, R> {
	return defineCommand(
		verb,
		resource,
		async (ctx, flags, args) => {
			const input = binding.toInput(flags, args, ctx);
			if (binding.dryRun) {
				const dr = ctx.dryRun({
					command: binding.dryRun.command,
					profile: ctx.profile,
					...binding.dryRun.request(input, ctx.tenantId),
				});
				if (dr) return dr;
			}
			const output = await binding.service(
				{ ...input, ...clusterInputOf(ctx) },
				{},
			);
			const criteria = binding.defaultCriteria?.(input);
			if (criteria) {
				// styleText leaves the text plain when stdout is no colour terminal.
				ctx.logger.info(
					ctx.logger.mode === "text" ? styleText("dim", criteria) : criteria,
				);
			}
			return binding.render(output, input, ctx);
		},
		binding.errorHints ? { errorHints: binding.errorHints } : {},
	);
}

// ─── Operation commands (registry-declared) ────────────────────────────────

/**
 * The input of an operation command: its defaults, then each declared
 * positional and flag that was given, under its operation input field
 * (a flag with a parser gives the parsed value).
 */
export function operationInputOf(
	def: OperationCommandDef,
	flags: Readonly<Record<string, unknown>>,
	args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	const input: Record<string, unknown> = { ...def.defaults };
	for (const [name, field] of Object.entries(def.positionals ?? {})) {
		if (args[name] !== undefined) input[field] = args[name];
	}
	for (const [name, mapping] of Object.entries(def.flags ?? {})) {
		if (flags[name] === undefined) continue;
		if (typeof mapping === "string") {
			input[mapping] = flags[name];
			continue;
		}
		const value = mapping.parse(flags[name]);
		if (value !== undefined) input[mapping.field] = value;
	}
	return input;
}

/**
 * The handler of a command declared with `resourceOperations` in the
 * registry: builds the operation input from positionals and flags,
 * previews it with `callOperationRequest` on `--dry-run`, else sends it
 * with the generated service and renders the result.
 */
export function defineOperationCommand(
	verb: keyof Registry,
	resource: string,
): AnyCommandHandler {
	const entry: CommandDef = COMMAND_REGISTRY[verb];
	const def = entry.resourceOperations?.[resource];
	if (!def) {
		throw new Error(
			`${verb} ${resource} declares no operation in the registry`,
		);
	}
	return defineCommand(verb, resource, async (ctx, flags, args) => {
		const input = operationInputOf(def, { ...flags }, { ...args });
		if (ctx.isDryRun) {
			const { method, url, body } = callOperationRequest(
				{ operation: def.operation, input },
				ctx.tenantId,
				{
					restAddress: restBaseUrlForProfile(ctx.profile),
					restAddressExact: restAddressExactForProfile(ctx.profile),
				},
			);
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: def.dryRunCommand ?? `${verb} ${resource}`,
					method,
					url,
					...(body !== undefined && { body }),
				},
				loginTarget: loginTargetForProfile(ctx.profile),
			};
		}
		const result = await callOperationByName(
			{ ...clusterInputOf(ctx), operation: def.operation, input },
			{},
		);
		return def.render
			? def.render(result, input)
			: { kind: "get", data: result };
	});
}

/**
 * Dispatch entries (`verb:resource` → handler) for every command the
 * registry backs with a generated operation.
 */
export function operationCommandEntries(): [string, AnyCommandHandler][] {
	return commandRegistryEntries().flatMap(([verb, entry]) =>
		isRegistryVerb(verb)
			? Object.keys(entry.resourceOperations ?? {}).map(
					(resource): [string, AnyCommandHandler] => [
						`${verb}:${resource}`,
						defineOperationCommand(verb, resource),
					],
				)
			: [],
	);
}

/**
 * The dispatch entries of the deprecated resources declared in the
 * registry (`deprecatedResources`): each key runs the handler of its
 * replacement (`wrap` gets it from the dispatch map) after a deprecation
 * notice on stderr, never on stdout or in `--json` output.
 */
export function deprecatedCommandEntries(): {
	key: string;
	replacementKey: string;
	wrap: (target: AnyCommandHandler) => AnyCommandHandler;
}[] {
	return commandRegistryEntries().flatMap(([verb, entry]) =>
		Object.entries(entry.deprecatedResources ?? {}).map(([resource, def]) => ({
			key: `${verb}:${resource}`,
			replacementKey: `${def.replacement.verb}:${def.replacement.resource}`,
			wrap: (target: AnyCommandHandler): AnyCommandHandler => {
				const execute: AnyCommandHandler["execute"] = async (
					ctx,
					rawValues,
					rawArgs,
				) => {
					ctx.logger.warn(deprecationNotice(verb, resource, def.usage));
					// Override without spreading: the context's `client` and
					// `tenantId` are lazy getters, and a spread would call them
					// (building the SDK client even for --dry-run).
					const replacementCtx: CommandContext = Object.create(ctx, {
						deprecatedAlias: { value: true, enumerable: true },
					});
					const defaults = Object.fromEntries(
						Object.entries(def.replacement.flagDefaults ?? {}).filter(
							([flag]) => !rawValues[flag],
						),
					);
					await target.execute(
						replacementCtx,
						{ ...rawValues, ...defaults },
						rawArgs,
					);
				};
				return brandHandler<AnyCommandHandler>({
					verb: target.verb,
					resource: target.resource,
					execute,
				});
			},
		})),
	);
}

/** The notice a deprecated command prints on stderr. */
export function deprecationNotice(
	verb: string,
	resource: string,
	usage: string,
): string {
	return `'c8ctl ${verb} ${resource}' is deprecated and will be removed in the next major version. Use '${usage}' with the same flags instead.`;
}

function isRegistryVerb(verb: string): verb is keyof Registry {
	return Object.hasOwn(COMMAND_REGISTRY, verb);
}
