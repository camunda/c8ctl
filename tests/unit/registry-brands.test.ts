/**
 * Drift guard for the registry's local brand validators and enums (#1627).
 *
 * `src/core/brands.ts` copies the SDK's validators so the
 * registry does not load the SDK on every run. Each copy must accept and
 * reject exactly what the SDK does, with the same message, and each enum
 * must equal the SDK's.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	AuthorizationKey,
	BusinessId,
	ClusterVariableKindEnum,
	ClusterVariableName,
	ClusterVariableScopeEnum,
	ElementId,
	ElementInstanceKey,
	ElementInstanceStateEnum,
	GroupId,
	IncidentKey,
	JobKey,
	MappingRuleId,
	MessageSubscriptionStateEnum,
	OwnerTypeEnum,
	PermissionTypeEnum,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ProcessInstanceKey,
	ResourceTypeEnum,
	RoleId,
	TenantId,
	Username,
	UserTaskKey,
	WaitStateTypeEnum,
} from "@camunda8/orchestration-cluster-api";
import {
	AuthorizationKey as localAuthorizationKey,
	BusinessId as localBusinessId,
	ClusterVariableKindEnum as localClusterVariableKindEnum,
	ClusterVariableName as localClusterVariableName,
	ClusterVariableScopeEnum as localClusterVariableScopeEnum,
	ElementId as localElementId,
	ElementInstanceKey as localElementInstanceKey,
	ElementInstanceStateEnum as localElementInstanceStateEnum,
	GroupId as localGroupId,
	IncidentKey as localIncidentKey,
	JobKey as localJobKey,
	MappingRuleId as localMappingRuleId,
	MessageSubscriptionStateEnum as localMessageSubscriptionStateEnum,
	OwnerTypeEnum as localOwnerTypeEnum,
	PermissionTypeEnum as localPermissionTypeEnum,
	ProcessDefinitionId as localProcessDefinitionId,
	ProcessDefinitionKey as localProcessDefinitionKey,
	ProcessInstanceKey as localProcessInstanceKey,
	ResourceTypeEnum as localResourceTypeEnum,
	RoleId as localRoleId,
	TenantId as localTenantId,
	Username as localUsername,
	UserTaskKey as localUserTaskKey,
	WaitStateTypeEnum as localWaitStateTypeEnum,
} from "../../src/core/brands.ts";

// from "../../src/core/brands.ts";

const SAMPLES = [
	"",
	"0",
	"123",
	"-42",
	"2251799813685249",
	"1".repeat(25),
	"1".repeat(26),
	"12a",
	" 12",
	"abc",
	"demo-user",
	"user@example.com",
	"a~b+c.d_e-f",
	"with space",
	"<default>",
	"tenant_1.x-y",
	"t".repeat(31),
	"t".repeat(32),
	"_process",
	"Prozeß-1.2",
	"1process",
	"x".repeat(256),
	"x".repeat(257),
	"ünïcödé",
	"slash/inside",
];

function outcome(fn: (value: string) => unknown, value: string): string {
	try {
		return `ok:${String(fn(value))}`;
	} catch (error) {
		return `error:${error instanceof Error ? error.message : String(error)}`;
	}
}

const BRANDS = [
	["AuthorizationKey", localAuthorizationKey, AuthorizationKey],
	["BusinessId", localBusinessId, BusinessId],
	["ClusterVariableName", localClusterVariableName, ClusterVariableName],
	["ElementId", localElementId, ElementId],
	["ElementInstanceKey", localElementInstanceKey, ElementInstanceKey],
	["GroupId", localGroupId, GroupId],
	["IncidentKey", localIncidentKey, IncidentKey],
	["JobKey", localJobKey, JobKey],
	["MappingRuleId", localMappingRuleId, MappingRuleId],
	["ProcessDefinitionId", localProcessDefinitionId, ProcessDefinitionId],
	["ProcessDefinitionKey", localProcessDefinitionKey, ProcessDefinitionKey],
	["ProcessInstanceKey", localProcessInstanceKey, ProcessInstanceKey],
	["RoleId", localRoleId, RoleId],
	["TenantId", localTenantId, TenantId],
	["UserTaskKey", localUserTaskKey, UserTaskKey],
	["Username", localUsername, Username],
] as const;

const ENUMS = [
	[
		"ClusterVariableKindEnum",
		localClusterVariableKindEnum,
		ClusterVariableKindEnum,
	],
	[
		"ClusterVariableScopeEnum",
		localClusterVariableScopeEnum,
		ClusterVariableScopeEnum,
	],
	[
		"ElementInstanceStateEnum",
		localElementInstanceStateEnum,
		ElementInstanceStateEnum,
	],
	[
		"MessageSubscriptionStateEnum",
		localMessageSubscriptionStateEnum,
		MessageSubscriptionStateEnum,
	],
	["OwnerTypeEnum", localOwnerTypeEnum, OwnerTypeEnum],
	["PermissionTypeEnum", localPermissionTypeEnum, PermissionTypeEnum],
	["ResourceTypeEnum", localResourceTypeEnum, ResourceTypeEnum],
	["WaitStateTypeEnum", localWaitStateTypeEnum, WaitStateTypeEnum],
] as const;

describe("registry brands match the SDK", () => {
	for (const [name, mine, theirs] of BRANDS) {
		test(name, () => {
			for (const value of SAMPLES) {
				assert.strictEqual(
					outcome(mine.assumeExists, value),
					outcome(theirs.assumeExists, value),
					`${name}.assumeExists(${JSON.stringify(value)})`,
				);
				assert.strictEqual(
					mine.isValid(value),
					theirs.isValid(value),
					`${name}.isValid(${JSON.stringify(value)})`,
				);
			}
		});
	}
	for (const [name, mine, theirs] of ENUMS) {
		test(name, () => {
			assert.deepStrictEqual({ ...mine }, { ...theirs });
		});
	}
});
