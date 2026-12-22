/**
 * `c8ctl hub <resource> <verb>` — every Camunda Hub Public API operation,
 * generated from `@camunda8/hub-api`'s spec metadata by the generic API
 * command handler, and sent through the generated Hub service.
 *
 * Hub is configured by the Hub client's own `CAMUNDA_*` environment
 * variables (`CAMUNDA_HUB_ADDRESS` and the API client credentials: the
 * Console set `CAMUNDA_CONSOLE_CLIENT_*` first, else `CAMUNDA_CLIENT_*`; the
 * SDK chooses). `--verbose` names the set used, never its values.
 */

import {
	displayUrl,
	type HubClient,
	hubCredentialSetName,
	hubTokenProvider,
} from "../core/index.ts";
import type { CommandContext } from "../framework/index.ts";
import { showHubHelp } from "../framework/index.ts";
import {
	callHubOperationByName,
	callHubOperationRequest,
	createHubServiceClient,
} from "../services/index.ts";
import { hubApiCatalog } from "../utils/index.ts";
import { defineApiCommand } from "./helpers/api-command.ts";
import { runCatalogRefresh } from "./helpers/catalog-refresh.ts";

let client: HubClient | undefined;

/** The Hub client of this invocation, created on first use. */
async function hubClient(
	ctx: Pick<CommandContext, "verbose" | "logger">,
): Promise<HubClient> {
	if (client) return client;
	const tokenProvider = hubTokenProvider();
	client = await createHubServiceClient(
		tokenProvider ? { tokenProvider } : {},
		{
			env: process.env,
		},
	);
	if (!process.env.CAMUNDA_HUB_ADDRESS?.trim()) {
		ctx.logger.info(
			`CAMUNDA_HUB_ADDRESS is not set; using ${displayUrl(client.getConfig().restAddress)}. Export it (export CAMUNDA_HUB_ADDRESS=...) for c8ctl to see it.`,
			{ stream: "stderr" },
		);
	}
	if (ctx.verbose && !tokenProvider) {
		ctx.logger.info(`Hub credentials: ${hubCredentialSetName(client)}`, {
			stream: "stderr",
		});
	}
	return client;
}

export const hubCommand = defineApiCommand("hub", {
	catalog: hubApiCatalog,
	showHelp: showHubHelp,
	refresh: (ctx, flags) => runCatalogRefresh("hub", ctx, flags),
	preview: async (ctx, command, input) =>
		callHubOperationRequest(
			{
				operation: command.clientMethod,
				input,
				spec: hubApiCatalog.operation(command.operationId),
			},
			(await hubClient(ctx)).getConfig().restAddress,
		),
	send: async (ctx, command, input) =>
		callHubOperationByName(
			{
				operation: command.clientMethod,
				input,
				client: await hubClient(ctx),
				spec: hubApiCatalog.operation(command.operationId),
			},
			{},
		),
});
