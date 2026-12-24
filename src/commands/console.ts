/**
 * `c8ctl console <resource> <verb>` — every Camunda Console API operation,
 * generated from `@camunda8/console-api`'s spec metadata by the generic API
 * command handler, and sent through the generated Console service.
 *
 * Console is configured by environment variables only:
 * `CAMUNDA_CONSOLE_CLIENT_ID` and `CAMUNDA_CONSOLE_CLIENT_SECRET` (a Console
 * API client, token audience `api.cloud.camunda.io`), and optionally
 * `CAMUNDA_CONSOLE_BASE_URL`. There is no profile section for Console.
 */

import type { ConsoleClient } from "../core/index.ts";
import { showConsoleHelp } from "../framework/index.ts";
import {
	callConsoleOperationByName,
	callConsoleOperationRequest,
	createConsoleServiceClient,
} from "../services/index.ts";
import { consoleApiCatalog } from "../utils/index.ts";
import { defineApiCommand } from "./helpers/api-command.ts";

let client: ConsoleClient | undefined;

/** The Console client of this invocation, created on first use. */
async function consoleClient(): Promise<ConsoleClient> {
	client ??= await createConsoleServiceClient({ env: process.env });
	return client;
}

export const consoleCommand = defineApiCommand("console", {
	catalog: consoleApiCatalog,
	showHelp: showConsoleHelp,
	// Needs no credentials: a dry run previews without them.
	preview: (_ctx, command, input) =>
		callConsoleOperationRequest(
			{ operation: command.clientMethod, input },
			undefined,
			{ env: process.env },
		),
	send: async (_ctx, command, input) =>
		callConsoleOperationByName(
			{
				operation: command.clientMethod,
				input,
				client: await consoleClient(),
			},
			{},
		),
});
