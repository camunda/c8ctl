// SDK brands, enums and types that command code needs. Commands must not
// import the SDK packages directly (biome `noRestrictedImports` override on
// `src/commands/**`), so they get these through the services barrel.
export type {
	FormResult,
	ProcessInstanceModificationInstruction,
	suspendProcessDefinitionsInput,
} from "@camunda8/orchestration-cluster-api";
// The values are core's local copies (`core/brands.ts`, checked against the
// SDK by `tests/unit/registry-brands.test.ts`), so loading the services layer
// does not evaluate the SDK.
export {
	ClusterVariableKindEnum,
	ClusterVariableScopeEnum,
	OwnerTypeEnum,
	PermissionTypeEnum,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ResourceTypeEnum,
	TenantId,
} from "../core/index.ts";
