/**
 * Reusable per-resource flag sets and positionals, shared by the command
 * group modules of the registry.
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
	MappingRuleId,
	MessageSubscriptionStateEnum,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ProcessInstanceKey,
	RoleId,
	TenantId,
	Username,
	WaitStateTypeEnum,
} from "../../core/index.ts";
import type { FlagDef, PositionalDef } from "./common.ts";

// ─── Reusable flag sets ──────────────────────────────────────────────────────

export const PI_SEARCH_FLAGS = {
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
		description:
			"Filter by state (ACTIVE, COMPLETED, etc; list: any for every state)",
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

export const CREATE_PI_FLAGS = {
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

export const CREATE_USER_FLAGS = {
	username: {
		type: "string",
		description: "Username",
		validate: Username.assumeExists,
	},
	name: { type: "string", description: "Display name" },
	email: { type: "string", description: "Email address" },
	password: { type: "string", description: "Password" },
} as const satisfies Record<string, FlagDef>;

export const CREATE_ROLE_FLAGS = {
	roleId: {
		type: "string",
		description: "Role ID",
		validate: RoleId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
} as const satisfies Record<string, FlagDef>;

export const CREATE_GROUP_FLAGS = {
	groupId: {
		type: "string",
		description: "Group ID",
		validate: GroupId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
} as const satisfies Record<string, FlagDef>;

export const CREATE_TENANT_FLAGS = {
	tenantId: {
		type: "string",
		description: "Tenant ID",
		validate: TenantId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
} as const satisfies Record<string, FlagDef>;

export const CREATE_MAPPING_RULE_FLAGS = {
	mappingRuleId: {
		type: "string",
		description: "Mapping rule ID",
		validate: MappingRuleId.assumeExists,
	},
	name: { type: "string", description: "Display name" },
	claimName: { type: "string", description: "Claim name" },
	claimValue: { type: "string", description: "Claim value" },
} as const satisfies Record<string, FlagDef>;

export const PD_SEARCH_FLAGS = {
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
	newest: {
		type: "boolean",
		description:
			"Newest first (by version, then key), so --limit keeps the newest",
	},
	allVersions: {
		type: "boolean",
		description:
			"Every version (list: without it, --version or --key, only the latest version)",
	},
} as const satisfies Record<string, FlagDef>;

export const UT_SEARCH_FLAGS = {
	state: {
		type: "string",
		description: "Filter by state (list: any for every state)",
	},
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

export const INC_SEARCH_FLAGS = {
	state: {
		type: "string",
		description: "Filter by state (list: default ACTIVE, any for every state)",
	},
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
export const INC_SEARCH_ONLY_FLAGS = {
	...INC_SEARCH_FLAGS,
	includeCalled: {
		type: "boolean",
		description:
			"Also include incidents of the process and decision instances that --processInstanceKey called (combined with other filters: Camunda 8.9+)",
	},
} as const satisfies Record<string, FlagDef>;

export const JOB_SEARCH_FLAGS = {
	state: {
		type: "string",
		description:
			"Filter by state (list: default CREATED, FAILED, RETRIES_UPDATED and TIMED_OUT, any for every state)",
	},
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

/**
 * Flags of the cross-resource search, `search <text>` / `search --text=<text>`
 * (#1674). Declared as the `search` verb's `""` resource bucket: a positional
 * that is not a search resource is the search text.
 */
export const TEXT_SEARCH_FLAGS = {
	text: {
		type: "string",
		description:
			"Search several resources for this text: business ID, variable value, or key (use for a text that equals a resource name)",
	},
} as const satisfies Record<string, FlagDef>;

