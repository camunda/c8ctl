/**
 * Declarative command registry — single source of truth for all
 * verb×resource combinations, their flags, constraints, and metadata.
 *
 * Consumers (help, completion, validation, dispatch) derive their
 * data from this registry instead of maintaining separate copies.
 */

import {
	AuthorizationKey,
	BusinessId,
	ClusterVariableKindEnum,
	ClusterVariableName,
	ClusterVariableScopeEnum,
	ElementInstanceKey,
	ElementInstanceStateEnum,
	GroupId,
	IncidentKey,
	JobKey,
	MappingRuleId,
	MessageSubscriptionStateEnum,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ProcessInstanceKey,
	RoleId,
	TenantId,
	Username,
	UserTaskKey,
	WaitStateTypeEnum,
} from "@camunda8/orchestration-cluster-api";
import {
	type ApiCatalog,
	clusterApiCatalog,
	clusterApiOperationWords,
	clusterApiQueryFlags,
	clusterApiResources,
	hubApiCatalog,
} from "../utils/index.ts";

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
		agentAppliesTo: "all list/search/get commands",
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

// ─── Reusable flag sets ──────────────────────────────────────────────────────

const PI_SEARCH_FLAGS = {
	businessId: {
		type: "string",
		description: "Filter by Business ID (Camunda 8.9+)",
		validate: BusinessId.assumeExists,
	},
	bpmnProcessId: {
		type: "string",
		description: "Filter by BPMN process ID",
	},
	id: { type: "string", description: "Filter by BPMN process ID (alias)" },
	processDefinitionId: {
		type: "string",
		description: "Filter by process definition ID",
		validate: ProcessDefinitionId.assumeExists,
	},
	processDefinitionKey: {
		type: "string",
		description: "Filter by process definition key",
		validate: ProcessDefinitionKey.assumeExists,
	},
	state: {
		type: "string",
		description: "Filter by state (ACTIVE, COMPLETED, etc)",
	},
	key: { type: "string", description: "Filter by key" },
	parentProcessInstanceKey: {
		type: "string",
		description: "Filter by parent process instance key",
		validate: ProcessInstanceKey.assumeExists,
	},
	iid: {
		type: "string",
		description: "Case-insensitive filter by BPMN process ID",
	},
} as const satisfies Record<string, FlagDef>;

const CREATE_PI_FLAGS = {
	processDefinitionId: {
		type: "string",
		description: "Process definition ID (BPMN process ID)",
		validate: ProcessDefinitionId.assumeExists,
	},
	id: {
		type: "string",
		description: "Process definition ID (alias for --processDefinitionId)",
	},
	bpmnProcessId: {
		type: "string",
		description: "BPMN process ID (alias for --processDefinitionId)",
	},
	businessId: {
		type: "string",
		description: "Business ID for the process instance (Camunda 8.9+)",
		validate: BusinessId.assumeExists,
	},
	variables: {
		type: "string",
		description: "JSON variables (or @file.json / @- to read from file/stdin)",
	},
	startElementId: {
		type: "string",
		multiple: true,
		rejectEmpty: true,
		description:
			"Start the instance at this element instead of the start event (repeatable)",
	},
	awaitCompletion: {
		type: "boolean",
		description: "Wait for process to complete",
	},
	fetchVariables: {
		type: "boolean",
		description: "Fetch result variables on completion",
	},
	requestTimeout: {
		type: "string",
		description: "Await timeout in milliseconds",
	},
} as const satisfies Record<string, FlagDef>;

const CREATE_USER_FLAGS = {
	username: {
		type: "string",
		description: "Username",
		validate: Username.assumeExists,
	},
	name: { type: "string", description: "Display name" },
	email: { type: "string", description: "Email address" },
	password: { type: "string", description: "Password" },
} as const satisfies Record<string, FlagDef>;

const CREATE_ROLE_FLAGS = {
	roleId: {
		type: "string",
		description: "Role ID",
		validate: RoleId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
} as const satisfies Record<string, FlagDef>;

const CREATE_GROUP_FLAGS = {
	groupId: {
		type: "string",
		description: "Group ID",
		validate: GroupId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
} as const satisfies Record<string, FlagDef>;

const CREATE_TENANT_FLAGS = {
	tenantId: {
		type: "string",
		description: "Tenant ID",
		validate: TenantId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
} as const satisfies Record<string, FlagDef>;

const CREATE_MAPPING_RULE_FLAGS = {
	mappingRuleId: {
		type: "string",
		description: "Mapping rule ID",
		validate: MappingRuleId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
	claimName: { type: "string", description: "Claim name" },
	claimValue: { type: "string", description: "Claim value" },
} as const satisfies Record<string, FlagDef>;

const PD_SEARCH_FLAGS = {
	bpmnProcessId: {
		type: "string",
		description: "Filter by BPMN process ID",
	},
	id: { type: "string", description: "Filter by BPMN process ID (alias)" },
	processDefinitionId: {
		type: "string",
		description: "Filter by process definition ID",
		validate: ProcessDefinitionId.assumeExists,
	},
	name: { type: "string", description: "Filter by name" },
	key: { type: "string", description: "Filter by key" },
	iid: {
		type: "string",
		description: "Case-insensitive filter by BPMN process ID",
	},
	iname: { type: "string", description: "Case-insensitive filter by name" },
} as const satisfies Record<string, FlagDef>;

const UT_SEARCH_FLAGS = {
	state: { type: "string", description: "Filter by state" },
	assignee: { type: "string", description: "Filter by assignee" },
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		validate: ProcessInstanceKey.assumeExists,
	},
	processDefinitionKey: {
		type: "string",
		description: "Filter by process definition key",
		validate: ProcessDefinitionKey.assumeExists,
	},
	elementId: { type: "string", description: "Filter by element ID" },
	iassignee: {
		type: "string",
		description: "Case-insensitive filter by assignee",
	},
} as const satisfies Record<string, FlagDef>;

const INC_SEARCH_FLAGS = {
	state: { type: "string", description: "Filter by state" },
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		validate: ProcessInstanceKey.assumeExists,
	},
	processDefinitionKey: {
		type: "string",
		description: "Filter by process definition key",
		validate: ProcessDefinitionKey.assumeExists,
	},
	bpmnProcessId: {
		type: "string",
		description: "Filter by BPMN process ID",
	},
	id: { type: "string", description: "Filter by BPMN process ID (alias)" },
	processDefinitionId: {
		type: "string",
		description: "Filter by process definition ID",
		validate: ProcessDefinitionId.assumeExists,
	},
	errorType: { type: "string", description: "Filter by error type" },
	errorMessage: {
		type: "string",
		description: "Filter by error message",
	},
	ierrorMessage: {
		type: "string",
		description: "Case-insensitive filter by error message",
	},
	iid: {
		type: "string",
		description: "Case-insensitive filter by BPMN process ID",
	},
} as const satisfies Record<string, FlagDef>;

/** `list incident` has no called-instance search. */
const INC_SEARCH_ONLY_FLAGS = {
	...INC_SEARCH_FLAGS,
	includeCalled: {
		type: "boolean",
		description:
			"Also include incidents of the process and decision instances that --processInstanceKey called (combined with other filters: Camunda 8.9+)",
	},
} as const satisfies Record<string, FlagDef>;

const JOB_SEARCH_FLAGS = {
	state: { type: "string", description: "Filter by state" },
	type: { type: "string", description: "Filter by job type" },
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		validate: ProcessInstanceKey.assumeExists,
	},
	processDefinitionKey: {
		type: "string",
		description: "Filter by process definition key",
		validate: ProcessDefinitionKey.assumeExists,
	},
	itype: {
		type: "string",
		description: "Case-insensitive filter by job type",
	},
} as const satisfies Record<string, FlagDef>;

const VAR_SEARCH_FLAGS = {
	name: { type: "string", description: "Filter by variable name" },
	value: { type: "string", description: "Filter by value" },
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		validate: ProcessInstanceKey.assumeExists,
	},
	scopeKey: { type: "string", description: "Filter by scope key" },
	fullValue: {
		type: "boolean",
		description: "Return full variable values (not truncated)",
	},
	iname: {
		type: "string",
		description: "Case-insensitive filter by name",
	},
	ivalue: {
		type: "string",
		description: "Case-insensitive filter by value",
	},
} as const satisfies Record<string, FlagDef>;

const USER_SEARCH_FLAGS = {
	username: {
		type: "string",
		description: "Filter by username",
		validate: Username.assumeExists,
	},
	name: { type: "string", description: "Filter by name" },
	email: { type: "string", description: "Filter by email" },
} as const satisfies Record<string, FlagDef>;

const ROLE_SEARCH_FLAGS = {
	roleId: { type: "string", description: "Filter by role ID" },
	name: { type: "string", description: "Filter by name" },
} as const satisfies Record<string, FlagDef>;

const GROUP_SEARCH_FLAGS = {
	groupId: { type: "string", description: "Filter by group ID" },
	name: { type: "string", description: "Filter by name" },
} as const satisfies Record<string, FlagDef>;

const TENANT_SEARCH_FLAGS = {
	tenantId: {
		type: "string",
		description: "Filter by tenant ID",
		validate: TenantId.assumeExists,
	},
	name: { type: "string", description: "Filter by name" },
} as const satisfies Record<string, FlagDef>;

const CLUSTER_VARIABLE_TENANT_FLAG = {
	tenantId: {
		type: "string",
		description: "Tenant ID (tenant scope; omit for global scope)",
		validate: TenantId.assumeExists,
	},
} as const satisfies Record<string, FlagDef>;

const CLUSTER_VARIABLE_VALUE_FLAGS = {
	value: {
		type: "string",
		required: true,
		description:
			"JSON object value (or @file.json / @- to read from file/stdin)",
	},
	metadata: {
		type: "string",
		description:
			"JSON object of string/number metadata (or @file.json / @-; Camunda 8.10+)",
	},
	...CLUSTER_VARIABLE_TENANT_FLAG,
} as const satisfies Record<string, FlagDef>;

const CREATE_CLUSTER_VARIABLE_FLAGS = {
	...CLUSTER_VARIABLE_VALUE_FLAGS,
	kind: {
		type: "string",
		description:
			"Variable kind (JSON, SECRET_REFERENCE; default JSON; Camunda 8.10+)",
		enum: ClusterVariableKindEnum,
	},
} as const satisfies Record<string, FlagDef>;

const CLUSTER_VARIABLE_SEARCH_FLAGS = {
	name: {
		type: "string",
		description: "Filter by name (supports wildcards)",
	},
	value: {
		type: "string",
		description: "Filter by value (supports wildcards)",
	},
	scope: {
		type: "string",
		description: "Filter by scope (GLOBAL, TENANT)",
		enum: ClusterVariableScopeEnum,
	},
	tenantId: {
		type: "string",
		description: "Filter by tenant ID",
		validate: TenantId.assumeExists,
	},
	kind: {
		type: "string",
		description: "Filter by kind (JSON, SECRET_REFERENCE; Camunda 8.10+)",
		enum: ClusterVariableKindEnum,
	},
	fullValue: {
		type: "boolean",
		description: "Show full (non-truncated) values",
	},
} as const satisfies Record<string, FlagDef>;

