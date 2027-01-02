/**
 * `c8ctl cluster-api <resource> <verb>` — every Orchestration Cluster
 * operation, generated from the SDK's spec metadata by the generic API
 * command handler, and sent through the generated cluster service.
 */

import {
	isRecord,
	restAddressExactForProfile,
	restBaseUrlForProfile,
} from "../core/index.ts";
import {
	type CommandContext,
	clusterInputOf,
	loginTargetForProfile,
	showClusterApiHelp,
} from "../framework/index.ts";
import {
	callOperationByName,
	callOperationRequest,
	getTopology,
	withTenantDefault,
} from "../services/index.ts";
import { clusterApiCatalog } from "../utils/index.ts";
import { defineApiCommand } from "./helpers/api-command.ts";
import { runCatalogRefresh } from "./helpers/catalog-refresh.ts";

/** Session tenant, then profile, then environment. */
function tenantOf(ctx: CommandContext): string | undefined {
	const tenant = ctx.tenantId ?? ctx.client.getConfig().defaultTenantId;
	return typeof tenant === "string" && tenant !== "" ? tenant : undefined;
}

export const clusterApiCommand = defineApiCommand("cluster-api", {
	catalog: clusterApiCatalog,
	showHelp: showClusterApiHelp,
	refresh: (ctx, flags) => runCatalogRefresh("cluster-api", ctx, flags),
	prepare: (ctx, command, input) => {
		const completed = withTenantDefault(
			command.clientMethod,
			input,
			tenantOf(ctx),
			clusterApiCatalog.operation(command.operationId),
		);
		return isRecord(completed) ? completed : input;
	},
	preview: (ctx, command, input) => ({
		...callOperationRequest(
			{
				operation: command.clientMethod,
				input,
				spec: clusterApiCatalog.operation(command.operationId),
			},
			tenantOf(ctx),
			{
				restAddress: restBaseUrlForProfile(ctx.profile),
				restAddressExact: restAddressExactForProfile(ctx.profile),
			},
		),
		loginTarget: loginTargetForProfile(ctx.profile),
	}),
	serverVersion: async (ctx) => {
		// A probe only: a slow or failing topology request skips the warning.
		const topology = await getTopology(clusterInputOf(ctx), {
			signal: AbortSignal.timeout(5000),
		});
		const version = topology.gatewayVersion;
		return typeof version === "string" ? version : undefined;
	},
	send: (ctx, command, input) =>
		callOperationByName(
			{
				...clusterInputOf(ctx),
				tenantId: tenantOf(ctx),
				operation: command.clientMethod,
				input,
				spec: clusterApiCatalog.operation(command.operationId),
			},
			{},
		),
});