export const VAR_SEARCH_FLAGS = {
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

export const USER_SEARCH_FLAGS = {
	username: {
		type: "string",
		description: "Filter by username",
		validate: Username.assumeExists,
	},
	name: { type: "string", description: "Filter by name" },
	email: { type: "string", description: "Filter by email" },
} as const satisfies Record<string, FlagDef>;

export const ROLE_SEARCH_FLAGS = {
	roleId: { type: "string", description: "Filter by role ID" },
	name: { type: "string", description: "Filter by name" },
} as const satisfies Record<string, FlagDef>;

export const GROUP_SEARCH_FLAGS = {
	groupId: { type: "string", description: "Filter by group ID" },
	name: { type: "string", description: "Filter by name" },
} as const satisfies Record<string, FlagDef>;

export const TENANT_SEARCH_FLAGS = {
	tenantId: {
		type: "string",
		description: "Filter by tenant ID",
		validate: TenantId.assumeExists,
	},
	name: { type: "string", description: "Filter by name" },
} as const satisfies Record<string, FlagDef>;

export const CLUSTER_VARIABLE_TENANT_FLAG = {
	tenantId: {
		type: "string",
		description: "Tenant ID (tenant scope; omit for global scope)",
		validate: TenantId.assumeExists,
	},
} as const satisfies Record<string, FlagDef>;

export const CLUSTER_VARIABLE_VALUE_FLAGS = {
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

export const CREATE_CLUSTER_VARIABLE_FLAGS = {
	...CLUSTER_VARIABLE_VALUE_FLAGS,
	kind: {
		type: "string",
		description:
			"Variable kind (JSON, SECRET_REFERENCE; default JSON; Camunda 8.10+)",
		enum: ClusterVariableKindEnum,
	},
} as const satisfies Record<string, FlagDef>;

export const CLUSTER_VARIABLE_SEARCH_FLAGS = {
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

export const CLUSTER_VARIABLE_POSITIONALS = [
	{
		name: "name",
		required: true,
		validate: ClusterVariableName.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const AUTH_SEARCH_FLAGS = {
	ownerId: { type: "string", description: "Filter by owner ID" },
	ownerType: { type: "string", description: "Filter by owner type" },
	resourceType: {
		type: "string",
		description: "Filter by resource type",
	},
	resourceId: { type: "string", description: "Filter by resource ID" },
} as const satisfies Record<string, FlagDef>;

export const AUTH_SEARCH_OWN_FLAGS = {
	...AUTH_SEARCH_FLAGS,
	own: {
		type: "boolean",
		description:
			"Only the authorizations of the authenticated user or client (Camunda 8.10+)",
	},
} as const satisfies Record<string, FlagDef>;

export const MR_SEARCH_FLAGS = {
	mappingRuleId: {
		type: "string",
		description: "Filter by mapping rule ID",
	},
	name: { type: "string", description: "Filter by name" },
	claimName: { type: "string", description: "Filter by claim name" },
	claimValue: { type: "string", description: "Filter by claim value" },
} as const satisfies Record<string, FlagDef>;

// ── Wait State enums ──────────────────────────────────────────────────────────

export const WAIT_STATE_ELEMENT_TYPE_ENUM = {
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
export const WAIT_STATE_SEARCH_FLAGS = {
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

export const ELEMENT_INSTANCE_SEARCH_FLAGS = {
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

export const MESSAGE_SUBSCRIPTION_SEARCH_FLAGS = {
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

export const ASSIGN_FLAGS = {
	"to-user": { type: "string", description: "Target user ID" },
	"to-group": { type: "string", description: "Target group ID" },
	"to-tenant": { type: "string", description: "Target tenant ID" },
	"to-mapping-rule": {
		type: "string",
		description: "Target mapping rule ID",
	},
} as const satisfies Record<string, FlagDef>;

export const UNASSIGN_FLAGS = {
	"from-user": { type: "string", description: "Source user ID" },
	"from-group": { type: "string", description: "Source group ID" },
	"from-tenant": { type: "string", description: "Source tenant ID" },
	"from-mapping-rule": {
		type: "string",
		description: "Source mapping rule ID",
	},
} as const satisfies Record<string, FlagDef>;

export const PROFILE_CONNECTION_FLAGS = {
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

export const GET_FORM_FLAGS = {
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

export const GET_PI_FLAGS = {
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

export const GET_PI_POSITIONALS = [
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
export const MIGRATE_PI_POSITIONALS = [
	{
		name: "key",
		validate: ProcessInstanceKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

/**
 * Optional: a key selects one definition version, `--processDefinitionId`
 * selects by BPMN process ID instead. The handler enforces exactly one.
 */
export const SUSPEND_RESUME_PD_POSITIONALS = [
	{
		name: "key",
		validate: ProcessDefinitionKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const SUSPEND_RESUME_PD_FLAGS = {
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
export const DELETE_PD_FLAGS = {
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

export const DELETE_RESOURCE_FLAGS = {
	deleteHistory: {
		type: "boolean",
		description:
			"Also delete the historic data (process and decision requirements definitions; ignored for forms and other resources; Camunda 8.9+)",
	},
} as const satisfies Record<string, FlagDef>;

export const DELETE_RESOURCE_POSITIONALS = [
	{ name: "key", required: true },
] as const satisfies readonly PositionalDef[];

export const GET_INCIDENT_POSITIONALS = [
	{
		name: "key",
		required: true,
		validate: IncidentKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const GET_USER_POSITIONALS = [
	{
		name: "username",
		required: true,
		validate: Username.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const GET_ROLE_POSITIONALS = [
	{ name: "roleId", required: true, validate: RoleId.assumeExists },
] as const satisfies readonly PositionalDef[];

export const GET_GROUP_POSITIONALS = [
	{ name: "groupId", required: true, validate: GroupId.assumeExists },
] as const satisfies readonly PositionalDef[];

export const GET_TENANT_POSITIONALS = [
	{
		name: "tenantId",
		required: true,
		validate: TenantId.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const GET_AUTHORIZATION_POSITIONALS = [
	{
		name: "authorizationKey",
		required: true,
		validate: AuthorizationKey.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const GET_MAPPING_RULE_POSITIONALS = [
	{
		name: "mappingRuleId",
		required: true,
		validate: MappingRuleId.assumeExists,
	},
] as const satisfies readonly PositionalDef[];

export const GET_FORM_POSITIONALS = [
	{ name: "key", required: true },
] as const satisfies readonly PositionalDef[];