const CLUSTER_VARIABLE_POSITIONALS = [
	{
		name: "name",
		required: true,
		validate: ClusterVariableName.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const AUTH_SEARCH_FLAGS = {
	ownerId: { type: "string", description: "Filter by owner ID" },
	ownerType: { type: "string", description: "Filter by owner type" },
	resourceType: {
		type: "string",
		description: "Filter by resource type",
	},
	resourceId: { type: "string", description: "Filter by resource ID" },
} as const satisfies Record<string, FlagDef>;

const AUTH_SEARCH_OWN_FLAGS = {
	...AUTH_SEARCH_FLAGS,
	own: {
		type: "boolean",
		description:
			"Only the authorizations of the authenticated user or client (Camunda 8.10+)",
	},
} as const satisfies Record<string, FlagDef>;

const MR_SEARCH_FLAGS = {
	mappingRuleId: {
		type: "string",
		description: "Filter by mapping rule ID",
	},
	name: { type: "string", description: "Filter by name" },
	claimName: { type: "string", description: "Filter by claim name" },
	claimValue: { type: "string", description: "Filter by claim value" },
} as const satisfies Record<string, FlagDef>;

// ── Wait State enums ──────────────────────────────────────────────────────────

const WAIT_STATE_ELEMENT_TYPE_ENUM = {
	AD_HOC_SUB_PROCESS: "AD_HOC_SUB_PROCESS",
	AD_HOC_SUB_PROCESS_INNER_INSTANCE: "AD_HOC_SUB_PROCESS_INNER_INSTANCE",
	BOUNDARY_EVENT: "BOUNDARY_EVENT",
	BUSINESS_RULE_TASK: "BUSINESS_RULE_TASK",
	CALL_ACTIVITY: "CALL_ACTIVITY",
	END_EVENT: "END_EVENT",
	EVENT_BASED_GATEWAY: "EVENT_BASED_GATEWAY",
	EVENT_SUB_PROCESS: "EVENT_SUB_PROCESS",
	EXCLUSIVE_GATEWAY: "EXCLUSIVE_GATEWAY",
	INCLUSIVE_GATEWAY: "INCLUSIVE_GATEWAY",
	INTERMEDIATE_CATCH_EVENT: "INTERMEDIATE_CATCH_EVENT",
	INTERMEDIATE_THROW_EVENT: "INTERMEDIATE_THROW_EVENT",
	MANUAL_TASK: "MANUAL_TASK",
	MULTI_INSTANCE_BODY: "MULTI_INSTANCE_BODY",
	PARALLEL_GATEWAY: "PARALLEL_GATEWAY",
	PROCESS: "PROCESS",
	RECEIVE_TASK: "RECEIVE_TASK",
	SCRIPT_TASK: "SCRIPT_TASK",
	SEND_TASK: "SEND_TASK",
	SEQUENCE_FLOW: "SEQUENCE_FLOW",
	SERVICE_TASK: "SERVICE_TASK",
	START_EVENT: "START_EVENT",
	SUB_PROCESS: "SUB_PROCESS",
	TASK: "TASK",
	UNKNOWN: "UNKNOWN",
	UNSPECIFIED: "UNSPECIFIED",
	USER_TASK: "USER_TASK",
} as const;
const WAIT_STATE_SEARCH_FLAGS = {
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		short: "k",
		validate: ProcessInstanceKey.assumeExists,
	},
	rootProcessInstanceKey: {
		type: "string",
		description: "Filter by root process instance key",
		short: "r",
		validate: ProcessInstanceKey.assumeExists,
	},
	elementInstanceKey: {
		type: "string",
		description: "Filter by element instance key",
		short: "e",
		validate: ElementInstanceKey.assumeExists,
	},
	elementId: {
		type: "string",
		description: "Filter by element ID (supports wildcards, e.g. `*Task*`)",
	},
	elementType: {
		type: "string",
		description:
			"Filter by BPMN element type (e.g. SERVICE_TASK, USER_TASK, CALL_ACTIVITY)",
		enum: WAIT_STATE_ELEMENT_TYPE_ENUM,
	},
	waitStateType: {
		type: "string",
		description:
			"Filter by wait state type (JOB, MESSAGE, TIMER, CONDITION, USER_TASK, SIGNAL)",
		enum: WaitStateTypeEnum,
	},
} as const satisfies Record<string, FlagDef>;

const ELEMENT_INSTANCE_SEARCH_FLAGS = {
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		short: "k",
		validate: ProcessInstanceKey.assumeExists,
	},
	processDefinitionKey: {
		type: "string",
		description: "Filter by process definition key",
		validate: ProcessDefinitionKey.assumeExists,
	},
	elementId: {
		type: "string",
		description:
			"Filter by element ID (supports wildcards on Camunda 8.10+, e.g. `*Task*`)",
	},
	elementType: {
		type: "string",
		description:
			"Filter by BPMN element type (e.g. SERVICE_TASK, USER_TASK, CALL_ACTIVITY)",
		enum: WAIT_STATE_ELEMENT_TYPE_ENUM,
	},
	state: {
		type: "string",
		description: "Filter by state (ACTIVE, COMPLETED, TERMINATED)",
		enum: ElementInstanceStateEnum,
	},
} as const satisfies Record<string, FlagDef>;

const MESSAGE_SUBSCRIPTION_SEARCH_FLAGS = {
	processInstanceKey: {
		type: "string",
		description: "Filter by process instance key",
		short: "k",
		validate: ProcessInstanceKey.assumeExists,
	},
	messageName: {
		type: "string",
		description: "Filter by message name (supports wildcards)",
	},
	correlationKey: {
		type: "string",
		description: "Filter by correlation key (supports wildcards)",
	},
	state: {
		type: "string",
		description: "Filter by state (CREATED, CORRELATED, DELETED, MIGRATED)",
		enum: MessageSubscriptionStateEnum,
	},
} as const satisfies Record<string, FlagDef>;

const ASSIGN_FLAGS = {
	"to-user": { type: "string", description: "Target user ID" },
	"to-group": { type: "string", description: "Target group ID" },
	"to-tenant": { type: "string", description: "Target tenant ID" },
	"to-mapping-rule": {
		type: "string",
		description: "Target mapping rule ID",
	},
} as const satisfies Record<string, FlagDef>;

const UNASSIGN_FLAGS = {
	"from-user": { type: "string", description: "Source user ID" },
	"from-group": { type: "string", description: "Source group ID" },
	"from-tenant": { type: "string", description: "Source tenant ID" },
	"from-mapping-rule": {
		type: "string",
		description: "Source mapping rule ID",
	},
} as const satisfies Record<string, FlagDef>;

const PROFILE_CONNECTION_FLAGS = {
	baseUrl: { type: "string", description: "Cluster base URL" },
	clientId: { type: "string", description: "OAuth client ID" },
	clientSecret: { type: "string", description: "OAuth client secret" },
	audience: { type: "string", description: "OAuth audience" },
	oAuthUrl: { type: "string", description: "OAuth token URL" },
	scope: { type: "string", description: "OAuth scope (space-separated)" },
	defaultTenantId: { type: "string", description: "Default tenant ID" },
	username: { type: "string", description: "Basic authentication username" },
	password: { type: "string", description: "Basic authentication password" },
	"from-file": { type: "string", description: "Import from .env file" },
	"from-env": {
		type: "boolean",
		description: "Import from environment variables",
	},
	header: {
		type: "string",
		multiple: true,
		description:
			'Custom HTTP header attached to every request made under this profile (format: "Name: value", repeatable)',
		agentDescription:
			'Repeatable. Format: "Name: value". Attached to every REST request made ' +
			"under this profile (e.g. a gateway API key or correlation ID header).",
		agentAppliesTo: "add profile",
	},
	exactBaseUrl: {
		type: "boolean",
		description:
			"Use --baseUrl exactly as given for every request, without appending /v2",
		agentDescription:
			"When set, requests under this profile target --baseUrl exactly as " +
			"given — c8ctl does not append /v2. For gateway/proxy-fronted " +
			"clusters whose base path does not match c8ctl's assumed suffixing.",
		agentAppliesTo: "add profile",
	},
} as const satisfies Record<string, FlagDef>;

// ─── Per-resource get flags ──────────────────────────────────────────────────

export const GET_PD_FLAGS = {
	xml: {
		type: "boolean",
		description: "Get BPMN XML (process definitions)",
	},
} as const satisfies Record<string, FlagDef>;

const GET_FORM_FLAGS = {
	userTask: {
		type: "boolean",
		description: "Get form for user task",
	},
	ut: {
		type: "boolean",
		description: "Alias for --userTask",
	},
	processDefinition: {
		type: "boolean",
		description: "Get form for process definition",
	},
	pd: {
		type: "boolean",
		description: "Alias for --processDefinition",
	},
} as const satisfies Record<string, FlagDef>;

const GET_PI_FLAGS = {
	variables: {
		type: "boolean",
		description: "Include variables in output",
	},
} as const satisfies Record<string, FlagDef>;

// ─── Per-resource get positionals ────────────────────────────────────────────

