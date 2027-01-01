/**
 * Process definition services: list, get, get XML.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { clientCall } from "../core/index.ts";
import { callOperation } from "./operations.ts";
import {
	type SearchProcessDefinitionsInput,
	searchProcessDefinitions,
	searchProcessDefinitionsRequest,
} from "./search.ts";

type ProcessDefinition = Awaited<
	ReturnType<CamundaClient["getProcessDefinition"]>
>;

/**
 * `list process-definition` takes the same filters as `search
 * process-definition`. It keeps the server's order (no sort), unless
 * `newest` is set: then it lists newest first, like `search
 * process-definition`. It lists only the latest version of each process
 * definition, unless `allVersions` is set or `version` or `key` names one.
 */
export interface ListProcessDefinitionsInput
	extends Omit<SearchProcessDefinitionsInput, "serverOrder" | "latestVersion"> {
	/** Newest first (by version, then key), so a limit keeps the newest. */
	newest?: boolean;
	/** Every version, not only the latest one. */
	allVersions?: boolean;
}

/** Whether `listProcessDefinitions` keeps only the latest versions. */
export function listsLatestVersions(
	input: ListProcessDefinitionsInput,
): boolean {
	return !input.allVersions && input.version === undefined && !input.key;
}

function toSearchInput<T extends ListProcessDefinitionsInput>(input: T) {
	const { newest, allVersions: _, ...rest } = input;
	return {
		...rest,
		serverOrder: !newest,
		latestVersion: listsLatestVersions(input),
	};
}

/** The search request `listProcessDefinitions` sends. */
export function listProcessDefinitionsRequest(
	input: ListProcessDefinitionsInput,
	tenantId: string | undefined,
) {
	return searchProcessDefinitionsRequest(toSearchInput(input), tenantId);
}

export async function listProcessDefinitions(
	input: ListProcessDefinitionsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ProcessDefinition[] }> {
	return searchProcessDefinitions(toSearchInput(input), ctx);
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
