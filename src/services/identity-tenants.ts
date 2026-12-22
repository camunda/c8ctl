/**
 * Identity tenant services: list, search, get, create, delete.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
	sendClientCall,
	TenantId,
} from "../core/index.ts";
import { requireInput, searchBodyOf } from "./identity-common.ts";
import { callOperation } from "./operations.ts";

type Tenant = Awaited<
	ReturnType<CamundaClient["searchTenants"]>
>["items"][number];

export interface ListTenantsInput {
	/** Maximum number of tenants. Default: all. */
	limit?: number;
}

export function listTenantsRequest() {
	return { operation: "searchTenants" as const, body: {} };
}

export async function listTenants(
	input: ListTenantsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Tenant[] }> {
	const { client } = await connect(input.target, ctx);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchTenants(filter, options),
				{},
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

// The tenant's ID is `tenant`: `tenantId` is the tenant scope of every
// cluster input (`ClusterInput`), which hosts set from their context.

export interface SearchTenantsInput {
	/** Tenant ID. */
	tenant?: string;
	name?: string;
	/** Maximum number of tenants. Default: all. */
	limit?: number;
}

export function searchTenantsRequest(input: SearchTenantsInput) {
	const filter: Record<string, unknown> = {};
	if (input.tenant) filter.tenantId = input.tenant;
	if (input.name) filter.name = input.name;
	return {
		operation: "searchTenants" as const,
		body: searchBodyOf(filter),
	};
}

export async function searchTenants(
	input: SearchTenantsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Tenant[] }> {
	const { client } = await connect(input.target, ctx);
	const { body } = searchTenantsRequest(input);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchTenants(filter, options),
				body,
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface TenantIdInput {
	/** Tenant ID. */
	tenant: string;
}

/** Alias of the generated `getTenant` operation (`callOperation`). */
export async function getTenant(
	input: TenantIdInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	return callOperation(
		{
			...input,
			operation: "getTenant",
			input: {
				tenantId: brandInput("tenant", input.tenant, TenantId.assumeExists),
			},
		},
		ctx,
	);
}

export interface CreateTenantInput {
	/** Tenant ID. */
	tenant: string;
	name: string;
}

export function createTenantRequest(input: CreateTenantInput) {
	requireInput(input.tenant, "tenantId", "tenant");
	requireInput(input.name, "name");
	return clientCall("createTenant", {
		tenantId: brandInput("tenant", input.tenant, TenantId.assumeExists),
		name: input.name,
	});
}

export async function createTenant(
	input: CreateTenantInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ tenantId: string }> {
	const { client } = await connect(input.target, ctx);
	await sendClientCall(client, createTenantRequest(input), ctx);
	return { tenantId: input.tenant };
}

/** Alias of the generated `deleteTenant` operation (`callOperation`). */
export async function deleteTenant(
	input: TenantIdInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ tenantId: string }> {
	await callOperation(
		{
			...input,
			operation: "deleteTenant",
			input: {
				tenantId: brandInput("tenant", input.tenant, TenantId.assumeExists),
			},
		},
		ctx,
	);
	return { tenantId: input.tenant };
}