export const GET_PD_POSITIONALS = [
	{
		name: "key",
		required: true,
		validate: ProcessDefinitionKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const GET_PI_POSITIONALS = [
	{
		name: "key",
		required: true,
		validate: ProcessInstanceKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

/**
 * Optional: omitting the key selects the batch form (by source definition)
 * of `migrate` and `modify`.
 */
const MIGRATE_PI_POSITIONALS = [
	{
		name: "key",
		validate: ProcessInstanceKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

/**
 * Optional: a key selects one definition version, `--processDefinitionId`
 * selects by BPMN process ID instead. The handler enforces exactly one.
 */
const SUSPEND_RESUME_PD_POSITIONALS = [
	{
		name: "key",
		validate: ProcessDefinitionKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const SUSPEND_RESUME_PD_FLAGS = {
	processDefinitionId: {
		type: "string",
		description:
			"Select by BPMN process ID instead of key (all versions unless --version is given)",
		validate: ProcessDefinitionId.assumeExists,
	},
	tenantId: {
		type: "string",
		description: "Tenant ID (only with --processDefinitionId)",
		validate: TenantId.assumeExists,
	},
	includeProcessInstances: {
		type: "boolean",
		description:
			"Also suspend or resume the running instances through a batch operation",
	},
} as const satisfies Record<string, FlagDef>;

/**
 * `delete pd`: a key deletes one process definition version;
 * `--processDefinitionId` deletes every version of a process (or one with
 * `--version`).
 */
const DELETE_PD_FLAGS = {
	processDefinitionId: {
		type: "string",
		description:
			"Delete every version of this BPMN process ID (or one with --version)",
		validate: ProcessDefinitionId.assumeExists,
	},
	tenantId: {
		type: "string",
		description: "Tenant ID (only with --processDefinitionId)",
		validate: TenantId.assumeExists,
	},
	deleteHistory: {
		type: "boolean",
		description:
			"Also delete the historic data of the definition, once its running instances finished (Camunda 8.9+)",
	},
} as const satisfies Record<string, FlagDef>;

const DELETE_RESOURCE_FLAGS = {
	deleteHistory: {
		type: "boolean",
		description:
			"Also delete the historic data (process and decision requirements definitions; ignored for forms and other resources; Camunda 8.9+)",
	},
} as const satisfies Record<string, FlagDef>;

const DELETE_RESOURCE_POSITIONALS = [
	{ name: "key", required: true },
] as const satisfies readonly PositionalDef[];

const GET_INCIDENT_POSITIONALS = [
	{
		name: "key",
		required: true,
		validate: IncidentKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const GET_USER_POSITIONALS = [
	{
		name: "username",
		required: true,
		validate: Username.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const GET_ROLE_POSITIONALS = [
	{ name: "roleId", required: true, validate: RoleId.assumeExists },
] as const satisfies readonly PositionalDef[];

const GET_GROUP_POSITIONALS = [
	{ name: "groupId", required: true, validate: GroupId.assumeExists },
] as const satisfies readonly PositionalDef[];

const GET_TENANT_POSITIONALS = [
	{
		name: "tenantId",
		required: true,
		validate: TenantId.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const GET_AUTHORIZATION_POSITIONALS = [
	{
		name: "authorizationKey",
		required: true,
		validate: AuthorizationKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const GET_MAPPING_RULE_POSITIONALS = [
	{
		name: "mappingRuleId",
		required: true,
		validate: MappingRuleId.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

const GET_FORM_POSITIONALS = [
	{ name: "key", required: true },
] as const satisfies readonly PositionalDef[];

// ─── Command Registry ────────────────────────────────────────────────────────

/** Flags of `c8ctl cluster-api refresh` and `c8ctl hub refresh`. */
const CATALOG_REFRESH_FLAGS: Record<string, FlagDef> = {
	spec: {
		type: "string",
		description:
			"refresh: build the catalog from this OpenAPI spec (file path or http(s) URL)",
		rejectEmpty: true,
	},
	reset: {
		type: "boolean",
		description: "refresh: drop the refreshed catalog and use the SDK's again",
	},
};

/** Spec sources only the Orchestration Cluster API has. */
const CLUSTER_CATALOG_REFRESH_FLAGS: Record<string, FlagDef> = {
	...CATALOG_REFRESH_FLAGS,
	ref: {
		type: "string",
		description:
			"refresh: git ref of the spec repository (branch, tag or SHA; default main)",
		rejectEmpty: true,
	},
	repo: {
		type: "string",
		description:
			"refresh: spec repository (default https://github.com/camunda/camunda.git)",
		rejectEmpty: true,
	},
	"from-cluster": {
		type: "boolean",
		description:
			"refresh: use the Orchestration Cluster API spec the connected cluster serves (/v3/api-docs/Orchestration Cluster API)",
	},
};

/**
 * Branded SDK types of cluster-api body field flags, so a malformed value is
 * rejected up front like the same flag on a curated command.
 */
const CLUSTER_BODY_FLAG_VALIDATORS: Readonly<
	Record<string, FlagDef["validate"]>
> = {
	processDefinitionKey: ProcessDefinitionKey.assumeExists,
	processDefinitionId: ProcessDefinitionId.assumeExists,
	processInstanceKey: ProcessInstanceKey.assumeExists,
	parentProcessInstanceKey: ProcessInstanceKey.assumeExists,
	username: Username.assumeExists,
	tenantId: TenantId.assumeExists,
};

/**
 * Flags of `c8ctl cluster-api`: `--body` plus every query parameter and
 * top-level body field of any generated operation. The handler rejects a flag the chosen operation does
 * not take.
 */
function clusterApiFlags(): Record<string, FlagDef> {
	return {
		body: {
			type: "string",
			description:
				"Request body as JSON, or @<file> to read it from a file (operations with a body)",
			rejectEmpty: true,
		},
		file: {
			type: "string",
			multiple: true,
			description:
				"File to upload, repeatable (multipart operations: deployment create, document create, documents create)",
			rejectEmpty: true,
		},
		...Object.fromEntries(
			[...clusterApiCatalog.bodyFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Request body field of ${operations.join(", ")} (--body wins on conflict)`,
					// Not `rejectEmpty`: "" is a value of a string field; the
					// handler refuses it for a field of another type.
					keepEmpty: true,
					...(CLUSTER_BODY_FLAG_VALIDATORS[flag] && {
						validate: CLUSTER_BODY_FLAG_VALIDATORS[flag],
					}),
				},
			]),
		),
		...Object.fromEntries(
			[...clusterApiQueryFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Query parameter of ${operations.join(", ")}`,
					// A flag shared with a body field keeps "": the handler
					// refuses it for the query parameter of the chosen command.
					...(clusterApiCatalog.bodyFlags().has(flag)
						? { keepEmpty: true }
						: { rejectEmpty: true }),
					...(flag === "tenantId" && { validate: TenantId.assumeExists }),
				},
			]),
		),
		...CLUSTER_CATALOG_REFRESH_FLAGS,
	};
}
const CLUSTER_API_FLAGS: Record<string, FlagDef> = clusterApiFlags();

/**
 * Flags of `c8ctl hub`: `--body` plus every query parameter and top-level
 * body field of any generated Hub operation. The handler rejects a flag the chosen operation does not take.
 */
function hubApiFlags(): Record<string, FlagDef> {
	return {
		body: {
			type: "string",
			description:
				"Request body as JSON, or @<file> to read it from a file (operations with a body)",
			rejectEmpty: true,
		},
		...Object.fromEntries(
			[...hubApiCatalog.fileFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					multiple: true,
					description: `File to upload, repeatable (multipart operations: ${operations.join(", ")})`,
					rejectEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...hubApiCatalog.bodyFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Request body field of ${operations.join(", ")} (--body wins on conflict)`,
					// Not `rejectEmpty`: "" is a value of a string field; the
					// handler refuses it for a field of another type.
					keepEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...hubApiCatalog.queryFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Query parameter of ${operations.join(", ")}`,
					// A flag shared with a body field keeps "": the handler
					// refuses it for the query parameter of the chosen command.
					...(hubApiCatalog.bodyFlags().has(flag)
						? { keepEmpty: true }
						: { rejectEmpty: true }),
				},
			]),
		),
		...CATALOG_REFRESH_FLAGS,
	};
}
const HUB_FLAGS: Record<string, FlagDef> = hubApiFlags();

function replaceFlags(
	target: Record<string, FlagDef>,
	next: Record<string, FlagDef>,
): void {
	for (const key of Object.keys(target)) delete target[key];
	Object.assign(target, next);
}

/**
 * Pick up a refreshed (or reset) catalog in this process: read the
 * catalog cache of `namespace` again and rebuild its query and file flags,
 * so help and completions generated afterwards show its operations.
 */
export function reloadApiCatalog(namespace: "cluster-api" | "hub"): void {
	if (namespace === "hub") {
		hubApiCatalog.reload();
		replaceFlags(HUB_FLAGS, hubApiFlags());
		replaceResources(
			"hub",
			hubApiCatalog.resources(),
			hubApiCatalog.operationWords(),
		);
	} else {
		clusterApiCatalog.reload();
		replaceFlags(CLUSTER_API_FLAGS, clusterApiFlags());
		replaceResources(
			"cluster-api",
			clusterApiResources(),
			clusterApiOperationWords(),
		);
	}
}

/** Point the registry entry of `namespace` at the reloaded command words. */
function replaceResources(
	namespace: "cluster-api" | "hub",
	resources: string[],
	words: Record<string, string[]>,
): void {
	const entry = COMMAND_REGISTRY[namespace];
	if (!entry) return;
	entry.resources = resources;
	entry.resourceWords = words;
}

/**
 * Flags of a generated API namespace: `--body` plus every query parameter
 * and file flag of its catalog (runtime extensions build theirs from this).
 */
export function apiCatalogFlags(catalog: ApiCatalog): Record<string, FlagDef> {
	return {
		body: {
			type: "string",
			description:
				"Request body as JSON, or @<file> to read it from a file (operations with a body)",
			rejectEmpty: true,
		},
		...Object.fromEntries(
			[...catalog.fileFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					multiple: true,
					description: `File to upload, repeatable (multipart operations: ${operations.join(", ")})`,
					rejectEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...catalog.bodyFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Request body field of ${operations.join(", ")} (--body wins on conflict)`,
					// Not `rejectEmpty`: "" is a value of a string field; the
					// handler refuses it for a field of another type.
					keepEmpty: true,
				},
			]),
		),
		...Object.fromEntries(
			[...catalog.queryFlags()].map(([flag, operations]) => [
				flag,
				{
					type: "string" as const,
					description: `Query parameter of ${operations.join(", ")}`,
					// A flag shared with a body field keeps "": the handler
					// refuses it for the query parameter of the chosen command.
					...(catalog.bodyFlags().has(flag)
						? { keepEmpty: true }
						: { rejectEmpty: true }),
				},
			]),
		),
	};
}

/** The generated commands of a catalog as Markdown table rows for the docs page. */
function apiDocsTable(catalog: ApiCatalog): string[] {
	return [
		"| Command | Operation | Summary |",
		"|---------|-----------|---------|",
		...catalog
			.commands()
			.map(
				(c) =>
					`| \`c8ctl ${catalog.namespace} ${[...c.command, ...c.positionals.map((p) => `<${p}>`)].join(" ")}\` | \`${c.operationId}\` | ${c.summary.replace(/[\\|]/g, "\\$&")} |`,
			),
		"",
	];
}

/** The generated hub commands as a Markdown table for the docs page. */
function hubDocsNotes(): string[] {
	return [
		"Each command is generated from the `@camunda8/hub-api` SDK's spec metadata: path parameters are positionals, query parameters are flags, and `--body` takes the request body as JSON (or `@file`). A multipart operation takes its files from flags named after its parts: `catalog-assets ingest` takes repeatable `--readme` and `--template` (one file each, paired by the README frontmatter). Responses print as JSON. `--dry-run` previews the request.",
		"",
		"Hub is configured by the Hub SDK's environment variables: `CAMUNDA_HUB_ADDRESS` (the Hub address; `/api/v2` is appended unless `CAMUNDA_HUB_ADDRESS_EXACT=true`), and an organization API client. Export the block Console emits (Organization management > API), or prefix the command with it: `CAMUNDA_CONSOLE_CLIENT_ID`, `CAMUNDA_CONSOLE_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL` and `CAMUNDA_CONSOLE_OAUTH_AUDIENCE`. The Hub SDK uses that Console set in preference to `CAMUNDA_CLIENT_ID` / `CAMUNDA_CLIENT_SECRET` (with `CAMUNDA_HUB_TOKEN_AUDIENCE`), which it falls back to when no Console set is configured (Self-Managed, existing setups). Cluster commands read only `CAMUNDA_CLIENT_*`, so one shell holds both clients. Setting only one of the Console pair is a configuration error. `CAMUNDA_CONSOLE_BASE_URL` is the Console API, not Hub: SaaS Hub is `https://hub.camunda.io`. `--verbose` names the credential set used. A 401 means Hub did not accept the credentials (on SaaS, a cluster API client does not work for Hub); a 403 means the API client lacks access.",
		"",
		"**Generated commands:**",
		"",
		...apiDocsTable(hubApiCatalog.sdk()),
	];
}

/** The generated cluster-api commands as a Markdown table for the docs page. */
function clusterApiDocsNotes(): string[] {
	return [
		"Each command is generated from the SDK's spec metadata: path parameters are positionals, query parameters are flags, `--body` takes the request body as JSON (or `@file`), `--file` uploads a file to a multipart operation (repeatable). JSON responses print as JSON; XML or text responses (such as `process-definition-xml get`) print raw, and binary responses (such as `document get`) are written as bytes to stdout, so redirect them to a file. The client's default tenant is filled in where the API takes one. `--dry-run` previews the request.",
		"",
		"**Generated commands:**",
		"",
		...apiDocsTable(clusterApiCatalog.sdk()),
	];
}

export const COMMAND_REGISTRY = {
	// ── Read commands ──────────────────────────────────────────────────────

	list: {
		description: "List resources (process, identity)",
		helpDescription: "List resources",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all list resources and their flags",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl list pi", description: "List process instances" },
			{ command: "c8ctl list pd", description: "List process definitions" },
			{ command: "c8ctl list users", description: "List users" },
			{
				command: "c8ctl list cluster-variables",
				description: "List cluster variables",
			},
			{
				command: "c8ctl list secrets",
				description: "List secret references (names only; Camunda 8.10+)",
			},
		],
		resources: [
			"pi",
			"pd",
			"ut",
			"inc",
			"jobs",
			"profiles",
			"plugins",
			"users",
			"roles",
			"groups",
			"tenants",
			"auth",
			"mapping-rules",
			"cluster-variables",
			"secrets",
		],
		// Verb-level `flags` holds only genuinely shared flags. Per-resource
		// flags live exclusively in `resourceFlags` so unknown-flag detection
		// warns when (e.g.) `--processDefinitionId` is passed against a
		// non-PD resource. Stage 2 of the argv parser only parses the
		// requested resource's bucket, so the flag is reported as unknown and
		// ignored — the warning is the user-facing signal.
		flags: {
			all: {
				type: "boolean",
				description: "List all (disable pagination limit)",
			},
			...SEARCH_FLAGS,
		},
		resourceFlags: {
			"process-definition": PD_SEARCH_FLAGS,
			"process-instance": PI_SEARCH_FLAGS,
			"user-task": UT_SEARCH_FLAGS,
			incident: INC_SEARCH_FLAGS,
			jobs: JOB_SEARCH_FLAGS,
			user: USER_SEARCH_FLAGS,
			role: ROLE_SEARCH_FLAGS,
			group: GROUP_SEARCH_FLAGS,
			tenant: TENANT_SEARCH_FLAGS,
			authorization: AUTH_SEARCH_FLAGS,
			"mapping-rule": MR_SEARCH_FLAGS,
		},
	},

	search: {
		description: "Search resources with filters",
		helpDescription:
			"Search resources with filters (wildcards, date ranges, case-insensitive)",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all search resources and their flags",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl search pi --state=ACTIVE",
				description: "Search for active process instances",
			},
			{
				command: "c8ctl search pd --bpmnProcessId=myProcess",
				description: "Search process definitions by ID",
			},
			{
				command: "c8ctl search pd --name='*main*'",
				description: "Search process definitions with wildcard",
			},
			{
				command: "c8ctl search ut --assignee=john",
				description: "Search user tasks assigned to john",
			},
			{
				command: "c8ctl search inc --state=ACTIVE",
				description: "Search for active incidents",
			},
			{
				command: "c8ctl search jobs --type=myJobType",
				description: "Search jobs by type",
			},
			{
				command: "c8ctl search jobs --type='*service*'",
				description: 'Search jobs with type containing "service"',
			},
			{
				command: "c8ctl search variables --name=myVar",
				description: "Search for variables by name",
			},
			{
				command: "c8ctl search variables --value=foo",
				description: "Search for variables by value",
			},
			{
				command: "c8ctl search variables --processInstanceKey=123 --fullValue",
				description: "Search variables with full values",
			},
			{
				command: "c8ctl search pd --iname='*order*'",
				description: "Case-insensitive search by name",
			},
			{
				command: "c8ctl search ut --iassignee=John",
				description: "Case-insensitive search by assignee",
			},
			{
				command: "c8ctl search ws --waitStateType=JOB",
				description: "Search wait states of type JOB",
			},
			{
				command: "c8ctl search ws --elementType=SERVICE_TASK",
				description: "Search wait states on service tasks",
			},
			{
				command: "c8ctl search ei --processInstanceKey=2251799813685249",
				description: "Search the element instances of a process instance",
			},
			{
				command:
					"c8ctl search message-subscriptions --processInstanceKey=2251799813685249",
				description: "Search the message subscriptions of a process instance",
			},
			{
				command:
					"c8ctl search inc --processInstanceKey=2251799813685249 --includeCalled",
				description:
					"Search incidents of a process instance and the instances it called",
			},
			{
				command: "c8ctl search cluster-variables --name='DB_*'",
				description: "Search cluster variables by name",
			},
			{
				command: "c8ctl search auth --own --resourceType=CLUSTER_VARIABLE",
				description: "Search your own authorizations on cluster variables",
			},
		],
		resources: [
			"pi",
			"pd",
			"ut",
			"inc",
			"jobs",
			"vars",
			"users",
			"roles",
			"groups",
			"tenants",
			"auth",
			"mapping-rules",
			"ws",
			"ei",
			"message-subscriptions",
			"cluster-variables",
		],
		// Verb-level `flags` holds only genuinely shared flags. Per-resource
		// flags live exclusively in `resourceFlags` so unknown-flag detection
		// warns when (e.g.) `--processDefinitionId` is passed against a
		// non-PD resource. Stage 2 of the argv parser only parses the
		// requested resource's bucket, so the flag is reported as unknown and
		// ignored — the warning is the user-facing signal.
		flags: {
			...SEARCH_FLAGS,
		},
		resourceFlags: {
			"process-definition": PD_SEARCH_FLAGS,
			"process-instance": PI_SEARCH_FLAGS,
			"user-task": UT_SEARCH_FLAGS,
			incident: INC_SEARCH_ONLY_FLAGS,
			jobs: JOB_SEARCH_FLAGS,
			variable: VAR_SEARCH_FLAGS,
			user: USER_SEARCH_FLAGS,
			role: ROLE_SEARCH_FLAGS,
			group: GROUP_SEARCH_FLAGS,
			tenant: TENANT_SEARCH_FLAGS,
			authorization: AUTH_SEARCH_OWN_FLAGS,
			"mapping-rule": MR_SEARCH_FLAGS,
			"wait-state": WAIT_STATE_SEARCH_FLAGS,
			"element-instance": ELEMENT_INSTANCE_SEARCH_FLAGS,
			"message-subscription": MESSAGE_SUBSCRIPTION_SEARCH_FLAGS,
			"cluster-variable": CLUSTER_VARIABLE_SEARCH_FLAGS,
		},
	},

	get: {
		description: "Get resource by key",
		helpDescription: "Get a resource by key",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all get resources and their flags",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl get pi 123456",
				description: "Get process instance by key",
			},
			{
				command: "c8ctl get pi 123456 --variables",
				description: "Get process instance with variables",
			},
			{
				command: "c8ctl get pd 123456",
				description: "Get process definition by key",
			},
			{
				command: "c8ctl get pd 123456 --xml",
				description: "Get process definition XML",
			},
			{
				command: "c8ctl get form 123456",
				description:
					"Get form (searches both user task and process definition)",
			},
			{
				command: "c8ctl get form 123456 --ut",
				description: "Get form for user task only",
			},
			{
				command: "c8ctl get form 123456 --pd",
				description: "Get start form for process definition only",
			},
			{ command: "c8ctl get user john", description: "Get user by username" },
			{
				command: "c8ctl get cluster-variable MY_VAR --tenantId=acme",
				description: "Get a tenant-scoped cluster variable",
			},
		],
		resources: [
			"pi",
			"pd",
			"inc",
			"topology",
			"form",
			"user",
			"role",
			"group",
			"tenant",
			"auth",
			"mapping-rule",
			"cluster-variable",
		],
		// Verb-level `flags` holds only genuinely shared flags. Per-resource
		// flags live exclusively in `resourceFlags` so unknown-flag detection
		// warns when (e.g.) `--xml` is passed against a non-PD resource
		// (#256). The flag is still parsed by `parseArgs` (see
		// `deriveParseArgsOptions`, which iterates `resourceFlags` too) and
		// the value is ignored — the warning is the user-facing signal.
		flags: {},
		resourceFlags: {
			"process-definition": GET_PD_FLAGS,
			form: GET_FORM_FLAGS,
			"process-instance": GET_PI_FLAGS,
			"cluster-variable": CLUSTER_VARIABLE_TENANT_FLAG,
		},
		resourcePositionals: {
			"process-definition": GET_PD_POSITIONALS,
			"process-instance": GET_PI_POSITIONALS,
			incident: GET_INCIDENT_POSITIONALS,
			user: GET_USER_POSITIONALS,
			role: GET_ROLE_POSITIONALS,
			group: GET_GROUP_POSITIONALS,
			tenant: GET_TENANT_POSITIONALS,
			authorization: GET_AUTHORIZATION_POSITIONALS,
			"mapping-rule": GET_MAPPING_RULE_POSITIONALS,
			form: GET_FORM_POSITIONALS,
			"cluster-variable": CLUSTER_VARIABLE_POSITIONALS,
		},
	},

	// ── Mutating commands ──────────────────────────────────────────────────

	create: {
		description: "Create resource",
		helpDescription: "Create a resource (process instance, identity)",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all create resources and their flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl create pi --id=myProcess --businessId=order-123",
				description: "Create a process instance with a Business ID",
			},
			{
				command: "c8ctl create pi --id=myProcess --awaitCompletion",
				description: "Create and await completion",
			},
			{
				command:
					"c8ctl create pi --id=myProcess --startElementId=Activity_1 --startElementId=Activity_2",
				description: "Create a process instance starting at specific elements",
			},
			{
				command:
					"c8ctl create user --username=john --name='John Doe' --email=john@example.com --password=secret",
				description: "Create a user",
			},
			{
				command: `c8ctl create cluster-variable MY_VAR --value='{"url":"https://example.org"}'`,
				description: "Create a global cluster variable",
			},
		],
		resources: [
			"pi",
			"user",
			"role",
			"group",
			"tenant",
			"auth",
			"mapping-rule",
			"cluster-variable",
		],
		flags: {},
		// Resource-scoped flags prevent options for one resource from being
		// accepted or required by unrelated create handlers (#308).
		resourceFlags: {
			"process-instance": CREATE_PI_FLAGS,
			user: CREATE_USER_FLAGS,
			role: CREATE_ROLE_FLAGS,
			group: CREATE_GROUP_FLAGS,
			tenant: CREATE_TENANT_FLAGS,
			"mapping-rule": CREATE_MAPPING_RULE_FLAGS,
			"cluster-variable": CREATE_CLUSTER_VARIABLE_FLAGS,
			authorization: {
				ownerId: {
					type: "string",
					description: "Authorization owner ID",
					required: true,
				},
				ownerType: {
					type: "string",
					description: "Authorization owner type",
					required: true,
				},
				resourceType: {
					type: "string",
					description: "Authorization resource type",
					required: true,
				},
				resourceId: {
					type: "string",
					description: "Authorization resource ID",
					required: true,
				},
				permissions: {
					type: "string",
					description: "Comma-separated permissions",
					required: true,
					csv: true,
				},
			},
		},
		resourcePositionals: {
			"cluster-variable": CLUSTER_VARIABLE_POSITIONALS,
		},
	},

	delete: {
		description: "Delete resource",
		helpDescription:
			"Delete a resource by key. Deleting a process definition stops new instances from starting and drains it: running instances finish first, then the definition is removed. History is kept unless you pass --deleteHistory (Camunda 8.9+), which deletes the history of process and decision requirements definitions and is ignored for other resources (forms, ...).",
		helpResource: "<resource> <key>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show delete command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl delete user john", description: "Delete user" },
			{
				command: "c8ctl delete pd 2251799813685249",
				description:
					"Delete one process definition version (running instances finish first)",
			},
			{
				command: "c8ctl delete pd --processDefinitionId order-process --yes",
				description: "Delete every version of a process ID",
			},
			{
				command: "c8ctl delete resource 2251799813686001",
				description:
					"Delete a deployed resource (decision requirements, form, ...) by key",
			},
		],
		resources: [
			"pd",
			"resource",
			"user",
			"role",
			"group",
			"tenant",
			"auth",
			"mapping-rule",
			"cluster-variable",
		],
		flags: {},
		resourceFlags: {
			"cluster-variable": CLUSTER_VARIABLE_TENANT_FLAG,
			"process-definition": DELETE_PD_FLAGS,
			resource: DELETE_RESOURCE_FLAGS,
		},
		resourcePositionals: {
			"process-definition": SUSPEND_RESUME_PD_POSITIONALS,
			resource: DELETE_RESOURCE_POSITIONALS,
			user: GET_USER_POSITIONALS,
			role: GET_ROLE_POSITIONALS,
			group: GET_GROUP_POSITIONALS,
			tenant: GET_TENANT_POSITIONALS,
			authorization: GET_AUTHORIZATION_POSITIONALS,
			"mapping-rule": GET_MAPPING_RULE_POSITIONALS,
			"cluster-variable": CLUSTER_VARIABLE_POSITIONALS,
		},
	},

	cancel: {
		description: "Cancel resource",
		helpDescription: "Cancel a process instance",
		helpResource: "<resource> <key>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show cancel command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["pi"],
		flags: {},
		resourcePositionals: {
			"process-instance": GET_PI_POSITIONALS,
		},
	},

	suspend: {
		description: "Suspend resource",
		helpDescription:
			"Suspend a process instance (Camunda 8.10+) or process definition versions (Camunda 8.11+)",
		helpResource: "<resource> [key]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show suspend command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["pi", "pd"],
		flags: {},
		resourceFlags: {
			"process-definition": SUSPEND_RESUME_PD_FLAGS,
		},
		resourcePositionals: {
			"process-instance": GET_PI_POSITIONALS,
			"process-definition": SUSPEND_RESUME_PD_POSITIONALS,
		},
		helpExamples: [
			{
				command: "c8ctl suspend pd 2251799813685249",
				description: "Suspend one process definition version by key",
			},
			{
				command:
					"c8ctl suspend pd --processDefinitionId order-process --version 2 --includeProcessInstances",
				description:
					"Suspend a version by process ID and its running instances",
			},
		],
	},

	resume: {
		description: "Resume resource",
		helpDescription:
			"Resume a suspended process instance (Camunda 8.10+) or process definition versions (Camunda 8.11+)",
		helpResource: "<resource> [key]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show resume command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["pi", "pd"],
		flags: {},
		resourceFlags: {
			"process-definition": SUSPEND_RESUME_PD_FLAGS,
		},
		resourcePositionals: {
			"process-instance": GET_PI_POSITIONALS,
			"process-definition": SUSPEND_RESUME_PD_POSITIONALS,
		},
		helpExamples: [
			{
				command: "c8ctl resume pd 2251799813685249",
				description: "Resume one process definition version by key",
			},
			{
				command:
					"c8ctl resume pd --processDefinitionId order-process --version 2 --includeProcessInstances",
				description: "Resume a version by process ID and its instances",
			},
		],
	},

	migrate: {
		description: "Migrate process instances to another process definition",
		helpDescription:
			"Migrate a process instance, or all active instances of a definition (batch), to another process definition",
		helpResource: "<resource> [key]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show migrate command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command:
					"c8ctl migrate pi 2251799813685249 --targetProcessDefinitionKey 2251799813686001 --map Task_A=Task_A2",
				description: "Migrate a process instance to a new definition",
			},
		],
		resources: ["pi"],
		flags: {
			targetProcessDefinitionKey: {
				type: "string",
				description: "Key of the process definition to migrate to",
				required: true,
			},
			map: {
				type: "string",
				multiple: true,
				description:
					"Element mapping as sourceElementId=targetElementId (repeatable)",
			},
			processDefinitionKey: {
				type: "string",
				description:
					"Batch mode: migrate all active instances of this source process definition key (omit the instance key)",
				validate: ProcessDefinitionKey.assumeExists,
			},
		},
		resourcePositionals: {
			"process-instance": MIGRATE_PI_POSITIONALS,
		},
	},

	modify: {
		description:
			"Modify process instances: activate, terminate or move elements",
		helpDescription:
			"Modify a running process instance by activating elements, terminating element instances or moving tokens, or move tokens in all active instances of a definition (batch)",
		helpResource: "<resource> [key]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show modify command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command:
					"c8ctl modify pi 2251799813685249 --move Task_Charge=Task_Review",
				description: "Move a process instance's token to another element",
			},
		],
		resources: ["pi"],
		flags: {
			activate: {
				type: "string",
				multiple: true,
				rejectEmpty: true,
				description: "Element ID to activate (repeatable)",
			},
			terminate: {
				type: "string",
				multiple: true,
				rejectEmpty: true,
				description:
					"Element instance key, or element ID for all its active instances (Camunda 8.9+), to terminate (repeatable)",
			},
			move: {
				type: "string",
				multiple: true,
				rejectEmpty: true,
				description:
					"Move as sourceElementId=targetElementId, or sourceElementInstanceKey=targetElementId (repeatable; Camunda 8.9+ for a single instance)",
			},
			instructions: {
				type: "string",
				rejectEmpty: true,
				description:
					"Full modification instructions as JSON (or @file.json / @- to read from file/stdin), for ancestor scopes and variables",
			},
			processDefinitionKey: {
				type: "string",
				description:
					"Batch mode: move tokens in all active instances of this process definition key (omit the instance key; --move by element ID only)",
				validate: ProcessDefinitionKey.assumeExists,
			},
			operationReference: {
				type: "string",
				description: "Optional operation reference (positive integer)",
			},
		},
		resourcePositionals: {
			"process-instance": MIGRATE_PI_POSITIONALS,
		},
	},

	await: {
		description:
			"Create and await completion (alias for create --awaitCompletion)",
		helpDescription:
			"Create and await process instance completion (server-side waiting)",
		helpResource: "<resource>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show await command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl await pi --id=myProcess --businessId=claim-456",
				description: "Create with a Business ID and wait for completion",
			},
		],
		resources: ["pi"],
		flags: {
			processDefinitionId: {
				type: "string",
				description: "Process definition ID (BPMN process ID)",
				validate: ProcessDefinitionId.assumeExists,
			},
			id: {
				type: "string",
				description: "Process definition ID (alias for --processDefinitionId)",
			},
			bpmnProcessId: {
				type: "string",
				description: "BPMN process ID (alias for --processDefinitionId)",
			},
			businessId: {
				type: "string",
				description: "Business ID for the process instance (Camunda 8.9+)",
				validate: BusinessId.assumeExists,
			},
			variables: {
				type: "string",
				description:
					"JSON variables (or @file.json / @- to read from file/stdin)",
			},
			startElementId: {
				type: "string",
				multiple: true,
				rejectEmpty: true,
				description:
					"Start the instance at this element instead of the start event (repeatable)",
			},
			fetchVariables: {
				type: "boolean",
				description: "Fetch result variables on completion",
			},
			requestTimeout: {
				type: "string",
				description: "Await timeout in milliseconds",
			},
		},
	},

	complete: {
		description: "Complete resource",
		helpDescription: "Complete a user task or job",
		helpResource: "<resource> <key>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all complete resources and their flags",
		mutating: true,
		requiresResource: true,
		resources: ["ut", "job"],
		flags: {
			variables: {
				type: "string",
				description:
					"JSON variables (or @file.json / @- to read from file/stdin)",
			},
			line: {
				type: "string",
				description:
					"Without a resource: list what can come next at the end of this partial command line",
			},
			tokens: {
				type: "string",
				description:
					"Without a resource: like --line, as comma-separated completed words",
			},
		},
		helpNotes: [
			"Completion query (no resource): c8ctl complete --json --line 'c8ctl search pi --st'",
			"  lists the verbs, resources, flags or flag values that can come next.",
		],
		resourcePositionals: {
			"user-task": [
				{
					name: "key",
					required: true,
					validate: UserTaskKey.assumeExists,
				},
			] as const satisfies readonly PositionalDef[],
			job: [
				{
					name: "key",
					required: true,
					validate: JobKey.assumeExists,
				},
			] as const satisfies readonly PositionalDef[],
		},
	},

	fail: {
		description: "Fail a job",
		helpDescription:
			"Mark a job as failed with optional error message and retry count",
		hasDetailedHelp: true,
		helpFooterLabel: "Show fail command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["job"],
		flags: {
			retries: {
				type: "string",
				description: "Remaining retries",
			},
			errorMessage: {
				type: "string",
				description: "Error message",
			},
		},
		resourcePositionals: {
			job: [
				{
					name: "key",
					required: true,
					validate: JobKey.assumeExists,
				},
			] as const satisfies readonly PositionalDef[],
		},
	},

	update: {
		description: "Update a job or cluster variable",
		helpDescription:
			"Update a job (retries, timeout) or a cluster variable (value, metadata). For a job, at least one of --retries or --timeout must be provided.",
		hasDetailedHelp: true,
		helpFooterLabel: "Show update command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["job", "cluster-variable"],
		flags: {},
		resourceFlags: {
			job: {
				retries: {
					type: "string",
					description: "New number of retries for the job",
				},
				timeout: {
					type: "string",
					description: "New job timeout in milliseconds",
				},
				operationReference: {
					type: "string",
					description: "Optional operation reference (long integer)",
				},
			},
			"cluster-variable": CLUSTER_VARIABLE_VALUE_FLAGS,
		},
		resourcePositionals: {
			job: [
				{
					name: "key",
					required: true,
					validate: JobKey.assumeExists,
				},
			] as const satisfies readonly PositionalDef[],
			"cluster-variable": CLUSTER_VARIABLE_POSITIONALS,
		},
		helpExamples: [
			{
				command: "c8ctl update job 12345 --retries 3",
				description: "Set the retry count for a job",
			},
			{
				command: "c8ctl update job 12345 --timeout 60000",
				description: "Set the job timeout to 60 seconds",
			},
			{
				command: `c8ctl update cluster-variable MY_VAR --value='{"url":"https://example.com"}'`,
				description: "Replace the value of a global cluster variable",
			},
		],
	},

	activate: {
		description: "Activate jobs by type",
		helpDescription: "Activate jobs of a specific type for processing",
		hasDetailedHelp: true,
		helpFooterLabel: "Show activate command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["jobs"],
		flags: {
			maxJobsToActivate: {
				type: "string",
				description: "Maximum number of jobs to activate",
			},
			timeout: {
				type: "string",
				description: "Job timeout in milliseconds",
			},
			worker: { type: "string", description: "Worker name" },
			customHeaders: {
				type: "boolean",
				description: "Include custom headers in output",
			},
			fetchVariable: {
				type: "string",
				description:
					"Comma-separated variable names to fetch from the server and include in output",
			},
		},
		resourcePositionals: {
			jobs: [
				{ name: "type", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	resolve: {
		description: "Resolve incident",
		helpDescription:
			"Resolve an incident (marks resolved, allows process to continue)",
		hasDetailedHelp: true,
		helpFooterLabel: "Show resolve command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["inc"],
		flags: {},
		resourcePositionals: {
			incident: GET_INCIDENT_POSITIONALS,
		},
	},

	publish: {
		description: "Publish message",
		helpDescription: "Publish a message for message correlation",
		hasDetailedHelp: true,
		helpFooterLabel: "Show publish command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["msg"],
		flags: {
			correlationKey: {
				type: "string",
				description: "Correlation key",
			},
			variables: {
				type: "string",
				description:
					"JSON variables (or @file.json / @- to read from file/stdin)",
			},
			timeToLive: {
				type: "string",
				description: "Time to live in milliseconds",
			},
		},
		resourcePositionals: {
			message: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	correlate: {
		description: "Correlate message",
		helpDescription:
			"Correlate a message synchronously (fails if no subscription matches; use publish to buffer). A matching message start event takes priority and starts a new instance; the returned processInstanceKey identifies one affected instance — the message may have correlated to further instances whose keys are not returned.",
		hasDetailedHelp: true,
		helpFooterLabel: "Show correlate command with all flags",
		mutating: true,
		requiresResource: true,
		resources: ["msg"],
		flags: {
			correlationKey: {
				type: "string",
				description: "Correlation key",
				required: true,
			},
			variables: {
				type: "string",
				description:
					"JSON variables (or @file.json / @- to read from file/stdin)",
			},
		},
		resourcePositionals: {
			message: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	set: {
		description: "Set variables on an element instance",
		helpDescription:
			"Set variables on an element instance (process instance or flow element scope). Variables are propagated to the outermost scope by default; use --local to restrict to the specified scope.",
		helpResource: "variable <key>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show set command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command:
					'c8ctl set variable 2251799813685249 --variables=\'{"status":"approved"}\'',
				description: "Set variables on a process instance",
			},
			{
				command:
					"c8ctl set variable 2251799813685249 --variables='{\"x\":1}' --local",
				description: "Set variables in local scope only",
			},
		],
		resources: ["variable"],
		flags: {
			variables: {
				type: "string",
				description:
					"JSON object of variables to set, or @file.json / @- to read from file/stdin (required)",
				required: true,
			},
			local: {
				type: "boolean",
				description:
					"Set variables in local scope only (default: propagate to outermost scope)",
			},
		},
		resourcePositionals: {
			variable: [
				{
					name: "key",
					required: true,
					validate: ElementInstanceKey.assumeExists,
				},
			] as const satisfies readonly PositionalDef[],
		},
	},

	deploy: {
		description: "Deploy resources",
		helpDescription:
			"Deploy files to Camunda (auto-discovers deployable files in directories). " +
			"When deploying a directory that is inside a Camunda project " +
			"(a parent directory contains a camunda.json or .process-application " +
			"marker), the entire project root is deployed. Explicit file paths " +
			"are not expanded.",
		helpResource: "[path...]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show deploy command with all flags",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl deploy ./my-process.bpmn",
				description: "Deploy a BPMN file",
			},
			{
				command: "c8ctl deploy",
				description:
					"Deploy from current directory (detects Camunda project root)",
			},
		],
		resources: [],
		flags: {
			force: {
				type: "boolean",
				description:
					"Deploy any file type, ignoring the default extension allow-list",
			},
			extensions: {
				type: "string",
				description:
					"Comma-separated list of additional file extensions to include when scanning directories (e.g. .md,.txt). Explicit file paths bypass the extension allow-list.",
			},
			"all-extensions": {
				type: "boolean",
				description:
					"Include all server-supported file extensions during directory discovery",
			},
		},
	},

	run: {
		description: "Deploy and start process",
		helpDescription: "Deploy and start a process instance from a BPMN file",
		helpResource: "<path>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show run command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl run ./my-process.bpmn --businessId=order-123",
				description: "Deploy and start a process with a Business ID",
			},
		],
		resources: [],
		flags: {
			businessId: {
				type: "string",
				description: "Business ID for the process instance (Camunda 8.9+)",
				validate: BusinessId.assumeExists,
			},
			variables: {
				type: "string",
				description:
					"JSON variables (or @file.json / @- to read from file/stdin)",
			},
			force: {
				type: "boolean",
				description:
					"Deploy any file type, ignoring the default extension allow-list",
			},
		},
	},

	// ── Assignment commands ────────────────────────────────────────────────

	assign: {
		description: "Assign resource to target",
		helpDescription:
			"Assign a resource to a target (--to-user, --to-group, etc.)",
		helpResource: "<resource> <id>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show assign command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl assign role admin --to-user=john",
				description: "Assign role to user",
			},
		],
		resources: ["role", "user", "group", "mapping-rule"],
		flags: { ...ASSIGN_FLAGS },
		resourcePositionals: {
			role: GET_ROLE_POSITIONALS,
			user: GET_USER_POSITIONALS,
			group: GET_GROUP_POSITIONALS,
			"mapping-rule": GET_MAPPING_RULE_POSITIONALS,
		},
	},

	unassign: {
		description: "Unassign resource from target",
		helpDescription:
			"Unassign a resource from a target (--from-user, --from-group, etc.)",
		helpResource: "<resource> <id>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show unassign command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl unassign role admin --from-user=john",
				description: "Unassign role from user",
			},
		],
		resources: ["role", "user", "group", "mapping-rule"],
		flags: { ...UNASSIGN_FLAGS },
		resourcePositionals: {
			role: GET_ROLE_POSITIONALS,
			user: GET_USER_POSITIONALS,
			group: GET_GROUP_POSITIONALS,
			"mapping-rule": GET_MAPPING_RULE_POSITIONALS,
		},
	},

	// ── Operational commands ───────────────────────────────────────────────

	watch: {
		description: "Watch files for changes and auto-deploy",
		helpDescription: "Watch files for changes and auto-deploy",
		helpResource: "[path...]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show watch command with all flags",
		mutating: false,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl watch ./src",
				description: "Watch directory for changes",
			},
		],
		resources: [],
		flags: {
			force: {
				type: "boolean",
				description: "Continue watching after all deployment errors",
			},
			extensions: {
				type: "string",
				description:
					"Comma-separated list of additional file extensions to watch (merged with defaults, e.g. .md,.txt)",
			},
			"all-extensions": {
				type: "boolean",
				description: "Watch all server-supported file extensions",
			},
			project: {
				type: "boolean",
				description:
					"Watch and deploy the entire Camunda project (requires camunda.json or .process-application marker)",
			},
			"process-application": {
				type: "boolean",
				description: "Alias for --project (deprecated)",
			},
			pa: {
				type: "boolean",
				description: "Alias for --project (deprecated)",
			},
		},
		aliases: ["w"],
	},

	open: {
		description: "Open Camunda web application in browser",
		helpDescription: "Open Camunda web app in browser",
		helpResource: "<app>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show open command with all apps",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl open operate",
				description: "Open Camunda Operate in browser",
			},
			{
				command: "c8ctl open tasklist",
				description: "Open Camunda Tasklist in browser",
			},
			{
				command: "c8ctl open operate --profile=prod",
				description: "Open Operate using a specific profile",
			},
		],
		resources: ["operate", "tasklist", "modeler", "optimize"],
		flags: {},
	},

	// ── Profile & plugin management ────────────────────────────────────────

	add: {
		description: "Add a profile",
		mutating: false,
		requiresResource: true,
		resources: ["profile"],
		flags: { ...PROFILE_CONNECTION_FLAGS },
		resourcePositionals: {
			profile: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	remove: {
		description: "Remove a profile",
		helpResource: "profile <name>",
		helpDescription: "Remove a profile (alias: rm)",
		mutating: false,
		requiresResource: true,
		resources: ["profile"],
		flags: {
			none: {
				type: "boolean",
				description: "Clear active profile",
			},
		},
		aliases: ["rm"],
		resourcePositionals: {
			profile: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	load: {
		description: "Load a c8ctl plugin",
		helpResource: "plugin [name|--from url]",
		helpDescription: "Load a c8ctl plugin (npm registry or URL)",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl load plugin my-plugin",
				description: "Load plugin from npm registry",
			},
			{
				command: "c8ctl load plugin --from https://github.com/org/plugin",
				description: "Load plugin from URL",
			},
		],
		resources: ["plugin"],
		flags: {
			from: {
				type: "string",
				description: "Load plugin from URL",
			},
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "package", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	unload: {
		description: "Unload a c8ctl plugin",
		helpResource: "plugin <name>",
		helpDescription: "Unload a c8ctl plugin (npm uninstall wrapper)",
		mutating: false,
		requiresResource: true,
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Remove an unregistered plugin, or unload while the store holds unregistered plugins",
			},
		},
		aliases: ["rm"],
		resourcePositionals: {
			plugin: [
				{ name: "package", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	upgrade: {
		description: "Upgrade a plugin",
		helpResource: "plugin <name> [version]",
		helpDescription: "Upgrade a plugin (respects source type)",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl upgrade plugin my-plugin",
				description: "Upgrade plugin to latest version",
			},
			{
				command: "c8ctl upgrade plugin my-plugin 1.2.3",
				description: "Upgrade plugin to a specific version (source-aware)",
			},
		],
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "package", required: true },
				{ name: "version", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	downgrade: {
		description: "Downgrade a plugin to a specific version",
		helpResource: "plugin <name> <version>",
		mutating: false,
		requiresResource: true,
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "package", required: true },
				{ name: "version", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	sync: {
		description: "Synchronize plugins",
		helpDescription: "Synchronize plugins from registry (rebuild/reinstall)",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl sync plugin", description: "Synchronize plugins" },
		],
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
	},

	init: {
		description: "Create a new plugin from TypeScript template",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl init plugin my-plugin",
				description: "Create new plugin from template (c8ctl-plugin-my-plugin)",
			},
		],
		resources: ["plugin"],
		flags: {},
		resourcePositionals: {
			plugin: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	doctor: {
		description: "Diagnose plugin loading state and collisions",
		helpDescription:
			"Surface plugin-loading collisions detected at startup (#363). Reports loaded plugins with their command names, and any first-registration-wins drops (plugin-name or command-name).",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl doctor plugin",
				description: "List loaded plugins and any load-time collisions",
			},
			{
				command: "c8ctl doctor plugin --json",
				description: "Machine-readable doctor output",
			},
		],
		resources: ["plugin"],
		flags: {},
	},

	// ── Session commands ───────────────────────────────────────────────────

	use: {
		description: "Set active profile or tenant",
		helpResource: "profile|tenant",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl use profile prod", description: "Set active profile" },
			{
				command: "c8ctl use tenant --none",
				description: "Clear active tenant",
			},
		],
		resources: ["profile", "tenant"],
		flags: {
			none: {
				type: "boolean",
				description: "Clear active profile/tenant",
			},
		},
		resourcePositionals: {
			profile: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
			tenant: [
				{ name: "tenantId", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	output: {
		description: "Show or set output format",
		helpResource: "[json|text]",
		mutating: false,
		requiresResource: false,
		helpExamples: [
			{ command: "c8ctl output json", description: "Switch to JSON output" },
		],
		resources: ["json", "text"],
		flags: {},
	},

	// ── Utility commands ───────────────────────────────────────────────────

	completion: {
		description: "Generate shell completion script",
		helpResource: "bash|zsh|fish|install",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl completion bash",
				description: "Generate bash completion script",
			},
			{
				command: "c8ctl completion install",
				description:
					"Auto-detect shell and install completions (auto-refreshes on upgrade)",
			},
			{
				command: "c8ctl completion install --shell zsh",
				description: "Install completions for a specific shell",
			},
		],
		resources: ["bash", "zsh", "fish", "install"],
		// `--shell` only applies to `completion install` — declared once in
		// `resourceFlags.install` so it triggers an unknown-flag warning when
		// passed to other resources (e.g. `completion zsh --shell bash`).
		// Stage 2 of the argv parser only parses the requested resource's
		// bucket, so on other resources the flag is reported as unknown and
		// ignored — the warning is the user-facing signal.
		flags: {},
		resourceFlags: {
			install: {
				shell: {
					type: "string" as const,
					description: "Shell to install completions for (bash, zsh, fish)",
				},
			},
		},
	},

	extension: {
		description: "Add, list, update or remove runtime OpenAPI extensions",
		helpResource: "add|list|update|remove|set-endpoint|unset-endpoint",
		helpDescription:
			"Manage runtime extensions: point c8ctl at an OpenAPI spec (URL, file, or a path on the profile's host) to get a command namespace for its API",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command:
					"c8ctl extension add billing --spec https://billing.example.com/openapi.json",
				description: "Add an extension from an OpenAPI spec URL",
			},
			{
				command: "c8ctl billing invoices list",
				description: "Run a command of an extension",
			},
			{
				command:
					"c8ctl extension set-endpoint billing --profile prod --base-url https://billing.example.com/api",
				description: "Point one profile at its own endpoint for an extension",
			},
		],
		resources: [
			"add",
			"list",
			"update",
			"remove",
			"set-endpoint",
			"unset-endpoint",
		],
		flags: {},
		resourceFlags: {
			add: {
				spec: {
					type: "string" as const,
					description:
						"OpenAPI spec (JSON or YAML): an http(s) URL, a file, or a root-relative path (/…) on the profile's host",
					required: true,
					rejectEmpty: true,
				},
				"base-url": {
					type: "string" as const,
					description:
						"Where the API is (default: the spec's servers[0].url); a root-relative path for a profile-relative spec",
					rejectEmpty: true,
				},
				operator: {
					type: "boolean" as const,
					description:
						"Deprecated, no effect: operator operations are always cached; pass --operator when you run one",
				},
				force: {
					type: "boolean" as const,
					description: "Replace an installed extension of the same name",
				},
			},
			list: {
				check: {
					type: "boolean" as const,
					description: "Check each spec for upstream changes",
				},
				"all-profiles": {
					type: "boolean" as const,
					description: "Show every profile's endpoint for each extension",
				},
			},
			update: {
				all: {
					type: "boolean" as const,
					description: "Update every installed extension",
				},
			},
			remove: {},
			"set-endpoint": {
				"base-url": {
					type: "string" as const,
					description:
						"The extension API for this profile: an http(s) URL, or a root-relative path (/…) on the profile's host",
					rejectEmpty: true,
				},
				clientId: { type: "string" as const, description: "OAuth client ID" },
				clientSecret: {
					type: "string" as const,
					description: "OAuth client secret",
				},
				audience: { type: "string" as const, description: "OAuth audience" },
				oAuthUrl: { type: "string" as const, description: "OAuth token URL" },
				scope: {
					type: "string" as const,
					description: "OAuth scope (space-separated)",
				},
				username: {
					type: "string" as const,
					description: "Basic authentication username",
				},
				password: {
					type: "string" as const,
					description: "Basic authentication password",
				},
				header: {
					type: "string" as const,
					multiple: true,
					description:
						'Custom HTTP header for this endpoint (format: "Name: value", repeatable)',
				},
				"no-auth": {
					type: "boolean" as const,
					description: "Send no credentials to this endpoint",
				},
			},
			"unset-endpoint": {},
		},
		resourcePositionals: {
			"set-endpoint": [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
			"unset-endpoint": [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
			add: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
			update: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
			remove: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
		},
		helpNotes: [
			"An extension's commands run as 'c8ctl <name> <resource> <verb>'; run",
			"'c8ctl <name> --help' for the list.",
			"",
			"Which profile and endpoint a call uses:",
			"  1. The selected profile (--profile, else the active profile), when it",
			"     has its own endpoint for the extension ('extension set-endpoint');",
			"     its credentials are the entry's own, else the profile's.",
			"  2. Otherwise a profile-relative spec (/…) goes to the selected",
			"     profile's host (else the profile it was added with), with that",
			"     profile's auth.",
			"  3. Otherwise a URL or file spec goes to its own API, with the auth of",
			"     --profile, else of the profile it was added with (not the active one).",
			"'extension list' shows the profile it was added with ('Added with') and,",
			"for the selected profile, the effective profile and endpoint.",
		],
	},

	"cluster-api": {
		description:
			"Call any Orchestration Cluster API operation (generated from the SDK)",
		helpResource: "<command> [args]",
		errorsNameResource: false,
		helpDescription:
			"Call any Orchestration Cluster API operation; run 'c8ctl cluster-api --help' for the list",
		hasDetailedHelp: true,
		helpFooterLabel: "List every Orchestration Cluster API command",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl cluster-api process-instance get 2251799813685249",
				description: "Call an API operation directly (JSON output)",
			},
			{
				command: "c8ctl cluster-api refresh --ref stable/8.9",
				description:
					"Pick up operations of a newer Camunda release without upgrading c8ctl",
			},
		],
		resources: clusterApiResources(),
		resourceWords: clusterApiOperationWords(),
		flags: CLUSTER_API_FLAGS,
		helpNotes: [
			"Run 'c8ctl cluster-api --help' for every generated command,",
			"'c8ctl cluster-api <resource> <verb> --help' for one command, and",
			"'c8ctl cluster-api catalog' for the catalog as JSON.",
			"'c8ctl cluster-api refresh [--ref <ref> | --spec <file|url> | --from-cluster]'",
			"picks up operations of a newer API spec; '--reset' restores the SDK catalog.",
		],
		docsNotes: clusterApiDocsNotes(),
	},

	hub: {
		description:
			"Call any Camunda Hub Public API operation (generated from the SDK)",
		helpResource: "<command> [args]",
		errorsNameResource: false,
		helpDescription:
			"Call any Camunda Hub Public API operation; run 'c8ctl hub --help' for the list",
		hasDetailedHelp: true,
		helpFooterLabel: "List every Camunda Hub Public API command",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl hub workspaces search --body '{}'",
				description: "Call a Camunda Hub API operation (JSON output)",
			},
			{
				command:
					"CAMUNDA_HUB_ADDRESS=https://hub.camunda.io CAMUNDA_CONSOLE_CLIENT_ID=<id> CAMUNDA_CONSOLE_CLIENT_SECRET=<secret> CAMUNDA_OAUTH_URL=https://login.cloud.camunda.io/oauth/token CAMUNDA_CONSOLE_OAUTH_AUDIENCE=api.cloud.camunda.io c8ctl hub info get",
				description:
					"Call SaaS Hub with the organization API client block from Console",
			},
		],
		resources: hubApiCatalog.resources(),
		resourceWords: hubApiCatalog.operationWords(),
		flags: HUB_FLAGS,
		helpNotes: [
			"Run 'c8ctl hub --help' for every generated command,",
			"'c8ctl hub <resource> <verb> --help' for one command, and",
			"'c8ctl hub catalog' for the catalog as JSON.",
			"'c8ctl hub refresh --spec <file|url>' picks up operations of a newer",
			"Hub spec; '--reset' restores the SDK catalog.",
			"Configure Hub with CAMUNDA_HUB_ADDRESS (SaaS: https://hub.camunda.io)",
			"and the organization API client block from Console's Organization > API",
			"page (CAMUNDA_CONSOLE_CLIENT_ID, CAMUNDA_CONSOLE_CLIENT_SECRET,",
			"CAMUNDA_OAUTH_URL, CAMUNDA_CONSOLE_OAUTH_AUDIENCE). Without it, Hub",
			"falls back to CAMUNDA_CLIENT_ID/SECRET and CAMUNDA_HUB_TOKEN_AUDIENCE.",
		],
		docsNotes: hubDocsNotes(),
	},

	"mcp-proxy": {
		description: "Start a STDIO to remote HTTP MCP proxy server",
		helpDescription:
			"Start a STDIO MCP proxy (bridges local MCP clients to remote Camunda 8)",
		helpResource: "[mcp-path]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show mcp-proxy setup and usage",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {
			"poll-interval": {
				type: "string",
				description:
					"Seconds between polls of the remote tool list; on change, MCP clients are notified (default: 15, 0 disables)",
			},
		},
		helpNotes: [
			"MCP paths:",
			"  /mcp/cluster      Cluster administration tools (default)",
			"  /mcp/processes    Process execution tools",
			"",
			"Connection (highest precedence first):",
			"  1. --profile <name>          A saved c8ctl or Modeler profile",
			"  2. The active session profile (c8ctl use profile <name>)",
			"  3. Environment variables     CAMUNDA_BASE_URL or CAMUNDA_REST_ADDRESS,",
			"     plus CAMUNDA_AUTH_STRATEGY (NONE/BASIC/OAUTH) and the credential",
			"     variables below",
			"  4. The default 'local' profile (http://localhost:8080/v2, demo/demo)",
		],
	},

	feedback: {
		description: "Open the feedback page to report issues or request features",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {},
	},

	catalog: {
		description: "Show every command as one catalog (for agents)",
		helpDescription:
			"Show every command (built-ins, plugins, cluster-api, hub, extensions) as one catalog; use --json",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {
			namespace: {
				type: "string",
				description:
					"Only this namespace: built-in, plugins, cluster-api, hub, or an extension name",
			},
			resource: {
				type: "string",
				description: "Only commands on this resource (any alias)",
			},
			operator: {
				type: "boolean",
				description:
					"Include extension operations marked operator-audience (hidden by default)",
			},
		},
		helpExamples: [
			{
				command: "c8ctl catalog --json",
				description: "Every command as JSON",
			},
			{
				command: "c8ctl catalog --json --namespace built-in --resource pi",
				description: "Built-in commands on process instances",
			},
		],
	},

	help: {
		description: "Show help",
		helpResource: "[command]",
		helpDescription: "Show help (run 'c8ctl help <command>' for details)",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {
			output: {
				type: "string",
				description:
					'Output format for this help invocation: "json" or "text" (does not persist; --json takes precedence)',
			},
		},
		aliases: ["menu"],
	},

	which: {
		description: "Show active profile or output mode",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl which profile",
				description: "Show currently active profile",
			},
			{
				command: "c8ctl which output",
				description: "Show current output mode",
			},
		],
		resources: ["profile", "output"],
		flags: {},
	},
} satisfies Record<string, CommandDef>;

