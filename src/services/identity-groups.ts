/**
 * Identity group services: list, search, get, create, delete.
 */

import {
	type CamundaClient,
	GroupId,
} from "@camunda8/orchestration-cluster-api";
import type {
	C8ctlContext,
	ClusterInput,
	OperationRequest,
} from "../core/index.ts";
import {
	brandInput,
	callCluster,
	connect,
	fetchAllPages,
} from "../core/index.ts";
import { toStringFilter } from "../utils/index.ts";
import { requireInput, searchBodyOf } from "./identity-common.ts";

type Group = Awaited<
	ReturnType<CamundaClient["searchGroups"]>
>["items"][number];

export interface ListGroupsInput {
	/** Maximum number of groups. Default: all. */
	limit?: number;
}

export function listGroupsRequest() {
	return { operation: "searchGroups", body: {} } satisfies OperationRequest;
}

export async function listGroups(
	input: ListGroupsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Group[] }> {
	const { client } = connect(input.target, ctx);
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
		operation: "searchGroups",
		body: searchBodyOf(filter),
	} satisfies OperationRequest;
}

export async function searchGroups(
	input: SearchGroupsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Group[] }> {
	const { client } = connect(input.target, ctx);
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

export function getGroupRequest(input: GroupIdInput) {
	return {
		operation: "getGroup",
		pathParams: { groupId: input.groupId },
	} satisfies OperationRequest;
}

export async function getGroup(
	input: GroupIdInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	const { client } = connect(input.target, ctx);
	const groupId = brandInput("groupId", input.groupId, GroupId.assumeExists);
	return callCluster(
		() => client.getGroup({ groupId }, { consistency: { waitUpToMs: 0 } }),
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
	return {
		operation: "createGroup",
		body: { groupId: input.groupId, name: input.name },
	} satisfies OperationRequest;
}

export async function createGroup(
	input: CreateGroupInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ groupId: string }> {
	const { client } = connect(input.target, ctx);
	const { body } = createGroupRequest(input);
	const groupId = brandInput("groupId", body.groupId, GroupId.assumeExists);
	await callCluster(() => client.createGroup({ ...body, groupId }), ctx);
	return { groupId: input.groupId };
}

export function deleteGroupRequest(input: GroupIdInput) {
	return {
		operation: "deleteGroup",
		pathParams: { groupId: input.groupId },
		body: null,
	} satisfies OperationRequest;
}

export async function deleteGroup(
	input: GroupIdInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ groupId: string }> {
	const { client } = connect(input.target, ctx);
	const groupId = brandInput("groupId", input.groupId, GroupId.assumeExists);
	await callCluster(() => client.deleteGroup({ groupId }), ctx);
	return { groupId: input.groupId };
}
