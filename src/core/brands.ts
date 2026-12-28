/**
 * Local copies of the SDK's brand validators and enums that the command
 * registry declares its flags with (#1627).
 *
 * The registry is evaluated on every run, including `--version` and `help`,
 * so importing these values from `@camunda8/orchestration-cluster-api` would
 * load the whole SDK just to build flag tables. The copies keep the SDK's
 * constraints (pattern and length) and error messages; the drift test
 * (`tests/unit/registry-brands.test.ts`) checks them against the SDK, so an
 * SDK change fails the build instead of silently diverging.
 */

import type {
	AuthorizationKey as SdkAuthorizationKey,
	BusinessId as SdkBusinessId,
	ClusterVariableKindEnum as SdkClusterVariableKindEnum,
	ClusterVariableName as SdkClusterVariableName,
	ClusterVariableScopeEnum as SdkClusterVariableScopeEnum,
	ElementId as SdkElementId,
	ElementInstanceKey as SdkElementInstanceKey,
	ElementInstanceStateEnum as SdkElementInstanceStateEnum,
	GroupId as SdkGroupId,
	IncidentKey as SdkIncidentKey,
	JobKey as SdkJobKey,
	MappingRuleId as SdkMappingRuleId,
	MessageSubscriptionStateEnum as SdkMessageSubscriptionStateEnum,
	OwnerTypeEnum as SdkOwnerTypeEnum,
	PermissionTypeEnum as SdkPermissionTypeEnum,
	ProcessDefinitionId as SdkProcessDefinitionId,
	ProcessDefinitionKey as SdkProcessDefinitionKey,
	ProcessInstanceKey as SdkProcessInstanceKey,
	ResourceTypeEnum as SdkResourceTypeEnum,
	RoleId as SdkRoleId,
	TenantId as SdkTenantId,
	Username as SdkUsername,
	UserTaskKey as SdkUserTaskKey,
	WaitStateTypeEnum as SdkWaitStateTypeEnum,
} from "@camunda8/orchestration-cluster-api";

interface Constraint {
	pattern?: string;
	minLength?: number;
	maxLength?: number;
}

/** A brand validator: `assumeExists` returns the value or throws, like the SDK's. */
export interface BrandValidator<T extends string> {
	assumeExists(value: string): T;
	isValid(value: string): value is T;
}

/** The SDK's `assertConstraint`, with the same messages. */
function assertConstraint<T extends string>(
	value: string,
	label: string,
	c: Constraint,
): asserts value is T {
	if (c.pattern && !new RegExp(c.pattern, "u").test(value))
		throw new Error(
			`\x1B[31mInvalid pattern for ${label}: '${value}'.\x1B[0m Needs to match: ${JSON.stringify(c)}\n`,
		);
	if (typeof c.minLength === "number" && value.length < c.minLength)
		throw new Error(`Value too short for ${label}`);
	if (typeof c.maxLength === "number" && value.length > c.maxLength)
		throw new Error(`Value too long for ${label}`);
}

function brand<T extends string>(
	label: string,
	constraint: Constraint,
): BrandValidator<T> {
	return {
		assumeExists(value): T {
			assertConstraint<T>(value, label, constraint);
			return value;
		},
		isValid(value): value is T {
			try {
				assertConstraint<T>(value, label, constraint);
				return true;
			} catch {
				return false;
			}
		},
	};
}

const LONG_KEY: Constraint = {
	pattern: "^-?[0-9]+$",
	minLength: 1,
	maxLength: 25,
};
const IDENTITY_ID: Constraint = {
	pattern: "^[a-zA-Z0-9_~@.+-]+$",
	minLength: 1,
	maxLength: 256,
};

export type AuthorizationKey = SdkAuthorizationKey;
export const AuthorizationKey = brand<SdkAuthorizationKey>(
	"AuthorizationKey",
	LONG_KEY,
);
export type ElementInstanceKey = SdkElementInstanceKey;
export const ElementInstanceKey = brand<SdkElementInstanceKey>(
	"ElementInstanceKey",
	LONG_KEY,
);
export type IncidentKey = SdkIncidentKey;
export const IncidentKey = brand<SdkIncidentKey>("IncidentKey", LONG_KEY);
export type JobKey = SdkJobKey;
export const JobKey = brand<SdkJobKey>("JobKey", LONG_KEY);
export type ProcessDefinitionKey = SdkProcessDefinitionKey;
export const ProcessDefinitionKey = brand<SdkProcessDefinitionKey>(
	"ProcessDefinitionKey",
	LONG_KEY,
);
export type ProcessInstanceKey = SdkProcessInstanceKey;
export const ProcessInstanceKey = brand<SdkProcessInstanceKey>(
	"ProcessInstanceKey",
	LONG_KEY,
);
export type UserTaskKey = SdkUserTaskKey;
export const UserTaskKey = brand<SdkUserTaskKey>("UserTaskKey", LONG_KEY);