/**
 * String-indexed view of {@link COMMAND_REGISTRY} for dynamic lookups by
 * unvalidated verb strings. The registry itself is declared with `satisfies`
 * so its literal key/value types drive compile-time inference (see {@link Verb}
 * and `ResolvedFlags`); this view widens it to
 * `Record<string, CommandDef | undefined>` through a typed declaration — not an
 * `as` cast — so runtime string indexing needs no `biome-ignore lint/plugin`
 * suppression.
 *
 * The value type is intentionally `CommandDef | undefined`: indexing with an
 * arbitrary CLI verb can miss, and this keeps callers honest about handling the
 * absent case. For entry iteration, use {@link commandRegistryEntries} instead,
 * whose values are always present.
 */
export const COMMAND_REGISTRY_BY_VERB: Readonly<
	Record<string, CommandDef | undefined>
> = COMMAND_REGISTRY;

/**
 * Typed entries of {@link COMMAND_REGISTRY} for iteration. `COMMAND_REGISTRY` is
 * declared with `satisfies`, so its inferred value type is a union of literal
 * command shapes (some without optional fields like `aliases`). This helper
 * views each value as the full {@link CommandDef} — the values are always
 * present, so no `undefined` handling is needed — without an `as` cast.
 */
export function commandRegistryEntries(): [string, CommandDef][] {
	return Object.entries(COMMAND_REGISTRY);
}

