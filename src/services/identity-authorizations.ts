/**
 * Identity authorization services: list, search, get, create, delete.
 */

import type {
	CamundaClient,
	OwnerTypeEnum,
	PermissionTypeEnum,
	ResourceTypeEnum,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	AuthorizationKey,
	brandInput,
	callCluster,
	clientCall,
	connect,
	fetchAllPages,
	sendClientCall,
} from "../core/index.ts";
import { searchBodyOf } from "./identity-common.ts";
import { callOperation } from "./operations.ts";

type Authorization = Awaited<
	ReturnType<CamundaClient["searchAuthorizations"]>
>["items"][number];

export interface ListAuthorizationsInput {
	/** Maximum number of authorizations. Default: all. */
	limit?: number;
}

export function listAuthorizationsRequest() {
	return { operation: "searchAuthorizations" as const, body: {} };
}

export async function listAuthorizations(
	input: ListAuthorizationsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Authorization[] }> {
	const { client } = await connect(input.target, ctx);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => client.searchAuthorizations(filter, options),
				{},
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

export interface SearchAuthorizationsInput {
	ownerId?: string;
	ownerType?: string;
	resourceType?: string;
	resourceId?: string;
	/**
	 * Only the authorizations of the authenticated user or client, including
	 * those granted through a group, role or mapping rule. Needs no admin
	 * permission (Camunda 8.10+).
	 */
	own?: boolean;
	/** Maximum number of authorizations. Default: all. */
	limit?: number;
}

export function searchAuthorizationsRequest(input: SearchAuthorizationsInput) {
	const filter: Record<string, unknown> = {};
	if (input.ownerId) filter.ownerId = input.ownerId;
	if (input.ownerType) filter.ownerType = input.ownerType;
	if (input.resourceType) filter.resourceType = input.resourceType;
	if (input.resourceId) filter.resourceIds = [input.resourceId];
	const body = searchBodyOf(filter);
	return input.own
		? { operation: "searchOwnAuthorizations" as const, body }
		: { operation: "searchAuthorizations" as const, body };
}

/**
 * With `own`, `authorizationsEnabled` tells whether the cluster checks
 * authorizations at all; when it is `false`, every request is allowed.
 */
export async function searchAuthorizations(
	input: SearchAuthorizationsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Authorization[]; authorizationsEnabled?: boolean }> {
	const { client } = await connect(input.target, ctx);
	const { body } = searchAuthorizationsRequest(input);
	let authorizationsEnabled: boolean | undefined;
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(filter, options) => {
					if (!input.own) return client.searchAuthorizations(filter, options);
					// Return the SDK request itself, so an abort can cancel it.
					const request = client.searchOwnAuthorizations(filter, options);
					request.then(
						(page) => {
							authorizationsEnabled = page.authorizationsEnabled;
						},
						() => {},
					);
					return request;
				},
				body,
				undefined,
				input.limit,
				signal,
			),
		ctx,
	);
	return authorizationsEnabled === undefined
		? { items }
		: { items, authorizationsEnabled };
}

export interface AuthorizationKeyInput {
	authorizationKey: string;
}

/** Alias of the generated `getAuthorization` operation (`callOperation`). */
export async function getAuthorization(
	input: AuthorizationKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	return callOperation(
		{
			...input,
			operation: "getAuthorization",
			input: {
				authorizationKey: brandInput(
					"authorizationKey",
					input.authorizationKey,
					AuthorizationKey.assumeExists,
				),
			},
		},
		ctx,
	);
}

export interface CreateAuthorizationInput {
	ownerId: string;
	ownerType: OwnerTypeEnum;
	resourceType: ResourceTypeEnum;
	resourceId: string;
	permissionTypes: PermissionTypeEnum[];
}

export function createAuthorizationRequest(input: CreateAuthorizationInput) {
	return clientCall("createAuthorization", {
		ownerId: input.ownerId,
		ownerType: input.ownerType,
		resourceType: input.resourceType,
		resourceId: input.resourceId,
		permissionTypes: input.permissionTypes,
	});
}

export async function createAuthorization(
	input: CreateAuthorizationInput & ClusterInput,
	ctx: C8ctlContext = {},
) {
	const { client } = await connect(input.target, ctx);
	return sendClientCall(client, createAuthorizationRequest(input), ctx);
}

/** Alias of the generated `deleteAuthorization` operation (`callOperation`). */
export async function deleteAuthorization(
	input: AuthorizationKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ authorizationKey: string }> {
	await callOperation(
		{
			...input,
			operation: "deleteAuthorization",
			input: {
				authorizationKey: brandInput(
					"authorizationKey",
					input.authorizationKey,
					AuthorizationKey.assumeExists,
				),
			},
		},
		ctx,
	);
	return { authorizationKey: input.authorizationKey };
}