export type ClusterVariableName = SdkClusterVariableName;
export const ClusterVariableName = brand<SdkClusterVariableName>(
	"ClusterVariableName",
	IDENTITY_ID,
);
export type MappingRuleId = SdkMappingRuleId;
export const MappingRuleId = brand<SdkMappingRuleId>(
	"MappingRuleId",
	IDENTITY_ID,
);
export type RoleId = SdkRoleId;
export const RoleId = brand<SdkRoleId>("RoleId", IDENTITY_ID);
export type Username = SdkUsername;
export const Username = brand<SdkUsername>("Username", IDENTITY_ID);

export type BusinessId = SdkBusinessId;
export const BusinessId = brand<SdkBusinessId>("BusinessId", {
	minLength: 1,
	maxLength: 256,
});
export type GroupId = SdkGroupId;
export const GroupId = brand<SdkGroupId>("GroupId", {
	minLength: 1,
	maxLength: 256,
});
export type ProcessDefinitionId = SdkProcessDefinitionId;
export const ProcessDefinitionId = brand<SdkProcessDefinitionId>(
	"ProcessDefinitionId",
	{
		pattern: "^[\\p{L}_][\\p{L}\\p{N}_\\-\\.]*$",
		minLength: 1,
	},
);
export type TenantId = SdkTenantId;
export const TenantId = brand<SdkTenantId>("TenantId", {
	pattern: "^(<default>|[\\w\\.\\-]{1,31})$",
	minLength: 1,
	maxLength: 31,
});

export type ClusterVariableKindEnum = SdkClusterVariableKindEnum;
export const ClusterVariableKindEnum = {
	JSON: "JSON",
	SECRET_REFERENCE: "SECRET_REFERENCE",
} as const;
export type ClusterVariableScopeEnum = SdkClusterVariableScopeEnum;
export const ClusterVariableScopeEnum = {
	GLOBAL: "GLOBAL",
	TENANT: "TENANT",
} as const;
export type ElementInstanceStateEnum = SdkElementInstanceStateEnum;
export const ElementInstanceStateEnum = {
	ACTIVE: "ACTIVE",
	COMPLETED: "COMPLETED",
	TERMINATED: "TERMINATED",
} as const;
export type MessageSubscriptionStateEnum = SdkMessageSubscriptionStateEnum;
export const MessageSubscriptionStateEnum = {
	CORRELATED: "CORRELATED",
	CREATED: "CREATED",
	DELETED: "DELETED",
	MIGRATED: "MIGRATED",
} as const;
export type WaitStateTypeEnum = SdkWaitStateTypeEnum;
export const WaitStateTypeEnum = {
	JOB: "JOB",
	MESSAGE: "MESSAGE",
	USER_TASK: "USER_TASK",
	TIMER: "TIMER",
	SIGNAL: "SIGNAL",
	CONDITION: "CONDITION",
} as const;

