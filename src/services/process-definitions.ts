/**
 * Process definition services: list, get, get XML.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
} from "../core/index.ts";
import { matchesCaseInsensitive } from "../utils/index.ts";
import { callOperation } from "./operations.ts";

/** Page size when c8ctl filters case-insensitively itself. */
const CI_PAGE_SIZE = 1000;

type ProcessDefinition = Awaited<
	ReturnType<CamundaClient["getProcessDefinition"]>
>;

export interface ListProcessDefinitionsInput {
	/** Process definition ID (BPMN process ID). */
	processDefinitionId?: string;
	name?: string;
	/** Process definition key. */
	key?: string;
	/** Process definition ID, case-insensitive. */
	iid?: string;
	/** Name, case-insensitive. */
	iname?: string;
	/** Maximum number of process definitions. Default: all. */
	limit?: number;
}

/** The search request `listProcessDefinitions` sends. */
export function listProcessDefinitionsRequest(
	input: ListProcessDefinitionsInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.processDefinitionId) {
		filter.processDefinitionId = input.processDefinitionId;
	}
	if (input.name) filter.name = input.name;
	if (input.key) filter.processDefinitionKey = input.key;
	return {
		operation: "searchProcessDefinitions" as const,
		body: { filter },
	};
}

export async function listProcessDefinitions(
	input: ListProcessDefinitionsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ProcessDefinition[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = listProcessDefinitionsRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const caseInsensitive = !!(input.iid || input.iname);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchProcessDefinitions(filter, options),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				// If c8ctl filters the items itself, fetch all and limit the matches.
				caseInsensitive ? undefined : input.limit,
				signal,
			),
		ctx,
	);
	if (!caseInsensitive) return { items };
	const matches = items.filter(
		(pd) =>
			(!input.iid ||
				matchesCaseInsensitive(pd.processDefinitionId, input.iid)) &&
			(!input.iname || matchesCaseInsensitive(pd.name, input.iname)),
	);
	return { items: matches.slice(0, input.limit) };
}

export interface ProcessDefinitionKeyInput {
	processDefinitionKey: string;
}

export function getProcessDefinitionRequest(input: ProcessDefinitionKeyInput) {
	return clientCall(
		"getProcessDefinition",
		{ processDefinitionKey: input.processDefinitionKey },
		{ waitUpToMs: 0 },
	);
}

export async function getProcessDefinition(
	input: ProcessDefinitionKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<ProcessDefinition> {
	return callOperation(
		{
			...input,
			operation: "getProcessDefinition",
			input: { processDefinitionKey: input.processDefinitionKey },
		},
		ctx,
	);
}

export function getProcessDefinitionXmlRequest(
	input: ProcessDefinitionKeyInput,
) {
	return clientCall(
		"getProcessDefinitionXml",
		{ processDefinitionKey: input.processDefinitionKey },
		{ waitUpToMs: 0 },
	);
}

/** The BPMN XML of a process definition. */
export async function getProcessDefinitionXml(
	input: ProcessDefinitionKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<string> {
	return callOperation(
		{
			...input,
			operation: "getProcessDefinitionXml",
			input: { processDefinitionKey: input.processDefinitionKey },
		},
		ctx,
	);
}
