/**
 * Read commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import {
	type CommandDef,
	type DeprecatedResourceDef,
	SEARCH_FLAGS,
} from "./common.ts";
import {
	AUTH_SEARCH_FLAGS,
	AUTH_SEARCH_OWN_FLAGS,
	CLUSTER_VARIABLE_POSITIONALS,
	CLUSTER_VARIABLE_SEARCH_FLAGS,
	CLUSTER_VARIABLE_TENANT_FLAG,
	ELEMENT_INSTANCE_SEARCH_FLAGS,
	GET_AUTHORIZATION_POSITIONALS,
	GET_FORM_FLAGS,
	GET_FORM_POSITIONALS,
	GET_GROUP_POSITIONALS,
	GET_INCIDENT_POSITIONALS,
	GET_MAPPING_RULE_POSITIONALS,
	GET_PD_FLAGS,
	GET_PD_POSITIONALS,
	GET_PI_FLAGS,
	GET_PI_POSITIONALS,
	GET_ROLE_POSITIONALS,
	GET_TENANT_POSITIONALS,
	GET_USER_POSITIONALS,
	GROUP_SEARCH_FLAGS,
	INC_SEARCH_ONLY_FLAGS,
	JOB_SEARCH_FLAGS,
	MESSAGE_SUBSCRIPTION_SEARCH_FLAGS,
	MR_SEARCH_FLAGS,
	PD_SEARCH_FLAGS,
	PI_SEARCH_FLAGS,
	ROLE_SEARCH_FLAGS,
	TENANT_SEARCH_FLAGS,
	TEXT_SEARCH_FLAGS,
	USER_SEARCH_FLAGS,
	UT_SEARCH_FLAGS,
	VAR_SEARCH_FLAGS,
	WAIT_STATE_SEARCH_FLAGS,
} from "./flags.ts";

/**
 * `search` forms with an exact `list` equivalent.
 * They keep working through the `list` implementation, without its default
 * filters, and print a deprecation notice naming the `list` command.
 */
const DEPRECATED_SEARCH_RESOURCES = {
	"process-instance": {
		replacement: {
			verb: "list",
			resource: "process-instance",
			flagDefaults: { state: "any" },
		},
		usage: "c8ctl list pi --state=any",
	},
	"process-definition": {
		replacement: {
			verb: "list",
			resource: "process-definition",
			flagDefaults: { allVersions: true },
		},
		usage: "c8ctl list pd --newest --allVersions",
	},
	"user-task": {
		replacement: {
			verb: "list",
			resource: "user-task",
			flagDefaults: { state: "any" },
		},
		usage: "c8ctl list ut --state=any",
	},
	incident: {
		replacement: {
			verb: "list",
			resource: "incident",
			flagDefaults: { state: "any" },
		},
		usage: "c8ctl list inc --state=any",
	},
	jobs: {
		replacement: {
			verb: "list",
			resource: "jobs",
			flagDefaults: { state: "any" },
		},
		usage: "c8ctl list jobs --state=any",
	},
	user: {
		replacement: { verb: "list", resource: "user" },
		usage: "c8ctl list users",
	},
} satisfies Record<string, DeprecatedResourceDef>;

const DEPRECATED_SEARCH_NOTES = [
	"Deprecated: search pi, pd, ut, inc, jobs and users. Use list with the same flags:",
	...Object.entries(DEPRECATED_SEARCH_RESOURCES).map(
		([resource, def]) => `  search ${resource} → ${def.usage}`,
	),
	"They still work, print a notice on stderr, and will be removed in the next major version.",
];

