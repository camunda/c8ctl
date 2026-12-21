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
	ClusterVariableName as SdkClusterVariableName,
	ElementInstanceKey as SdkElementInstanceKey,
	GroupId as SdkGroupId,
	IncidentKey as SdkIncidentKey,
	JobKey as SdkJobKey,
	MappingRuleId as SdkMappingRuleId,
	ProcessDefinitionId as SdkProcessDefinitionId,
	ProcessDefinitionKey as SdkProcessDefinitionKey,
	ProcessInstanceKey as SdkProcessInstanceKey,
	RoleId as SdkRoleId,
	TenantId as SdkTenantId,
	Username as SdkUsername,
	UserTaskKey as SdkUserTaskKey,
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

export const AuthorizationKey = brand<SdkAuthorizationKey>(
	"AuthorizationKey",
	LONG_KEY,
);
export const ElementInstanceKey = brand<SdkElementInstanceKey>(
	"ElementInstanceKey",
	LONG_KEY,
);
export const IncidentKey = brand<SdkIncidentKey>("IncidentKey", LONG_KEY);
export const JobKey = brand<SdkJobKey>("JobKey", LONG_KEY);
export const ProcessDefinitionKey = brand<SdkProcessDefinitionKey>(
	"ProcessDefinitionKey",
	LONG_KEY,
);
export const ProcessInstanceKey = brand<SdkProcessInstanceKey>(
	"ProcessInstanceKey",
	LONG_KEY,
);
export const UserTaskKey = brand<SdkUserTaskKey>("UserTaskKey", LONG_KEY);

export const ClusterVariableName = brand<SdkClusterVariableName>(
	"ClusterVariableName",
	IDENTITY_ID,
);
export const MappingRuleId = brand<SdkMappingRuleId>(
	"MappingRuleId",
	IDENTITY_ID,
);
export const RoleId = brand<SdkRoleId>("RoleId", IDENTITY_ID);
export const Username = brand<SdkUsername>("Username", IDENTITY_ID);

export const BusinessId = brand<SdkBusinessId>("BusinessId", {
	minLength: 1,
	maxLength: 256,
});
export const GroupId = brand<SdkGroupId>("GroupId", {
	minLength: 1,
	maxLength: 256,
});
export const ProcessDefinitionId = brand<SdkProcessDefinitionId>(
	"ProcessDefinitionId",
	{
		pattern: "^[\\p{L}_][\\p{L}\\p{N}_\\-\\.]*$",
		minLength: 1,
	},
);
export const TenantId = brand<SdkTenantId>("TenantId", {
	pattern: "^(<default>|[\\w\\.\\-]{1,31})$",
	minLength: 1,
	maxLength: 31,
});

export const ClusterVariableKindEnum = {
	JSON: "JSON",
	SECRET_REFERENCE: "SECRET_REFERENCE",
} as const;
export const ClusterVariableScopeEnum = {
	GLOBAL: "GLOBAL",
	TENANT: "TENANT",
} as const;
export const ElementInstanceStateEnum = {
	ACTIVE: "ACTIVE",
	COMPLETED: "COMPLETED",
	TERMINATED: "TERMINATED",
} as const;
export const MessageSubscriptionStateEnum = {
	CORRELATED: "CORRELATED",
	CREATED: "CREATED",
	DELETED: "DELETED",
	MIGRATED: "MIGRATED",
} as const;
export const WaitStateTypeEnum = {
	JOB: "JOB",
	MESSAGE: "MESSAGE",
	USER_TASK: "USER_TASK",
	TIMER: "TIMER",
	SIGNAL: "SIGNAL",
	CONDITION: "CONDITION",
} as const;
