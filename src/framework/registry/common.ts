/**
 * Shared registry types, resource aliases, environment variable help and
 * the global and search flags used by every command module.
 */

import type { ClusterOperation } from "../../services/index.ts";
import type { CommandResult } from "../command-framework.ts";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface FlagDef {
	/** Value type: "string" expects an argument, "boolean" is a presence flag. */
	type: "string" | "boolean";
	/** One-line description shown in command-level help output. */
	description: string;
	/** Single-character alias (e.g. "k" → -k). */
	short?: string;
	/** When true, the flag must be supplied or the command exits with an error. */
	required?: boolean;
	/**
	 * When true, the flag may be repeated and its values are collected into an
	 * array. Only valid when type is "string". The handler receives string[].
	 */
	multiple?: boolean;
	/**
	 * When true, an empty or value-less occurrence of the flag is an error
	 * instead of being treated as "not supplied". Use it where dropping a
	 * value would silently change what a mutating request does.
	 */
	rejectEmpty?: boolean;
	/**
	 * When true, an explicit empty value (`--flag ""`) reaches the handler as
	 * `""` instead of being dropped as "not supplied" (request-body fields,
	 * where "" is a value of a string field).
	 */
	keepEmpty?: boolean;
	/** SDK enum object for automatic validation (keys are valid values). */
	enum?: Record<string, string>;
	/** When true, flag value is comma-separated and each item is validated against enum. */
	csv?: boolean;
	/**
	 * Transform and validate raw CLI input into a typed value.
	 * Called at the validation boundary before dispatch.
	 * Should throw on invalid input (error message is surfaced to the user).
	 * Each concrete validator returns its branded type (e.g. ProcessDefinitionKey),
	 * erased to unknown here since FlagDef holds heterogeneous validators.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: validators return branded types that vary per flag
	validate?: (value: string) => any;
	/** Rich description for agent-facing help (AI/programmatic consumers). Shown in Agent Flags section. */
	agentDescription?: string;
	/** Scope hint for agent-facing help (e.g. "all commands", "all list/search/get commands"). */
	agentAppliesTo?: string;
}

/**
 * Schema for a single positional argument.
 *
 * - `name`: used as the key in the typed args record and in error messages
 * - `required`: when true, missing value exits with an error
 * - `validate`: optional branded-type constructor (e.g. ProcessDefinitionKey.assumeExists)
 */
export interface PositionalDef {
	name: string;
	required?: boolean;
	// biome-ignore lint/suspicious/noExplicitAny: validators return branded types that vary per positional
	validate?: (value: string) => any;
}

/**
 * A curated command backed by a generated operation: the command
 * has no hand-written handler or service. The framework builds the
 * operation's input from the positionals and flags, previews it with
 * `callOperationRequest` for `--dry-run` and sends it with the generated
 * cluster service (`callOperationByName`, i.e. `callOperation` for an
 * operation named in the registry), with the CLI's client and tenant.
 */
export interface OperationCommandDef {
	/** The SDK operation, e.g. `resolveIncident`. */
	operation: ClusterOperation;
	/** Positional name → operation input field (path parameters). */
	positionals?: Readonly<Record<string, string>>;
	/**
	 * Flag name → operation input field, or `{ field, parse }` to turn the
	 * flag's value into the field's (e.g. parse `--variables` JSON, or an
	 * integer). `parse` may throw `C8ctlError("invalid-input", …)`; a value
	 * it returns as `undefined` leaves the field out.
	 */
	flags?: Readonly<Record<string, string | OperationFlagDef>>;
	/**
	 * Operation input field → value when no positional or flag sets it
	 * (e.g. `fail job` sends `retries: 0`). Fields keep this order in the
	 * request body.
	 */
	defaults?: Readonly<Record<string, unknown>>;
	/** The `command` of the `--dry-run` preview. Default: `<verb> <resource>`. */
	dryRunCommand?: string;
	/**
	 * Turn the operation's result into the command's output. Default: the
	 * result as is (`{ kind: "get", data: result }`), which `--json` prints.
	 */
	render?: (
		result: unknown,
		input: Readonly<Record<string, unknown>>,
	) => CommandResult;
}

