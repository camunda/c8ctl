/**
 * Mutating commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import {
	BusinessId,
	ElementInstanceKey,
	JobKey,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	UserTaskKey,
} from "@camunda8/orchestration-cluster-api";
import { C8ctlError } from "../../core/index.ts";
import type { ClusterOperation } from "../../services/index.ts";
import { parseVariablesFlag } from "../../utils/index.ts";
import type {
	CommandDef,
	OperationCommandDef,
	OperationFlagDef,
	PositionalDef,
} from "./common.ts";
import {
	CLUSTER_VARIABLE_POSITIONALS,
	CLUSTER_VARIABLE_TENANT_FLAG,
	CLUSTER_VARIABLE_VALUE_FLAGS,
	CREATE_CLUSTER_VARIABLE_FLAGS,
	CREATE_GROUP_FLAGS,
	CREATE_MAPPING_RULE_FLAGS,
	CREATE_PI_FLAGS,
	CREATE_ROLE_FLAGS,
	CREATE_TENANT_FLAGS,
	CREATE_USER_FLAGS,
	DELETE_PD_FLAGS,
	DELETE_RESOURCE_FLAGS,
	DELETE_RESOURCE_POSITIONALS,
	GET_AUTHORIZATION_POSITIONALS,
	GET_GROUP_POSITIONALS,
	GET_INCIDENT_POSITIONALS,
	GET_MAPPING_RULE_POSITIONALS,
	GET_PI_POSITIONALS,
	GET_ROLE_POSITIONALS,
	GET_TENANT_POSITIONALS,
	GET_USER_POSITIONALS,
	MIGRATE_PI_POSITIONALS,
	SUSPEND_RESUME_PD_FLAGS,
	SUSPEND_RESUME_PD_POSITIONALS,
} from "./flags.ts";

// ─── Operation command helpers ───────────────────────────────────────────────

/** `--variables` (JSON, `@file.json` or `@-`) as the operation's `variables`. */
const VARIABLES_INPUT: OperationFlagDef = {
	field: "variables",
	parse: (value) =>
		value ? parseVariablesFlag({ raw: String(value) }) : undefined,
};

/** `fail job --retries`: a non-negative integer; empty is the default. */
function parseRetries(value: unknown): number | undefined {
	if (!value) return undefined;
	const retries = parseInt(String(value), 10);
	if (Number.isNaN(retries) || retries < 0) {
		throw new C8ctlError(
			"invalid-input",
			"--retries must be a non-negative integer",
			{ field: "retries" },
		);
	}
	return retries;
}

/** `cancel`/`suspend`/`resume process-instance <key>`. */
function processInstanceOperation(
	operation: ClusterOperation,
	done: string,
): OperationCommandDef {
	return {
		operation,
		positionals: { key: "processInstanceKey" },
		render: (_result, input) => ({
			kind: "success",
			message: `Process instance ${String(input.processInstanceKey)} ${done}`,
		}),
	};
}

/** `delete <identity resource> <id>`: `<Label> '<id>' deleted`. */
function deleteOperation(
	operation: ClusterOperation,
	positional: string,
	label: string,
): OperationCommandDef {
	return {
		operation,
		positionals: { [positional]: positional },
		render: (_result, input) => ({
			kind: "success",
			message: `${label} '${String(input[positional])}' deleted`,
		}),
	};
}

export const MUTATING_COMMANDS = {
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
		resourceOperations: {
			user: deleteOperation("deleteUser", "username", "User"),
			role: deleteOperation("deleteRole", "roleId", "Role"),
			group: deleteOperation("deleteGroup", "groupId", "Group"),
			tenant: deleteOperation("deleteTenant", "tenantId", "Tenant"),
			authorization: deleteOperation(
				"deleteAuthorization",
				"authorizationKey",
				"Authorization",
			),
			"mapping-rule": deleteOperation(
				"deleteMappingRule",
				"mappingRuleId",
				"Mapping rule",
			),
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
		resourceOperations: {
			"process-instance": processInstanceOperation(
				"cancelProcessInstance",
				"cancelled",
			),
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
		resourceOperations: {
			"process-instance": processInstanceOperation(
				"suspendProcessInstance",
				"suspended",
			),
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
		resourceOperations: {
			"process-instance": processInstanceOperation(
				"resumeProcessInstance",
				"resumed",
			),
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
		resourceOperations: {
			"user-task": {
				operation: "completeUserTask",
				positionals: { key: "userTaskKey" },
				flags: { variables: VARIABLES_INPUT },
				render: (_result, input) => ({
					kind: "success",
					message: `User task ${String(input.userTaskKey)} completed`,
				}),
			},
			job: {
				operation: "completeJob",
				positionals: { key: "jobKey" },
				flags: { variables: VARIABLES_INPUT },
				render: (_result, input) => ({
					kind: "success",
					message: `Job ${String(input.jobKey)} completed`,
				}),
			},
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
		resourceOperations: {
			job: {
				operation: "failJob",
				positionals: { key: "jobKey" },
				flags: {
					retries: { field: "retries", parse: parseRetries },
					// An empty message falls back to the default, too.
					errorMessage: {
						field: "errorMessage",
						parse: (value) => (value ? value : undefined),
					},
				},
				defaults: { retries: 0, errorMessage: "Job failed via c8ctl" },
				render: (_result, input) => ({
					kind: "success",
					message: `Job ${String(input.jobKey)} failed`,
				}),
			},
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
		resourceOperations: {
			incident: {
				operation: "resolveIncident",
				positionals: { key: "incidentKey" },
				render: (_result, input) => ({
					kind: "success",
					message: `Incident ${String(input.incidentKey)} resolved`,
				}),
			},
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
} satisfies Record<string, CommandDef>;
