/**
 * Form commands
 */

import {
	type CamundaClient,
	ProcessDefinitionKey,
	UserTaskKey,
} from "@camunda8/orchestration-cluster-api";
import { isRecord } from "../core/index.ts";
import {
	type CommandResult,
	type DryRunFn,
	defineCommand,
} from "../framework/index.ts";

/** Extract HTTP status code from an unknown error (SDK errors expose statusCode or status). */
function getErrorStatus(error: unknown): number | undefined {
	if (isRecord(error)) {
		if (typeof error.statusCode === "number") return error.statusCode;
		if (typeof error.status === "number") return error.status;
	}
	return undefined;
}

/**
 * Get form by key, optionally scoped to user task or process definition
 */
export const getFormCommand = defineCommand(
	"get",
	"form",
	async (ctx, flags, args) => {
		const { client, profile } = ctx;
		const key = args.key;

		const isUserTask = flags.userTask === true || flags.ut === true;
		const isProcessDefinition =
			flags.processDefinition === true || flags.pd === true;

		// If both flags specified, error
		if (isUserTask && isProcessDefinition) {
			throw new Error(
				"Cannot specify both --userTask|--ut and --processDefinition|--pd. Use one or the other, or omit both to search both types.",
			);
		}

		if (isUserTask) {
			return handleUserTaskForm(key, profile, client, ctx.dryRun);
		}
		if (isProcessDefinition) {
			return handleStartForm(key, profile, client, ctx.dryRun);
		}
		return handleFormBoth(key, profile, client, ctx.dryRun);
	},
);

async function handleUserTaskForm(
	userTaskKey: string,
	profile: string | undefined,
	client: CamundaClient,
	dryRun: DryRunFn,
): Promise<CommandResult> {
	const dr = dryRun({
		command: "get form --userTask",
		operation: "getUserTaskForm",
		pathParams: { userTaskKey },
		profile,
	});
	if (dr) return dr;

	try {
		const result = await client.getUserTaskForm(
			{ userTaskKey: UserTaskKey.assumeExists(userTaskKey) },
			{ consistency: { waitUpToMs: 0 } },
		);
		if (result === null || result === undefined) {
			return {
				kind: "info",
				message: "User task found but has no associated form",
			};
		}
		return { kind: "get", data: result };
	} catch (error: unknown) {
		if (getErrorStatus(error) === 204) {
			return {
				kind: "info",
				message: "User task found but has no associated form",
			};
		}
		throw error;
	}
}

async function handleStartForm(
	processDefinitionKey: string,
	profile: string | undefined,
	client: CamundaClient,
	dryRun: DryRunFn,
): Promise<CommandResult> {
	const dr = dryRun({
		command: "get form --processDefinition",
		operation: "getStartProcessForm",
		pathParams: { processDefinitionKey },
		profile,
	});
	if (dr) return dr;

	try {
		const result = await client.getStartProcessForm(
			{
				processDefinitionKey:
					ProcessDefinitionKey.assumeExists(processDefinitionKey),
			},
			{ consistency: { waitUpToMs: 0 } },
		);
		if (result === null || result === undefined) {
			return {
				kind: "info",
				message: "Process definition found but has no associated start form",
			};
		}
		return { kind: "get", data: result };
	} catch (error: unknown) {
		if (getErrorStatus(error) === 204) {
			return {
				kind: "info",
				message: "Process definition found but has no associated start form",
			};
		}
		throw error;
	}
}

async function handleFormBoth(
	key: string,
	profile: string | undefined,
	client: CamundaClient,
	dryRun: DryRunFn,
): Promise<CommandResult> {
	const dr = dryRun({
		command: "get form",
		profile,
		// Tried in this order: the user task form, then the start form.
		requests: [
			{ operation: "getUserTaskForm", pathParams: { userTaskKey: key } },
			{
				operation: "getStartProcessForm",
				pathParams: { processDefinitionKey: key },
			},
		],
	});
	if (dr) return dr;

	const results: {
		type: string;
		key: string;
		form: Record<string, unknown>;
	}[] = [];
	const errors: { type: string; error: unknown }[] = [];

	// Try user task form
	try {
		const result = await client.getUserTaskForm(
			{ userTaskKey: UserTaskKey.assumeExists(key) },
			{ consistency: { waitUpToMs: 0 } },
		);
		if (result !== null && result !== undefined) {
			results.push({ type: "user task", key, form: result });
		}
	} catch (error: unknown) {
		if (getErrorStatus(error) !== 204) {
			errors.push({ type: "user task", error });
		}
	}

	// Try process definition form
	try {
		const result = await client.getStartProcessForm(
			{ processDefinitionKey: ProcessDefinitionKey.assumeExists(key) },
			{ consistency: { waitUpToMs: 0 } },
		);
		if (result !== null && result !== undefined) {
			results.push({ type: "process definition", key, form: result });
		}
	} catch (error: unknown) {
		if (getErrorStatus(error) !== 204) {
			errors.push({ type: "process definition", error });
		}
	}

	// Report results
	if (results.length === 0) {
		if (errors.length === 0) {
			return {
				kind: "info",
				message: "No form found for user task or process definition",
			};
		}
		if (errors.length === 1) {
			throw errors[0].error instanceof Error
				? errors[0].error
				: new Error(`not found as ${errors[0].type}`);
		}
		throw new Error("not found as user task or process definition");
	}

	if (results.length === 1) {
		const keyType =
			results[0].type === "user task" ? "userTaskKey" : "processDefinitionKey";
		return {
			kind: "get",
			data: results[0].form,
			message: `Form found for ${results[0].type} (${keyType}: ${key}):`,
		};
	}

	return {
		kind: "get",
		data: {
			userTaskKey: key,
			userTask: results.find((r) => r.type === "user task")?.form,
			processDefinitionKey: key,
			processDefinition: results.find((r) => r.type === "process definition")
				?.form,
		},
	};
}