/** A flag of an operation command that maps to an input field by a parser. */
export interface OperationFlagDef {
	/** The operation input field. */
	field: string;
	/** The field's value from the flag's (given) value. */
	parse: (value: unknown) => unknown;
}

export interface CommandDef {
	description: string;
	mutating: boolean;
	/** When true, a positional resource argument is required after the verb. */
	requiresResource: boolean;
	/** Valid resource names (canonical short forms used in help). */
	resources: string[];
	/**
	 * Verb-level flag schema. Per-resource flags must live exclusively in
	 * `resourceFlags` — they are *not* duplicated here. Mixing a flag into
	 * both buckets defeats unknown-flag detection (#256), and the
	 * structural disjointness invariant in
	 * `tests/unit/command-registry.test.ts` will fail.
	 *
	 * **Effective-resolution semantics** (see `ResolvedFlags` in
	 * `src/command-framework.ts` and `validateFlags` in `src/index.ts`):
	 * the handler's typed `flags` parameter and `validateFlags`'s
	 * required-field/validator checks resolve to
	 * `resourceFlags[resource] ?? flags`. So for a verb that declares
	 * **both** `flags` and `resourceFlags[r]`, the verb-level `flags` are
	 * **not** seen by the handler or by `validateFlags` when dispatching to
	 * resource `r` — only `resourceFlags[r]` is. Verb-level `flags` are
	 * still treated as valid by `detectUnknownFlags`, so
	 * `detectUnknownFlags`/`warnUnknownFlags` will not emit an
	 * unknown-flag warning for them, and stage 2 of the argv parser
	 * (`parseVerbArgs`) still parses them, but they will not flow into the
	 * handler's typed parameter for any resource that has its own bucket.
	 *
	 * Practical guidance: if a flag must be visible to the handler for a
	 * given resource, declare it in that resource's `resourceFlags` bucket
	 * (typically by spreading a shared constant such as `SEARCH_FLAGS`
	 * into each per-resource bucket). Reserve verb-level `flags` for verbs
	 * with no `resourceFlags` at all, or for flags that are deliberately
	 * parse-only on resources with their own bucket.
	 */
	flags: Record<string, FlagDef>;
	/**
	 * Per-resource flag scoping. Keys are canonical resource names.
	 * Flags declared here must not also appear in `flags` (see above).
	 *
	 * When a resource has an entry here, the framework resolves the
	 * effective flag schema as `resourceFlags[resource]` and **ignores**
	 * the verb-level `flags` for handler typing and `validateFlags`.
	 * Stage 2 of the argv parser parses `flags` plus only the requested
	 * resource's bucket, and the scoping lets `warnUnknownFlags` warn when a
	 * flag is passed against a resource that does not declare it. See the doc on `flags`
	 * above for the full effective-resolution semantics.
	 */
	resourceFlags?: Record<string, Record<string, FlagDef>>;
	/** Per-resource positional argument schemas. Keys are canonical resource names. */
	resourcePositionals?: Record<string, readonly PositionalDef[]>;
	/**
	 * Resources whose command is a generated operation (see
	 * `OperationCommandDef`). Keys are canonical resource names; the
	 * dispatch map gets their handlers from `operationCommandEntries()`.
	 */
	resourceOperations?: Record<string, OperationCommandDef>;
	/**
	 * Deprecated resources of this verb, by canonical resource name. Each
	 * still runs, as the command it names in `replacement` (a verb and
	 * resource with a dispatch handler, e.g. `list process-instance`), and
	 * prints a deprecation notice on stderr naming `usage`. `flagDefaults`
	 * are flag values the replacement gets when the user gave none (e.g.
	 * `state: "any"` or `allVersions: true`, so no default filter applies).
	 */
	deprecatedResources?: Readonly<Record<string, DeprecatedResourceDef>>;
	/** Verb aliases that dispatch to this command (e.g. "rm" → remove, "w" → watch). */
	aliases?: string[];
	/**
	 * Override the resource column in `c8ctl help` output.
	 * Auto-derived from resources/positionals when omitted.
	 */
	helpResource?: string;
	/**
	 * Override the description shown in `c8ctl help` output.
	 * Falls back to `description` when omitted.
	 */
	helpDescription?: string;
	/**
	 * When false, an error is prefixed "Failed to <verb>" without the resource,
	 * for verbs whose resource words are not a resource noun (e.g. `cluster-api`).
	 */
	errorsNameResource?: boolean;
	/**
	 * Shell-completion words offered after a resource word, by resource
	 * (e.g. the operation words of `cluster-api process-instance`).
	 */
	resourceWords?: Readonly<Record<string, readonly string[]>>;
	/**
	 * When true, `c8ctl help <verb>` is listed in the footer of main help.
	 * Derived: true for any verb with a showCommandHelp handler.
	 */
	hasDetailedHelp?: boolean;
	/**
	 * Short label for the `c8ctl help <verb>` footer entry.
	 * Defaults to "Show <verb> command with all flags".
	 */
	helpFooterLabel?: string;
	/**
	 * Examples shown in the top-level `c8ctl help` Examples section.
	 * Each entry: { command, description }. Rendered in declaration order.
	 */
	helpExamples?: readonly { command: string; description: string }[];
	/**
	 * Extra lines appended to `c8ctl help <verb>` after the flags — for
	 * usage notes that don't fit the flag schema (e.g. mcp-proxy's
	 * [mcp-path] values and connection precedence).
	 */
	helpNotes?: readonly string[];
	/**
	 * Extra Markdown lines rendered only on the generated docs page
	 * (docs/command-reference.md), after the examples — for content that
	 * has no place in terminal help (e.g. an exit-code table).
	 */
	docsNotes?: readonly string[];
}

