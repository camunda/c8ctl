/**
 * `c8ctl cluster-api <resource> <verb>` — every Orchestration Cluster
 * operation, generated from the SDK's spec metadata by the generic API
 * command handler.
 */

import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/orchestration-cluster-api/operations";
import {
	C8ctlError,
	callCluster,
	restAddressExactForProfile,
	restBaseUrlForProfile,
} from "../core/index.ts";
import { showClusterApiHelp } from "../framework/index.ts";
import { type ClusterApiCommand, clusterApiCatalog } from "../utils/index.ts";
import { callClientMethod, defineApiCommand } from "./helpers/api-command.ts";

/**
 * Fill the tenant the client would add from its configured default tenant.
 * The client adds it only to the request it sends, not to the dry-run
 * preview; resolving it here puts it in the one input both use.
 */
export function withTenantDefault(
	command: ClusterApiCommand,
	input: Record<string, unknown>,
	defaultTenantId: unknown,
): Record<string, unknown> {
	if (typeof defaultTenantId !== "string" || defaultTenantId === "") {
		return input;
	}
	if (command.tenantDefault === "tenantId") {
		return input.tenantId === undefined || input.tenantId === null
			? { ...input, tenantId: defaultTenantId }
			: input;
	}
	if (command.tenantDefault === "tenantIds") {
		const ids = input.tenantIds;
		return input.tenantFilter !== "ASSIGNED" &&
			!(Array.isArray(ids) && ids.length > 0)
			? { ...input, tenantIds: [defaultTenantId] }
			: input;
	}
	return input;
}

function isOperationId(name: string): name is OperationId {
	return Object.hasOwn(operations, name);
}

export const clusterApiCommand = defineApiCommand("cluster-api", {
	catalog: clusterApiCatalog,
	showHelp: showClusterApiHelp,
	prepare: (ctx, command, input) =>
		withTenantDefault(
			command,
			input,
			// Session tenant, then profile, then environment.
			ctx.tenantId ?? ctx.client.getConfig().defaultTenantId,
		),
	preview: (ctx, command, input) => {
		if (!isOperationId(command.clientMethod)) {
			throw new C8ctlError(
				"invalid-input",
				`The SDK has no operation ${command.clientMethod}`,
			);
		}
		return buildOperationRequest(
			command.clientMethod,
			input,
			restBaseUrlForProfile(ctx.profile),
			{ restAddressExact: restAddressExactForProfile(ctx.profile) },
		);
	},
	send: (ctx, command, input) =>
		callCluster(
			() =>
				callClientMethod(
					ctx.client,
					command,
					// Reads of eventually consistent data do not wait.
					command.eventuallyConsistent
						? [input, { consistency: { waitUpToMs: 0 } }]
						: [input],
				),
			{},
		),
});
