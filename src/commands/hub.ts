/**
 * `c8ctl hub <resource> <verb>` — every Camunda Hub Public API operation,
 * generated from `@camunda8/hub-api`'s spec metadata by the generic API
 * command handler.
 *
 * Hub is configured by the Hub client's own `CAMUNDA_*` environment
 * variables (`CAMUNDA_HUB_ADDRESS` and the API client credentials).
 */

import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/hub-api/operations";
import {
	C8ctlError,
	callHub,
	createHubApiClient,
	type HubClient,
	hubTokenProvider,
} from "../core/index.ts";
import { showHubHelp } from "../framework/index.ts";
import { hubApiCatalog } from "../utils/index.ts";
import { callClientMethod, defineApiCommand } from "./helpers/api-command.ts";

function isOperationId(name: string): name is OperationId {
	return Object.hasOwn(operations, name);
}

let client: HubClient | undefined;

/** The Hub client of this invocation, created on first use. */
function hubClient(): HubClient {
	try {
		client ??= createHubApiClient({
			env: process.env,
			tokenProvider: hubTokenProvider(),
		});
	} catch (error) {
		throw new C8ctlError(
			"invalid-connection",
			`The Hub configuration is invalid: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	return client;
}

export const hubCommand = defineApiCommand("hub", {
	catalog: hubApiCatalog,
	showHelp: showHubHelp,
	preview: (_ctx, command, input) => {
		if (!isOperationId(command.clientMethod)) {
			throw new C8ctlError(
				"invalid-input",
				`The Hub SDK has no operation ${command.clientMethod}`,
			);
		}
		return buildOperationRequest(
			command.clientMethod,
			input,
			hubClient().getConfig().restAddress,
		);
	},
	send: (_ctx, command, input) => {
		// Create the client outside callHub so a configuration error keeps
		// its invalid-connection code instead of being reclassified.
		const hub = hubClient();
		return callHub(() => callClientMethod(hub, command, [input]), {});
	},
});
