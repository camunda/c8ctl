/**
 * Identity role services: list, search, get, create, delete.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
	RoleId,
	sendClientCall,
} from "../core/index.ts";
import { requireInput, searchBodyOf } from "./identity-common.ts";
import { callOperation } from "./operations.ts";

type Role = Awaited<ReturnType<CamundaClient["searchRoles"]>>["items"][number];

export interface ListRolesInput {
	/** Maximum number of roles. Default: all. */
	limit?: number;
}

export function listRolesRequest() {
	return { operation: "searchRoles" as const, body: {} };
}

export async function listRoles(
	input: ListRolesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Role[] }> {
	const { client } = await connect(input.target, ctx);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchRoles(filter, options),
				{},
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface SearchRolesInput {
	roleId?: string;
	name?: string;
	/** Maximum number of roles. Default: all. */
	limit?: number;
}

export function searchRolesRequest(input: SearchRolesInput) {
	const filter: Record<string, unknown> = {};
	if (input.roleId) filter.roleId = input.roleId;
	if (input.name) filter.name = input.name;
	return {
		operation: "searchRoles" as const,
		body: searchBodyOf(filter),
	};
}

export async function searchRoles(
	input: SearchRolesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Role[] }> {
	const { client } = await connect(input.target, ctx);
	const { body } = searchRolesRequest(input);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchRoles(filter, options),
				body,
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface RoleIdInput {
	roleId: string;
}

/** Alias of the generated `getRole` operation (`callOperation`). */
export async function getRole(
	input: RoleIdInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	return callOperation(
		{
			...input,
			operation: "getRole",
			input: {
				roleId: brandInput("roleId", input.roleId, RoleId.assumeExists),
			},
		},
		ctx,
	);
}

export interface CreateRoleInput {
	roleId: string;
	name: string;
}

export function createRoleRequest(input: CreateRoleInput) {
	requireInput(input.roleId, "roleId");
	requireInput(input.name, "name");
	return clientCall("createRole", {
		roleId: brandInput("roleId", input.roleId, RoleId.assumeExists),
		name: input.name,
	});
}

export async function createRole(
	input: CreateRoleInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ roleId: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, createRoleRequest(input), ctx);
	return { roleId: input.roleId };
}

/** Alias of the generated `deleteRole` operation (`callOperation`). */
export async function deleteRole(
	input: RoleIdInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ roleId: string }> {
	await callOperation(
		{
			...input,
			operation: "deleteRole",
			input: {
				roleId: brandInput("roleId", input.roleId, RoleId.assumeExists),
			},
		},
		ctx,
	);
	return { roleId: input.roleId };
}
