/**
 * Identity mapping rule services: list, search, get, create, delete.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
	MappingRuleId,
	sendClientCall,
} from "../core/index.ts";
import { requireInput, searchBodyOf } from "./identity-common.ts";
import { callOperation } from "./operations.ts";

type MappingRule = Awaited<
	ReturnType<CamundaClient["searchMappingRule"]>
>["items"][number];

export interface ListMappingRulesInput {
	/** Maximum number of mapping rules. Default: all. */
	limit?: number;
}

export function listMappingRulesRequest() {
	return { operation: "searchMappingRule" as const, body: {} };
}

export async function listMappingRules(
	input: ListMappingRulesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: MappingRule[] }> {
	const { client } = await connect(input.target, ctx);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchMappingRule(filter, options),
				{},
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface SearchMappingRulesInput {
	mappingRuleId?: string;
	name?: string;
	claimName?: string;
	claimValue?: string;
	/** Maximum number of mapping rules. Default: all. */
	limit?: number;
}

export function searchMappingRulesRequest(input: SearchMappingRulesInput) {
	const filter: Record<string, unknown> = {};
	if (input.mappingRuleId) filter.mappingRuleId = input.mappingRuleId;
	if (input.name) filter.name = input.name;
	if (input.claimName) filter.claimName = input.claimName;
	if (input.claimValue) filter.claimValue = input.claimValue;
	return {
		operation: "searchMappingRule" as const,
		body: searchBodyOf(filter),
	};
}

export async function searchMappingRules(
	input: SearchMappingRulesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: MappingRule[] }> {
	const { client } = await connect(input.target, ctx);
	const { body } = searchMappingRulesRequest(input);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchMappingRule(filter, options),
				body,
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface MappingRuleIdInput {
	mappingRuleId: string;
}

/** Alias of the generated `getMappingRule` operation (`callOperation`). */
export async function getMappingRule(
	input: MappingRuleIdInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	return callOperation(
		{
			...input,
			operation: "getMappingRule",
			input: {
				mappingRuleId: brandInput(
					"mappingRuleId",
					input.mappingRuleId,
					MappingRuleId.assumeExists,
				),
			},
		},
		ctx,
	);
}

export interface CreateMappingRuleInput {
	mappingRuleId: string;
	name: string;
	claimName: string;
	claimValue: string;
}

export function createMappingRuleRequest(input: CreateMappingRuleInput) {
	requireInput(input.mappingRuleId, "mappingRuleId");
	requireInput(input.name, "name");
	requireInput(input.claimName, "claimName");
	requireInput(input.claimValue, "claimValue");
	return clientCall("createMappingRule", {
		mappingRuleId: brandInput(
			"mappingRuleId",
			input.mappingRuleId,
			MappingRuleId.assumeExists,
		),
		name: input.name,
		claimName: input.claimName,
		claimValue: input.claimValue,
	});
}

export async function createMappingRule(
	input: CreateMappingRuleInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ mappingRuleId: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, createMappingRuleRequest(input), ctx);
	return { mappingRuleId: input.mappingRuleId };
}

/** Alias of the generated `deleteMappingRule` operation (`callOperation`). */
export async function deleteMappingRule(
	input: MappingRuleIdInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ mappingRuleId: string }> {
	await callOperation(
		{
			...input,
			operation: "deleteMappingRule",
			input: {
				mappingRuleId: brandInput(
					"mappingRuleId",
					input.mappingRuleId,
					MappingRuleId.assumeExists,
				),
			},
		},
		ctx,
	);
	return { mappingRuleId: input.mappingRuleId };
}
