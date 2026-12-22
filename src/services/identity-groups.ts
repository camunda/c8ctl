/**
 * Identity group services: list, search, get, create, delete.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
	GroupId,
	sendClientCall,
} from "../core/index.ts";
import { toStringFilter } from "../utils/index.ts";
import { requireInput, searchBodyOf } from "./identity-common.ts";
import { callOperation } from "./operations.ts";

type Group = Awaited<
	ReturnType<CamundaClient["searchGroups"]>
>["items"][number];

export interface ListGroupsInput {
	/** Maximum number of groups. Default: all. */
	limit?: number;
}

export function listGroupsRequest() {
	return { operation: "searchGroups" as const, body: {} };
}

export async function listGroups(
	input: ListGroupsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Group[] }> {
	const { client } = await connect(input.target, ctx);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchGroups(filter, options),
				{},
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface SearchGroupsInput {
	/** Group ID; `*` and `?` are wildcards. */
	groupId?: string;
	name?: string;
	/** Maximum number of groups. Default: all. */
	limit?: number;
}

export function searchGroupsRequest(input: SearchGroupsInput) {
	const filter: Record<string, unknown> = {};
	if (input.groupId) filter.groupId = toStringFilter(String(input.groupId));
	if (input.name) filter.name = input.name;
	return {
		operation: "searchGroups" as const,
		body: searchBodyOf(filter),
	};
}

export async function searchGroups(
	input: SearchGroupsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Group[] }> {
	const { client } = await connect(input.target, ctx);
	const { body } = searchGroupsRequest(input);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchGroups(filter, options),
				body,
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface GroupIdInput {
	groupId: string;
}

/** Alias of the generated `getGroup` operation (`callOperation`). */
export async function getGroup(
	input: GroupIdInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	return callOperation(
		{
			...input,
			operation: "getGroup",
			input: {
				groupId: brandInput("groupId", input.groupId, GroupId.assumeExists),
			},
		},
		ctx,
	);
}

export interface CreateGroupInput {
	groupId: string;
	name: string;
}

export function createGroupRequest(input: CreateGroupInput) {
	requireInput(input.groupId, "groupId");
	requireInput(input.name, "name");
	return clientCall("createGroup", {
		groupId: brandInput("groupId", input.groupId, GroupId.assumeExists),
		name: input.name,
	});
}

export async function createGroup(
	input: CreateGroupInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ groupId: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, createGroupRequest(input), ctx);
	return { groupId: input.groupId };
}

/** Alias of the generated `deleteGroup` operation (`callOperation`). */
export async function deleteGroup(
	input: GroupIdInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ groupId: string }> {
	await callOperation(
		{
			...input,
			operation: "deleteGroup",
			input: {
				groupId: brandInput("groupId", input.groupId, GroupId.assumeExists),
			},
		},
		ctx,
	);
	return { groupId: input.groupId };
}