/** Union of all known verb names, derived from COMMAND_REGISTRY keys. */
export type Verb = keyof typeof COMMAND_REGISTRY;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Maps verb aliases to their canonical verb names.
 * Built from COMMAND_REGISTRY aliases fields.
 * e.g. { "rm": ["remove", "unload"], "w": ["watch"] }
 */
export const VERB_ALIASES: Record<string, string[]> = (() => {
	const map: Record<string, string[]> = {};
	for (const [verb, def] of commandRegistryEntries()) {
		for (const alias of def.aliases ?? []) {
			if (!map[alias]) {
				map[alias] = [];
			}
			map[alias].push(verb);
		}
	}
	return map;
})();

/**
 * Resolve a resource alias to its canonical form.
 * Returns the input unchanged if no alias exists.
 */
export function resolveAlias(resource: string): string {
	if (!Object.hasOwn(RESOURCE_ALIASES, resource)) return resource;
	return RESOURCE_ALIASES[resource];
}

/**
 * Look up a command definition by verb (resolves verb aliases).
 * For alias verbs that map to multiple commands (e.g. "rm" → remove + unload),
 * returns the first match. Use VERB_ALIASES directly for multi-target aliases.
 */
export function getCommandDef(verb: string): CommandDef | undefined {
	const direct = lookupCommandDef(verb);
	if (direct) return direct;
	if (!Object.hasOwn(VERB_ALIASES, verb)) return undefined;
	const targets = VERB_ALIASES[verb];
	return targets.length > 0 ? lookupCommandDef(targets[0]) : undefined;
}