/** A deprecated resource of a verb (see `CommandDef.deprecatedResources`). */
export interface DeprecatedResourceDef {
	/** The verb and canonical resource that run instead, e.g. `list process-instance`. */
	replacement: {
		verb: string;
		resource: string;
		flagDefaults?: Readonly<Record<string, string | boolean>>;
	};
	/** The command the notice names, e.g. `c8ctl list pi --state=any`. */
	usage: string;
}

// ─── Resource Aliases ────────────────────────────────────────────────────────

/**
 * Maps short/plural resource names to their canonical singular form.
 * Used by the dispatch layer to normalize user input before lookup.
 *
 * A null-prototype object, so a lookup such as `RESOURCE_ALIASES["constructor"]`
 * (an extension may name a resource anything) is `undefined`, never an
 * inherited `Object.prototype` member.
 */
export const RESOURCE_ALIASES: Record<string, string> = Object.assign(
	Object.create(null),
	{
		pi: "process-instance",
		"process-instances": "process-instance",
		pd: "process-definition",
		"process-definitions": "process-definition",
		ut: "user-task",
		"user-tasks": "user-task",
		inc: "incident",
		incidents: "incident",
		msg: "message",
		vars: "variable",
		variables: "variable",
		var: "variable",
		profile: "profile",
		profiles: "profile",
		plugin: "plugin",
		plugins: "plugin",
		auth: "authorization",
		authorizations: "authorization",
		mr: "mapping-rule",
		"mapping-rules": "mapping-rule",
		users: "user",
		roles: "role",
		groups: "group",
		tenants: "tenant",
		ws: "wait-state",
		"wait-states": "wait-state",
		ei: "element-instance",
		"element-instances": "element-instance",
		"message-subscriptions": "message-subscription",
		"cluster-variables": "cluster-variable",
		secrets: "secret",
	},
);

// ─── Environment Variables ───────────────────────────────────────────────────

/**
 * The CAMUNDA_* environment variables c8ctl resolves when no `--profile` or
 * session profile is selected, rendered as a dedicated "Environment
 * Variables" section in the top-level `c8ctl help` output and in
 * `c8ctl help mcp-proxy`. Kept out of the Flags section on purpose — that
 * section is scoped to GLOBAL_FLAGS (see the class-scoped guard in
 * tests/unit/help.test.ts), and an env var listed as a flag would imply it
 * is a CLI option.
 */
