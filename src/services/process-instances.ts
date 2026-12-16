/**
 * Process instance services: list, get, create, await, cancel, suspend,
 * resume, migrate, modify.
 */

import {
	BusinessId,
	type CamundaClient,
	ElementId,
	type MigrateProcessInstanceMappingInstruction,
	ProcessDefinitionId,
	ProcessDefinitionKey,
	ProcessInstanceKey,
	type ProcessInstanceModificationActivateInstruction,
	type ProcessInstanceModificationMoveBatchOperationInstruction,
	type ProcessInstanceModificationMoveInstruction,
	type ProcessInstanceModificationTerminateInstruction,
	TenantId,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	C8ctlError,
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
	sendClientCall,
} from "../core/index.ts";
import {
	betweenFilterEntry,
	matchesCaseInsensitive,
} from "../utils/index.ts";

/** Page size when c8ctl filters case-insensitively itself. */
const CI_PAGE_SIZE = 1000;

type ProcessInstance = Awaited<ReturnType<CamundaClient["getProcessInstance"]>>;
type Variable = Awaited<
	ReturnType<CamundaClient["searchVariables"]>
>["items"][number];
type CreatedProcessInstance = Awaited<
	ReturnType<CamundaClient["createProcessInstance"]>
>;

const CONSISTENCY = { consistency: { waitUpToMs: 0 } };

// ─── list ────────────────────────────────────────────────────────────────────

export interface ListProcessInstancesInput {
	processDefinitionId?: string;
	businessId?: string;
	processDefinitionKey?: string;
	/** Process instance key. */
	key?: string;
	parentProcessInstanceKey?: string;
	/** Process definition ID, case-insensitive. */
	iid?: string;
	/** Process definition version. */
	version?: number;
	/** Instance state. Default: `ACTIVE`, unless `all` is set. */
	state?: string;
	/** Include instances in every state (no default state filter). */
	all?: boolean;
	/** Date range `<from>..<to>`, e.g. `2024-01-01..2024-01-31` or `2024-01-01..`. */
	between?: string;
	/** Date field `between` filters on. Default: `startDate`. */
	dateField?: string;
	/** Maximum number of process instances. Default: all. */
	limit?: number;
}

/** The search request `listProcessInstances` sends. */
export function listProcessInstancesRequest(
	input: ListProcessInstancesInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.processDefinitionId) {
		filter.processDefinitionId = input.processDefinitionId;
	}
	if (input.businessId) filter.businessId = input.businessId;
	if (input.processDefinitionKey) {
		filter.processDefinitionKey = input.processDefinitionKey;
	}
	if (input.key) filter.processInstanceKey = input.key;
	if (input.parentProcessInstanceKey) {
		filter.parentProcessInstanceKey = input.parentProcessInstanceKey;
	}
	if (input.version !== undefined && !Number.isNaN(input.version)) {
		filter.processDefinitionVersion = input.version;
	}
	if (input.state) {
		filter.state = input.state;
	} else if (!input.all) {
		filter.state = "ACTIVE";
	}
	const between = betweenFilterEntry({
		between: input.between,
		dateField: input.dateField,
		defaultField: "startDate",
	});
	if (between) filter[between.field] = between.filter;
	return {
		operation: "searchProcessInstances" as const,
		body: { filter },
	};
}

export async function listProcessInstances(
	input: ListProcessInstancesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ProcessInstance[] }> {
	const { client, defaultTenantId } = connect(input.target, ctx);
	const { body } = listProcessInstancesRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const caseInsensitive = !!input.iid;
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchProcessInstances(filter, options),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				// If c8ctl filters the items itself, fetch all and limit the matches.
				caseInsensitive ? undefined : input.limit,
				signal,
			),
		ctx,
	);
	if (!input.iid) return { items };
	const iid = input.iid;
	const matches = items.filter((pi) =>
		matchesCaseInsensitive(pi.processDefinitionId, iid),
	);
	return { items: matches.slice(0, input.limit) };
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
	const { client } = connect(input.target, ctx);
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
	const { client, defaultTenantId } = connect(input.target, ctx);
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

export function cancelProcessInstanceRequest(input: ProcessInstanceKeyInput) {
	return clientCall("cancelProcessInstance", {
		processInstanceKey: input.processInstanceKey,
	});
}

export async function cancelProcessInstance(
	input: ProcessInstanceKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, cancelProcessInstanceRequest(input), ctx);
	return { processInstanceKey: input.processInstanceKey };
}

export function suspendProcessInstanceRequest(input: ProcessInstanceKeyInput) {
	return clientCall("suspendProcessInstance", {
		processInstanceKey: input.processInstanceKey,
	});
}

export async function suspendProcessInstance(
	input: ProcessInstanceKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, suspendProcessInstanceRequest(input), ctx);
	return { processInstanceKey: input.processInstanceKey };
}

export function resumeProcessInstanceRequest(input: ProcessInstanceKeyInput) {
	return clientCall("resumeProcessInstance", {
		processInstanceKey: input.processInstanceKey,
	});
}

export async function resumeProcessInstance(
	input: ProcessInstanceKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ processInstanceKey: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, resumeProcessInstanceRequest(input), ctx);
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
	const { client } = connect(input.target, ctx);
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
	const { client } = connect(input.target, ctx);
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
	const { client } = connect(input.target, ctx);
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
	const { client } = connect(input.target, ctx);
	const result = await sendClientCall(
		client,
		modifyProcessInstancesRequest(input),
		ctx,
	);
	return { batchOperationKey: result.batchOperationKey };
}