export const READ_COMMANDS = {
	list: {
		description: "List resources (process, identity)",
		helpDescription: "List resources",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all list resources and their flags",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl list pi", description: "List process instances" },
			{
				command: "c8ctl list pd",
				description: "List the latest version of each process definition",
			},
			{
				command: "c8ctl list pd --allVersions",
				description: "List every version of the process definitions",
			},
			{
				command: "c8ctl list pd --iname='*order*'",
				description: "List process definitions by name, case-insensitive",
			},
			{
				command: "c8ctl list ut --assignee=john",
				description: "List the open user tasks assigned to john",
			},
			{
				command: "c8ctl list jobs --type='*service*'",
				description:
					'List created and failed jobs with type containing "service"',
			},
			{
				command:
					"c8ctl list inc --processInstanceKey=2251799813685249 --includeCalled",
				description:
					"List active incidents of a process instance and the instances it called",
			},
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
				description:
					"Fetch every page (keeps the default filters; use --state=any for every state, --allVersions for every pd version)",
			},
			...SEARCH_FLAGS,
		},
		resourceFlags: {
			"process-definition": PD_SEARCH_FLAGS,
			"process-instance": PI_SEARCH_FLAGS,
			"user-task": UT_SEARCH_FLAGS,
			incident: INC_SEARCH_ONLY_FLAGS,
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
			"Search variables, element instances, wait states, message subscriptions and other resources with filters, or search several resources at once for one text (business ID, variable value or key)",
		hasDetailedHelp: true,
		helpFooterLabel: "Show all search resources and their flags",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl search order-4711",
				description:
					"Find process instances with this business ID and variables with this value",
			},
			{
				command: "c8ctl search 2251799813685249",
				description: "Find whatever has this key, in every resource",
			},
			{
				command: "c8ctl search --text=pi --json",
				description:
					"Search for a text that equals a resource name, grouped by resource",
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
				command: "c8ctl search cluster-variables --name='DB_*'",
				description: "Search cluster variables by name",
			},
			{
				command: "c8ctl search auth --own --resourceType=CLUSTER_VARIABLE",
				description: "Search your own authorizations on cluster variables",
			},
		],
		helpNotes: DEPRECATED_SEARCH_NOTES,
		docsNotes: [
			"### Deprecated search forms",
			"",
			"`search pi`, `search pd`, `search ut`, `search inc`, `search jobs` and `search users` are deprecated. They still work, with the same results as before, and print a deprecation notice on stderr (never on stdout or in `--json` output). They will be removed in the next major version. Use the `list` command with the same flags:",
			"",
			"| Deprecated | Use instead |",
			"| --- | --- |",
			"| `c8ctl search pi …` | `c8ctl list pi --state=any …` |",
			"| `c8ctl search pd …` | `c8ctl list pd --newest --allVersions …` |",
			"| `c8ctl search ut …` | `c8ctl list ut --state=any …` |",
			"| `c8ctl search inc …` | `c8ctl list inc --state=any …` |",
			"| `c8ctl search jobs …` | `c8ctl list jobs --state=any …` |",
			"| `c8ctl search users …` | `c8ctl list users …` |",
			"",
			"`--state=any` keeps every state, as `search` did. If you already pass `--state`, keep that value and leave out `--state=any`. `--allVersions` keeps every version of a process definition.",
		],
		deprecatedResources: DEPRECATED_SEARCH_RESOURCES,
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
			// The cross-resource search: `search <text>`, where <text> is
			// not a search resource, or `search --text=<text>` (#1674).
			"": TEXT_SEARCH_FLAGS,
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
		resourceOperations: {
			incident: {
				operation: "getIncident",
				positionals: { key: "incidentKey" },
			},
			topology: { operation: "getTopology" },
			user: { operation: "getUser", positionals: { username: "username" } },
			role: { operation: "getRole", positionals: { roleId: "roleId" } },
			group: { operation: "getGroup", positionals: { groupId: "groupId" } },
			tenant: { operation: "getTenant", positionals: { tenantId: "tenantId" } },
			authorization: {
				operation: "getAuthorization",
				positionals: { authorizationKey: "authorizationKey" },
			},
			"mapping-rule": {
				operation: "getMappingRule",
				positionals: { mappingRuleId: "mappingRuleId" },
			},
		},
	},
} satisfies Record<string, CommandDef>;