export const ENVIRONMENT_VARIABLES_HELP: readonly {
	name: string;
	description: string;
}[] = [
	{
		name: "CAMUNDA_BASE_URL",
		description: "Cluster base URL (e.g. http://localhost:8080/v2)",
	},
	{
		name: "CAMUNDA_REST_ADDRESS",
		description:
			"SDK-standard alias for CAMUNDA_BASE_URL; CAMUNDA_BASE_URL wins when both are set",
	},
	{
		name: "CAMUNDA_AUTH_STRATEGY",
		description:
			"Authentication strategy: NONE, BASIC, or OAUTH (default: derived from the credentials present)",
	},
	{ name: "CAMUNDA_CLIENT_ID", description: "OAuth client ID" },
	{ name: "CAMUNDA_CLIENT_SECRET", description: "OAuth client secret" },
	{ name: "CAMUNDA_OAUTH_URL", description: "OAuth token endpoint" },
	{ name: "CAMUNDA_TOKEN_AUDIENCE", description: "OAuth token audience" },
	{ name: "CAMUNDA_OAUTH_SCOPE", description: "OAuth scope (space-separated)" },
	{ name: "CAMUNDA_USERNAME", description: "Basic authentication username" },
	{ name: "CAMUNDA_PASSWORD", description: "Basic authentication password" },
	{ name: "CAMUNDA_DEFAULT_TENANT_ID", description: "Default tenant ID" },
];

// ─── Global Flags ────────────────────────────────────────────────────────────

/**
 * Flags accepted by every command (infrastructure/agent flags).
 */
export const GLOBAL_FLAGS = {
	help: { type: "boolean", description: "Show help", short: "h" },
	version: {
		type: "string",
		description:
			"Show CLI version, or filter by process definition version on supported commands",
		short: "v",
	},
	profile: { type: "string", description: "Use a specific profile" },
	"dry-run": {
		type: "boolean",
		description: "Preview the API request without executing",
		agentDescription:
			"Preview the API request that would be sent, without executing it.\nEmits JSON: { dryRun, command, method, url, body }\nAlways exits 0.\nException: element-template update previews a migration (with --json it emits { dryRun, command, results, summary }; otherwise a text report) and exits 1 when an element would fail to migrate or the write would need --allow-lossy.",
		agentAppliesTo: "all commands",
	},
	verbose: { type: "boolean", description: "Show verbose output" },
	quiet: {
		type: "boolean",
		description: "Hide informational and success messages",
		short: "q",
		agentDescription:
			"Hide informational and success messages (status lines, progress, " +
			'"✓ … done" confirmations) in both text and JSON output modes.\n' +
			"A command's data and answer (including the key of a created resource, " +
			"printed bare in text mode), warnings and errors are still printed, " +
			"and the exit code is unchanged.",
		agentAppliesTo: "all commands",
	},
	fields: {
		type: "string",
		description: "Comma-separated list of fields to display",
		agentDescription:
			"Comma-separated list of output fields to include.\nReduces context window size when parsing output.\nExample: c8ctl list pi --fields Key,State,processDefinitionId\nCase-insensitive.",
		agentAppliesTo:
			"all list/search/get commands; in JSON mode also any success record with a key on stdout (e.g. create pi, run, upgrade plugin)",
	},
	json: {
		type: "boolean",
		description:
			"Force JSON output for this invocation (does not persist; overrides session state and C8CTL_OUTPUT_MODE)",
		agentDescription:
			"Per-invocation JSON output. Equivalent to setting outputMode=json for one command without mutating session.json.\nPrecedence: --json > C8CTL_OUTPUT_MODE > persisted session state.",
		agentAppliesTo: "all commands",
	},
	yes: {
		type: "boolean",
		description: "Skip confirmation prompts",
		short: "y",
		agentDescription:
			"Skip interactive confirmation prompts. Mutating commands may prompt " +
			"for confirmation before proceeding (e.g. deploy with multiple profiles, " +
			"removing a profile). Pass --yes to skip all such prompts " +
			"(useful for scripts and CI).",
		agentAppliesTo: "mutating commands",
	},
} as const satisfies Record<string, FlagDef>;

/**
 * Flags shared across all search/list commands.
 */
export const SEARCH_FLAGS = {
	sortBy: { type: "string", description: "Sort results by field" },
	asc: { type: "boolean", description: "Sort ascending" },
	desc: { type: "boolean", description: "Sort descending" },
	limit: { type: "string", description: "Maximum number of results" },
	between: {
		type: "string",
		description:
			"Date range filter (e.g. 2024-01-01..2024-12-31, ..2024-12-31, 2024-01-01..)",
	},
	dateField: {
		type: "string",
		description: "Date field for --between filter",
	},
} as const satisfies Record<string, FlagDef>;