/**
 * Look up a canonical verb's definition. Only own registry keys count, so
 * words like `constructor` or `toString` (inherited from `Object.prototype`)
 * are unknown verbs rather than crashing lookups.
 */
export function lookupCommandDef(verb: string): CommandDef | undefined {
	return Object.hasOwn(COMMAND_REGISTRY_BY_VERB, verb)
		? COMMAND_REGISTRY_BY_VERB[verb]
		: undefined;
}

/**
 * Resolve a verb alias to its canonical verb name.
 * Returns the input unchanged if it is already canonical (i.e. a direct
 * registry key) or if no alias mapping exists.
 *
 * For multi-target aliases (e.g. "rm" → ["remove", "unload"]),
 * disambiguates using the resource argument: picks the canonical verb
 * whose `resources` list includes `resource`. Falls back to the first
 * target when no resource is given or no match is found.
 *
 * Multi-target aliases should be unambiguous at declaration time: each
 * target verb should own a disjoint set of resources. If two targets
 * both declare the same resource, the first match wins — fix the
 * registry to remove the overlap rather than adding runtime tiebreakers.
 */
export function resolveVerbAlias(verb: string, resource?: string): string {
	// Already a canonical verb — no resolution needed.
	if (Object.hasOwn(COMMAND_REGISTRY, verb)) return verb;

	if (!Object.hasOwn(VERB_ALIASES, verb)) return verb;
	const targets = VERB_ALIASES[verb];
	if (!Array.isArray(targets) || targets.length === 0) return verb;

	// Unambiguous alias — single target.
	if (targets.length === 1) return targets[0];

	// Multi-target alias — disambiguate by resource.
	if (resource) {
		const normalizedResource = resolveAlias(resource);
		for (const candidate of targets) {
			const def = lookupCommandDef(candidate);
			if (def?.resources?.includes(normalizedResource)) {
				return candidate;
			}
		}
	}

	// Fallback: first target (matches getCommandDef behaviour).
	return targets[0];
}