/** The SDK's `ElementId`: any string (no constraint). */
export type ElementId = SdkElementId;
export const ElementId = brand<SdkElementId>("ElementId", {});
export type OwnerTypeEnum = SdkOwnerTypeEnum;
export const OwnerTypeEnum = {
	USER: "USER",
	CLIENT: "CLIENT",
	ROLE: "ROLE",
	GROUP: "GROUP",
	MAPPING_RULE: "MAPPING_RULE",
	UNSPECIFIED: "UNSPECIFIED",
} as const;
export type PermissionTypeEnum = SdkPermissionTypeEnum;
export const PermissionTypeEnum = {
	ACCESS: "ACCESS",
	ANSWER: "ANSWER",
	CANCEL_PROCESS_INSTANCE: "CANCEL_PROCESS_INSTANCE",
	CLAIM: "CLAIM",
	CLAIM_USER_TASK: "CLAIM_USER_TASK",
	COMPLETE: "COMPLETE",
	COMPLETE_USER_TASK: "COMPLETE_USER_TASK",
	CREATE: "CREATE",
	CREATE_BATCH_OPERATION_CANCEL_PROCESS_INSTANCE:
		"CREATE_BATCH_OPERATION_CANCEL_PROCESS_INSTANCE",
	CREATE_BATCH_OPERATION_DELETE_DECISION_DEFINITION:
		"CREATE_BATCH_OPERATION_DELETE_DECISION_DEFINITION",
	CREATE_BATCH_OPERATION_DELETE_DECISION_INSTANCE:
		"CREATE_BATCH_OPERATION_DELETE_DECISION_INSTANCE",
	CREATE_BATCH_OPERATION_DELETE_PROCESS_DEFINITION:
		"CREATE_BATCH_OPERATION_DELETE_PROCESS_DEFINITION",
	CREATE_BATCH_OPERATION_DELETE_PROCESS_INSTANCE:
		"CREATE_BATCH_OPERATION_DELETE_PROCESS_INSTANCE",
	CREATE_BATCH_OPERATION_MIGRATE_PROCESS_INSTANCE:
		"CREATE_BATCH_OPERATION_MIGRATE_PROCESS_INSTANCE",
	CREATE_BATCH_OPERATION_MODIFY_PROCESS_INSTANCE:
		"CREATE_BATCH_OPERATION_MODIFY_PROCESS_INSTANCE",
	CREATE_BATCH_OPERATION_RESOLVE_INCIDENT:
		"CREATE_BATCH_OPERATION_RESOLVE_INCIDENT",
	CREATE_BATCH_OPERATION_SUSPEND_PROCESS_INSTANCE:
		"CREATE_BATCH_OPERATION_SUSPEND_PROCESS_INSTANCE",
	CREATE_BATCH_OPERATION_UPDATE_JOB: "CREATE_BATCH_OPERATION_UPDATE_JOB",
	CREATE_DECISION_INSTANCE: "CREATE_DECISION_INSTANCE",
	CREATE_PROCESS_INSTANCE: "CREATE_PROCESS_INSTANCE",
	CREATE_TASK_LISTENER: "CREATE_TASK_LISTENER",
	DELETE: "DELETE",
	DELETE_DECISION_INSTANCE: "DELETE_DECISION_INSTANCE",
	DELETE_DRD: "DELETE_DRD",
	DELETE_FORM: "DELETE_FORM",
	DELETE_PROCESS: "DELETE_PROCESS",
	DELETE_PROCESS_INSTANCE: "DELETE_PROCESS_INSTANCE",
	DELETE_RESOURCE: "DELETE_RESOURCE",
	DELETE_TASK_LISTENER: "DELETE_TASK_LISTENER",
	EVALUATE: "EVALUATE",
	MODIFY_PROCESS_INSTANCE: "MODIFY_PROCESS_INSTANCE",
	PAUSE: "PAUSE",
	READ: "READ",
	READ_DECISION_DEFINITION: "READ_DECISION_DEFINITION",
	READ_DECISION_INSTANCE: "READ_DECISION_INSTANCE",
	READ_JOB_METRIC: "READ_JOB_METRIC",
	READ_PROCESS_DEFINITION: "READ_PROCESS_DEFINITION",
	READ_PROCESS_INSTANCE: "READ_PROCESS_INSTANCE",
	READ_USAGE_METRIC: "READ_USAGE_METRIC",
	READ_USER_TASK: "READ_USER_TASK",
	READ_TASK_LISTENER: "READ_TASK_LISTENER",
	RESTORE: "RESTORE",
	REVEAL: "REVEAL",
	SUSPEND_PROCESS_DEFINITION: "SUSPEND_PROCESS_DEFINITION",
	SUSPEND_PROCESS_INSTANCE: "SUSPEND_PROCESS_INSTANCE",
	UPDATE: "UPDATE",
	UPDATE_PROCESS_INSTANCE: "UPDATE_PROCESS_INSTANCE",
	UPDATE_USER_TASK: "UPDATE_USER_TASK",
	UPDATE_TASK_LISTENER: "UPDATE_TASK_LISTENER",
} as const;
export type ResourceTypeEnum = SdkResourceTypeEnum;
export const ResourceTypeEnum = {
	AUDIT_LOG: "AUDIT_LOG",
	AUTHORIZATION: "AUTHORIZATION",
	BACKUP: "BACKUP",
	BATCH: "BATCH",
	CLUSTER_VARIABLE: "CLUSTER_VARIABLE",
	COMPONENT: "COMPONENT",
	DECISION_DEFINITION: "DECISION_DEFINITION",
	DECISION_REQUIREMENTS_DEFINITION: "DECISION_REQUIREMENTS_DEFINITION",
	DOCUMENT: "DOCUMENT",
	EXPORTER: "EXPORTER",
	EXPRESSION: "EXPRESSION",
	GLOBAL_LISTENER: "GLOBAL_LISTENER",
	GROUP: "GROUP",
	MAPPING_RULE: "MAPPING_RULE",
	MESSAGE: "MESSAGE",
	PROBE: "PROBE",
	PROCESS_DEFINITION: "PROCESS_DEFINITION",
	RESOURCE: "RESOURCE",
	ROLE: "ROLE",
	SECRET: "SECRET",
	SYSTEM: "SYSTEM",
	TENANT: "TENANT",
	USER: "USER",
	USER_TASK: "USER_TASK",
} as const;
