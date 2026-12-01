/**
 * Identity role services: list, search, get, create, delete.
 */

import {
	type CamundaClient,
	RoleId,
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
import { requireInput, searchBodyOf } from "./identity-common.ts";

type Role = Awaited<ReturnType<CamundaClient["searchRoles"]>>["items"][number];

export interface ListRolesInput {
	/** Maximum number of roles. Default: all. */
	limit?: number;
}

export function listRolesRequest() {
	return { operation: "searchRoles", body: {} } satisfies OperationRequest;
}

export async function listRoles(
	input: ListRolesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Role[] }> {
	const { client } = connect(input.target, ctx);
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
		operation: "searchRoles",
		body: searchBodyOf(filter),
	} satisfies OperationRequest;
}

export async function searchRoles(
	input: SearchRolesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Role[] }> {
	const { client } = connect(input.target, ctx);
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

export function getRoleRequest(input: RoleIdInput) {
	return {
		operation: "getRole",
		pathParams: { roleId: input.roleId },
	} satisfies OperationRequest;
}

export async function getRole(
	input: RoleIdInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	const { client } = connect(input.target, ctx);
	const roleId = brandInput("roleId", input.roleId, RoleId.assumeExists);
	return callCluster(
		() => client.getRole({ roleId }, { consistency: { waitUpToMs: 0 } }),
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
	return {
		operation: "createRole",
		body: { roleId: input.roleId, name: input.name },
	} satisfies OperationRequest;
}

export async function createRole(
	input: CreateRoleInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ roleId: string }> {
	const { client } = connect(input.target, ctx);
	const { body } = createRoleRequest(input);
	const roleId = brandInput("roleId", body.roleId, RoleId.assumeExists);
	await callCluster(() => client.createRole({ ...body, roleId }), ctx);
	return { roleId: input.roleId };
}

export function deleteRoleRequest(input: RoleIdInput) {
	return {
		operation: "deleteRole",
		pathParams: { roleId: input.roleId },
		body: null,
	} satisfies OperationRequest;
}

export async function deleteRole(
	input: RoleIdInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ roleId: string }> {
	const { client } = connect(input.target, ctx);
	const roleId = brandInput("roleId", input.roleId, RoleId.assumeExists);
	await callCluster(() => client.deleteRole({ roleId }), ctx);
	return { roleId: input.roleId };
}