/**
 * Get all flags accepted for a given verb, including global flags and any
 * resource-scoped flags declared under `resourceFlags`.
 */
export function getAcceptedFlags(
	verb: string,
): Record<string, FlagDef> | undefined {
	const def = getCommandDef(verb);
	if (!def) return undefined;
	const merged: Record<string, FlagDef> = { ...GLOBAL_FLAGS, ...def.flags };
	if (def.resourceFlags) {
		for (const rFlags of Object.values(def.resourceFlags)) {
			Object.assign(merged, rFlags);
		}
	}
	return merged;
}

/**
 * Check whether a verb×resource combination is valid.
 * Accepts both raw aliases and canonical resource names.
 */
export function isValidCommand(verb: string, resource: string): boolean {
	const def = getCommandDef(verb);
	if (!def) return false;
	if (!def.requiresResource) return true;

	const canonical = resolveAlias(resource);
	return (
		def.resources.includes(resource) ||
		def.resources.includes(canonical) ||
		def.resources.some((r) => resolveAlias(r) === canonical)
	);
}

/**
 * Derive a flat parseArgs options table from the registry: every flag of
 * every command plus the globals.
 *
 * **Not used to parse the command line.** `src/index.ts` parses in two
 * stages (`src/framework/argv-parser.ts`), each against the flag table
 * of the command actually being run, so a flag name never has to have one
 * type for the whole CLI. This flat view remains as a registry-wide summary
 * (used by the structural tests that assert every registered flag is
 * representable).
 *
 * When the same flag name appears with different types across commands
 * (e.g. `--variables` is boolean for `get pi` but string for `create pi`),
 * "string" wins because parseArgs with `type: "string"` can accept any
 * value, whereas `type: "boolean"` would discard the string payload.
 */
