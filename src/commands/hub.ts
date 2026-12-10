/**
 * `c8ctl hub <resource> <verb>` — every Camunda Hub Public API operation,
 * generated from `@camunda8/hub-api`'s spec metadata by the generic API
 * command handler, and sent through the generated Hub service.
 *
 * Hub is configured by the Hub client's own `CAMUNDA_*` environment
 * variables (`CAMUNDA_HUB_ADDRESS` and the API client credentials).
 */

import { type HubClient, hubTokenProvider } from "../core/index.ts";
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
function hubClient(): HubClient {
	const tokenProvider = hubTokenProvider();
	client ??= createHubServiceClient(tokenProvider ? { tokenProvider } : {}, {
		env: process.env,
	});
	return client;
}

export const hubCommand = defineApiCommand("hub", {
	catalog: hubApiCatalog,
	showHelp: showHubHelp,
	refresh: (ctx, flags) => runCatalogRefresh("hub", ctx, flags),
	preview: (_ctx, command, input) =>
		callHubOperationRequest(
			{
				operation: command.clientMethod,
				input,
				spec: hubApiCatalog.operation(command.operationId),
			},
			hubClient().getConfig().restAddress,
		),
	send: (_ctx, command, input) =>
		callHubOperationByName(
			{
				operation: command.clientMethod,
				input,
				client: hubClient(),
				spec: hubApiCatalog.operation(command.operationId),
			},
			{},
		),
});
