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

import {
	type ConsoleClient,
	isC8ctlError,
	redactAllValues,
} from "../core/index.ts";
import { showConsoleHelp } from "../framework/index.ts";
import {
	callConsoleOperationByName,
	callConsoleOperationRequest,
	createConsoleServiceClient,
} from "../services/index.ts";
import { consoleApiCatalog, consoleSecretFields } from "../utils/index.ts";
import { defineApiCommand } from "./helpers/api-command.ts";

/**
 * Operations whose response maps user-named secrets to their values: the
 * names are printed, the values never.
 */
const SECRET_MAP_OPERATIONS = new Set(["getSecrets"]);

/** Body fields whose values are secrets, masked in the CLI's preview. */
const SECRET_BODY_FIELDS = ["secretValue"];

/**
 * The preview with secret body values masked. Only the CLI's rendering:
 * the request built for hosts and sent to Console is unchanged.
 */
export function maskSecretValues<T extends { body?: unknown }>(preview: T): T {
	const { body } = preview;
	if (!body || typeof body !== "object" || Array.isArray(body)) return preview;
	const masked: Record<string, unknown> = { ...body };
	let changed = false;
	for (const field of SECRET_BODY_FIELDS) {
		if (Object.hasOwn(masked, field)) {
			masked[field] = "***";
			changed = true;
		}
	}
	return changed ? { ...preview, body: masked } : preview;
}

let client: ConsoleClient | undefined;

/** The Console client of this invocation, created on first use. */
async function consoleClient(): Promise<ConsoleClient> {
	client ??= await createConsoleServiceClient({ env: process.env });
	return client;
}

/**
 * The hint for a Console write whose outcome is unknown: Console, not a
 * cluster, may have applied it.
 */
export function consoleErrorHints(error: unknown): string[] | undefined {
	if (!isC8ctlError(error) || error.code !== "outcome-unknown")
		return undefined;
	return [
		"The request may have been applied: Console's answer was lost. Check the resource in Console (e.g. with the matching 'c8ctl console ... list' or 'get' command) before you retry it.",
	];
}

export const consoleCommand = defineApiCommand(
	"console",
	{
		catalog: consoleApiCatalog,
		showHelp: showConsoleHelp,
		// Needs no credentials: a dry run previews without them.
		preview: (_ctx, command, input) =>
			maskSecretValues(
				callConsoleOperationRequest(
					{ operation: command.clientMethod, input },
					undefined,
					{ env: process.env },
				),
			),
		// A one-time secret in the response is saved to --secret-file, never printed.
		secretFields: (command) => consoleSecretFields(command.clientMethod),
		// Secret-map values are never printed; their names are.
		redactResponse: (command, result) =>
			SECRET_MAP_OPERATIONS.has(command.clientMethod) && result != null
				? redactAllValues(result)
				: result,
		send: async (_ctx, command, input) =>
			callConsoleOperationByName(
				{
					operation: command.clientMethod,
					input,
					client: await consoleClient(),
				},
				{},
			),
	},
	{ errorHints: consoleErrorHints },
);
