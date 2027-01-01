/**
 * Process instance services: list, get, create, await, cancel, suspend,
 * resume, migrate, modify.
 */

import type {
	CamundaClient,
	MigrateProcessInstanceMappingInstruction,
	ProcessInstanceModificationActivateInstruction,
	ProcessInstanceModificationMoveBatchOperationInstruction,
	ProcessInstanceModificationMoveInstruction,
	ProcessInstanceModificationTerminateInstruction,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	BusinessId,
	brandInput,
	C8ctlError,
	callCluster,
	clientCall,
	connect,
	ElementId,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ProcessInstanceKey,
	sendClientCall,
	TenantId,
} from "../core/index.ts";
import { stateOrDefault } from "../utils/index.ts";
import { callOperation } from "./operations.ts";
import {
	type SearchProcessInstancesInput,
	searchProcessInstances,
	searchProcessInstancesRequest,
} from "./search.ts";

type ProcessInstance = Awaited<ReturnType<CamundaClient["getProcessInstance"]>>;
type Variable = Awaited<
	ReturnType<CamundaClient["searchVariables"]>
>["items"][number];
type CreatedProcessInstance = Awaited<
	ReturnType<CamundaClient["createProcessInstance"]>
>;

const CONSISTENCY = { consistency: { waitUpToMs: 0 } };

// ─── list ────────────────────────────────────────────────────────────────────

/**
 * `list process-instance` takes the same filters as `search
 * process-instance`, with a default state.
 */
export interface ListProcessInstancesInput extends SearchProcessInstancesInput {
	/** Instance state. Default: `ACTIVE`; `any` removes the state filter. */
	state?: string;
}

/** The state `listProcessInstances` keeps when the input names none. */
export const DEFAULT_PROCESS_INSTANCE_STATE = "ACTIVE";

/** By default, only ACTIVE instances; `any` removes the state filter. */
function withDefaultState(
	input: ListProcessInstancesInput,
): SearchProcessInstancesInput {
	return {
		...input,
		state: stateOrDefault(input.state, DEFAULT_PROCESS_INSTANCE_STATE),
	};
}

/** The search request `listProcessInstances` sends. */
export function listProcessInstancesRequest(
	input: ListProcessInstancesInput,
	tenantId: string | undefined,
) {
	return searchProcessInstancesRequest(withDefaultState(input), tenantId);
}

export async function listProcessInstances(
	input: ListProcessInstancesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ProcessInstance[] }> {
	return searchProcessInstances({ ...input, ...withDefaultState(input) }, ctx);
}

// ─── get ─────────────────────────────────────────────────────────────────────

export interface ProcessInstanceKeyInput {
	processInstanceKey: string;
}

export interface GetProcessInstanceInput extends ProcessInstanceKeyInput {
	/** Add the instance's variables (values not truncated). */
	includeVariables?: boolean;
}

export function getProcessInstanceRequest(input: ProcessInstanceKeyInput) {
	return clientCall(
		"getProcessInstance",
		{ processInstanceKey: input.processInstanceKey },
		CONSISTENCY.consistency,
	);
}