export function deriveParseArgsOptions(
	pluginFlags?: Record<string, Record<string, FlagDef>>,
): Record<
	string,
	{ type: "string" | "boolean"; short?: string; multiple?: boolean }
> {
	const options: Record<
		string,
		{ type: "string" | "boolean"; short?: string; multiple?: boolean }
	> = {};

	function addFlags(flags: Record<string, FlagDef>): void {
		for (const [name, def] of Object.entries(flags)) {
			const existing = options[name];
			if (!existing) {
				options[name] = {
					type: def.type,
					...(def.short && { short: def.short }),
					...(def.multiple && { multiple: true }),
				};
			} else {
				// String is more permissive — upgrade when any usage is string
				if (def.type === "string") existing.type = "string";
				if (def.short && !existing.short) existing.short = def.short;
				if (def.multiple) existing.multiple = true;
			}
		}
	}

	// Global flags
	addFlags(GLOBAL_FLAGS);

	// Search flags
	addFlags(SEARCH_FLAGS);

	// All command-specific flags
	for (const cmd of Object.values(COMMAND_REGISTRY)) {
		addFlags(cmd.flags);
		// Include resource-specific flags so parseArgs can parse them
		if ("resourceFlags" in cmd && cmd.resourceFlags) {
			for (const rFlags of Object.values(cmd.resourceFlags)) {
				addFlags(rFlags);
			}
		}
	}

	// Add plugin flags if provided
	if (pluginFlags) {
		for (const commandFlags of Object.values(pluginFlags)) {
			addFlags(commandFlags);
		}
	}

	return options;
}