export async function getProcessInstance(
	input: GetProcessInstanceInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<ProcessInstance & { variables?: Variable[] }> {
	const { client } = await connect(input.target, ctx);
	const processInstanceKey = input.processInstanceKey;
	const result = await sendClientCall(
		client,
		getProcessInstanceRequest(input),
		ctx,
	);
	if (!input.includeVariables) return result;

	const filter = {
		processInstanceKey: brandInput(
			"processInstanceKey",
			processInstanceKey,
			ProcessInstanceKey.assumeExists,
		),
	};
	const variables = await callCluster(
		() =>
			client.searchVariables({ filter, truncateValues: false }, CONSISTENCY),
		ctx,
	);
	return { ...result, variables: variables.items || [] };
}

// ─── create / await ──────────────────────────────────────────────────────────

export interface CreateProcessInstanceInput {
	/** The process to start, by ID. Give this or `processDefinitionKey`. */
	processDefinitionId?: string;
	/** The exact deployed process definition to start. */
	processDefinitionKey?: string;
	/** Process definition version (with `processDefinitionId`). Default: the latest. */
	version?: number;
	/** Start at these elements instead of the start event. */
	startInstructions?: { elementId: string }[];
	/** E.g. terminate the instance after an element completed. */
	runtimeInstructions?: {
		type: "TERMINATE_PROCESS_INSTANCE";
		afterElementId: string;
	}[];
	variables?: Record<string, unknown>;
	businessId?: string;
	/** Wait for the instance to complete and return its variables. */
	awaitCompletion?: boolean;
	/** Timeout in milliseconds when awaiting completion. */
	requestTimeout?: number;
}

export type AwaitProcessInstanceInput = Omit<
	CreateProcessInstanceInput,
	"awaitCompletion"
>;

/** The request `createProcessInstance` sends. */
export function createProcessInstanceRequest(
	input: CreateProcessInstanceInput,
	tenantId: string | undefined,
) {
	if (
		(input.processDefinitionId === undefined) ===
		(input.processDefinitionKey === undefined)
	) {
		throw new C8ctlError(
			"invalid-input",
			"Give either processDefinitionId or processDefinitionKey.",
			{ field: "processDefinitionId" },
		);
	}
	const definition =
		input.processDefinitionKey !== undefined
			? {
					processDefinitionKey: brandInput(
						"processDefinitionKey",
						input.processDefinitionKey,
						ProcessDefinitionKey.assumeExists,
					),
				}
			: {
					processDefinitionId: brandInput(
						"processDefinitionId",
						input.processDefinitionId ?? "",
						ProcessDefinitionId.assumeExists,
					),
				};
	return clientCall("createProcessInstance", {
		...definition,
		...(input.startInstructions && {
			startInstructions: input.startInstructions.map(({ elementId }) => ({
				elementId: ElementId.assumeExists(elementId),
			})),
		}),
		...(input.runtimeInstructions && {
			runtimeInstructions: input.runtimeInstructions.map((instruction) => ({
				type: instruction.type,
				afterElementId: ElementId.assumeExists(instruction.afterElementId),
			})),
		}),
		...(tenantId !== undefined && {
			tenantId: brandInput("tenantId", tenantId, TenantId.assumeExists),
		}),
		...(input.version !== undefined && {
			processDefinitionVersion: input.version,
		}),
		...(input.variables !== undefined && { variables: input.variables }),
		...(input.businessId !== undefined && {
			businessId: brandInput(
				"businessId",
				input.businessId,
				BusinessId.assumeExists,
			),
		}),
		...(input.awaitCompletion && { awaitCompletion: true }),
		...(input.requestTimeout !== undefined && {
			requestTimeout: input.requestTimeout,
		}),
	});
}

export function awaitProcessInstanceRequest(
	input: AwaitProcessInstanceInput,
	tenantId: string | undefined,
) {
	return createProcessInstanceRequest(
		{ ...input, awaitCompletion: true },
		tenantId,
	);
}

export async function createProcessInstance(
	input: CreateProcessInstanceInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<CreatedProcessInstance> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	return sendClientCall(
		client,
		createProcessInstanceRequest(input, tenantId),
		ctx,
	);
}

/** Create a process instance and wait for it to complete. */
export async function awaitProcessInstance(
	input: AwaitProcessInstanceInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<CreatedProcessInstance> {
	return createProcessInstance({ ...input, awaitCompletion: true }, ctx);
}

// ─── cancel / suspend / resume ───────────────────────────────────────────────

/** Alias of the generated `cancelProcessInstance` operation (`callOperation`). */
export async function cancelProcessInstance(
	input: ProcessInstanceKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	await callOperation(
		{
			...input,
			operation: "cancelProcessInstance",
			input: {
				processInstanceKey: input.processInstanceKey,
			},
		},
		ctx,
	);
	return { processInstanceKey: input.processInstanceKey };
}

/** Alias of the generated `suspendProcessInstance` operation (`callOperation`). */
export async function suspendProcessInstance(
	input: ProcessInstanceKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	await callOperation(
		{
			...input,
			operation: "suspendProcessInstance",
			input: {
				processInstanceKey: input.processInstanceKey,
			},
		},
		ctx,
	);
	return { processInstanceKey: input.processInstanceKey };
}

/** Alias of the generated `resumeProcessInstance` operation (`callOperation`). */
export async function resumeProcessInstance(
	input: ProcessInstanceKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	await callOperation(
		{
			...input,
			operation: "resumeProcessInstance",
			input: {
				processInstanceKey: input.processInstanceKey,
			},
		},
		ctx,
	);
	return { processInstanceKey: input.processInstanceKey };
}

function definitionKeyOf(input: { processDefinitionKey: string }) {
	return brandInput(
		"processDefinitionKey",
		input.processDefinitionKey,
		ProcessDefinitionKey.assumeExists,
	);
}

// ─── migrate ─────────────────────────────────────────────────────────────────

/** Map each active source element to its counterpart in the target. */
export interface MigrationPlanInput {
	targetProcessDefinitionKey: string;
	mappingInstructions: MigrateProcessInstanceMappingInstruction[];
}

export interface MigrateProcessInstanceInput
	extends ProcessInstanceKeyInput,
		MigrationPlanInput {}

/** Migrate every active instance of a source process definition. */
export interface MigrateProcessInstancesInput extends MigrationPlanInput {
	processDefinitionKey: string;
}

function migrationPlanOf(input: MigrationPlanInput) {
	return {
		targetProcessDefinitionKey: brandInput(
			"targetProcessDefinitionKey",
			input.targetProcessDefinitionKey,
			ProcessDefinitionKey.assumeExists,
		),
		mappingInstructions: input.mappingInstructions,
	};
}

export function migrateProcessInstanceRequest(
	input: MigrateProcessInstanceInput,
) {
	return clientCall("migrateProcessInstance", {
		processInstanceKey: input.processInstanceKey,
		...migrationPlanOf(input),
	});
}

export async function migrateProcessInstance(
	input: MigrateProcessInstanceInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string; targetProcessDefinitionKey: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, migrateProcessInstanceRequest(input), ctx);
	return {
		processInstanceKey: input.processInstanceKey,
		targetProcessDefinitionKey: input.targetProcessDefinitionKey,
	};
}

export function migrateProcessInstancesRequest(
	input: MigrateProcessInstancesInput,
) {
	return clientCall("migrateProcessInstancesBatchOperation", {
		filter: { processDefinitionKey: definitionKeyOf(input) },
		migrationPlan: migrationPlanOf(input),
	});
}

/** Start a batch operation that migrates the instances. */
export async function migrateProcessInstances(
	input: MigrateProcessInstancesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ batchOperationKey: string }> {
	const { client } = await connect(input.target, ctx);
	const result = await sendClientCall(
		client,
		migrateProcessInstancesRequest(input),
		ctx,
	);
	return { batchOperationKey: result.batchOperationKey };
}

// ─── modify ──────────────────────────────────────────────────────────────────

export interface ModifyProcessInstanceInput extends ProcessInstanceKeyInput {
	activateInstructions?: ProcessInstanceModificationActivateInstruction[];
	moveInstructions?: ProcessInstanceModificationMoveInstruction[];
	terminateInstructions?: ProcessInstanceModificationTerminateInstruction[];
	/** Positive integer that marks the resulting events. */
	operationReference?: number;
}

/** Move tokens in every active instance of a process definition. */
export interface ModifyProcessInstancesInput {
	processDefinitionKey: string;
	moveInstructions: ProcessInstanceModificationMoveBatchOperationInstruction[];
	/** Positive integer that marks the resulting events. */
	operationReference?: number;
}

export function modifyProcessInstanceRequest(
	input: ModifyProcessInstanceInput,
) {
	const activate = input.activateInstructions ?? [];
	const move = input.moveInstructions ?? [];
	const terminate = input.terminateInstructions ?? [];
	return clientCall("modifyProcessInstance", {
		processInstanceKey: input.processInstanceKey,
		...(activate.length > 0 && { activateInstructions: activate }),
		...(move.length > 0 && { moveInstructions: move }),
		...(terminate.length > 0 && { terminateInstructions: terminate }),
		...(input.operationReference !== undefined && {
			operationReference: input.operationReference,
		}),
	});
}

export async function modifyProcessInstance(
	input: ModifyProcessInstanceInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, modifyProcessInstanceRequest(input), ctx);
	return { processInstanceKey: input.processInstanceKey };
}

export function modifyProcessInstancesRequest(
	input: ModifyProcessInstancesInput,
) {
	return clientCall("modifyProcessInstancesBatchOperation", {
		filter: { processDefinitionKey: definitionKeyOf(input) },
		moveInstructions: input.moveInstructions,
		...(input.operationReference !== undefined && {
			operationReference: input.operationReference,
		}),
	});
}

/** Start a batch operation that modifies the instances. */
export async function modifyProcessInstances(
	input: ModifyProcessInstancesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ batchOperationKey: string }> {
	const { client } = await connect(input.target, ctx);
	const result = await sendClientCall(
		client,
		modifyProcessInstancesRequest(input),
		ctx,
	);
	return { batchOperationKey: result.batchOperationKey };
}
