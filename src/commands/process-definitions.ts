/**
 * Process definition commands — CLI bindings of the process definition
 * services.
 */

import { C8ctlError, isC8ctlError } from "../core/index.ts";
import {
	clusterInputOf,
	confirm,
	defineCommand,
	defineServiceCommand,
} from "../framework/index.ts";
import {
	callOperation,
	callPagedOperation,
	getProcessDefinition,
	getProcessDefinitionRequest,
	getProcessDefinitionXml,
	getProcessDefinitionXmlRequest,
	listProcessDefinitions,
	listProcessDefinitionsRequest,
	listsLatestVersions,
	type ProcessDefinitionId,
	type ProcessDefinitionKey,
	type suspendProcessDefinitionsInput,
	TenantId,
} from "../services/index.ts";
import { suspensionRows, validateVersionFlag } from "../utils/index.ts";

// ─── get pd ──────────────────────────────────────────────────────────────────

/**
 * Get a process definition, or its BPMN XML with `--xml`. Two services
 * behind one command, so it stays a plain handler.
 */
export const getProcessDefinitionCommand = defineCommand(
	"get",
	"process-definition",
	async (ctx, flags, args) => {
		const input = { processDefinitionKey: args.key };

		if (flags.xml) {
			const dr = ctx.dryRun({
				command: "get process-definition xml",
				profile: ctx.profile,
				...getProcessDefinitionXmlRequest(input),
			});
			if (dr) return dr;

			const xml = await getProcessDefinitionXml(
				{ ...input, ...clusterInputOf(ctx) },
				{},
			);
			return { kind: "raw", content: xml };
		}

		const dr = ctx.dryRun({
			command: "get process-definition",
			profile: ctx.profile,
			...getProcessDefinitionRequest(input),
		});
		if (dr) return dr;

		const result = await getProcessDefinition(
			{ ...input, ...clusterInputOf(ctx) },
			{},
		);
		return { kind: "get", data: result };
	},
);

/**
 * Process definitions have no date field, so `--between` / `--dateField`
 * (verb-level flags of `list` and `search`) cannot filter them: reject them
 * instead of silently returning unfiltered results.
 */
export function rejectDateRangeFlags(scope: {
	between?: string;
	dateField?: string;
}): void {
	const given = (["between", "dateField"] as const).filter(
		(name) => scope[name] !== undefined,
	);
	if (given.length === 0) return;
	throw new C8ctlError(
		"invalid-input",
		`${given.map((f) => `--${f}`).join(" and ")} cannot be used with process definitions: they have no date field`,
		{ field: given[0] },
	);
}

/**
 * List process definitions
 */
export const listProcessDefinitionsCommand = defineServiceCommand(
	"list",
	"process-definition",
	{
		toInput: (flags, _args, scope) => {
			rejectDateRangeFlags(scope);
			return {
				processDefinitionId:
					flags.id || flags.processDefinitionId || flags.bpmnProcessId,
				name: flags.name,
				key: flags.key,
				iid: flags.iid,
				iname: flags.iname,
				version: validateVersionFlag(scope.version),
				// The deprecated `search pd` keeps its newest-first order.
				newest: flags.newest || scope.deprecatedAlias,
				allVersions: flags.allVersions,
				limit: scope.limit,
			};
		},
		dryRun: {
			command: "list process-definitions",
			request: listProcessDefinitionsRequest,
		},
		service: listProcessDefinitions,
		defaultCriteria: (input) =>
			listsLatestVersions(input)
				? "Listing Process Definitions where 'version' is the latest (default, use --allVersions for every version)"
				: undefined,
		render: ({ items }) => ({
			kind: "list",
			items: items.map((pd) => ({
				Key: pd.processDefinitionKey,
				"Process ID": pd.processDefinitionId,
				Name: pd.name || "-",
				Version: pd.version,
				"Tenant ID": pd.tenantId,
			})),
			emptyMessage: "No process definitions found",
		}),
	},
);

// ─── suspend / resume pd ─────────────────────────────────────────────────────

const SUSPEND_RESUME_USAGE =
	"Usage: c8 suspend|resume pd <key> [--includeProcessInstances], or c8 suspend|resume pd --processDefinitionId <id> [--version <n>] [--tenantId <id>] [--includeProcessInstances]";

/**
 * Validate the mutually exclusive selectors (key, or ID with optional version
 * and tenant) and build the request body shared by suspension and resumption.
 */
function buildSelector({
	key,
	processDefinitionId,
	version,
	tenantId,
	activeTenantId,
	includeProcessInstances,
}: {
	key: ProcessDefinitionKey | undefined;
	processDefinitionId: ProcessDefinitionId | undefined;
	version: number | undefined;
	/** The explicit --tenantId flag. */
	tenantId: TenantId | undefined;
	/** Session, profile or environment tenant, used when no flag is given. */
	activeTenantId: string | undefined;
	includeProcessInstances: boolean | undefined;
}): suspendProcessDefinitionsInput {
	if (key && processDefinitionId) {
		throw new Error(
			"Pass either a process definition key or --processDefinitionId, not both",
		);
	}
	if (version !== undefined && !(Number.isInteger(version) && version > 0)) {
		throw new Error("Invalid --version: it must be a positive integer");
	}
	const instances = includeProcessInstances ? { includeProcessInstances } : {};
	if (key) {
		if (version !== undefined || tenantId) {
			throw new Error(
				"--version and --tenantId only apply with --processDefinitionId, not with a process definition key",
			);
		}
		return { processDefinitionKey: key, ...instances };
	}
	if (!processDefinitionId) {
		throw new Error(
			`Process definition key or --processDefinitionId required. ${SUSPEND_RESUME_USAGE}`,
		);
	}
	return {
		processDefinitionId,
		...(version !== undefined && { processDefinitionVersion: version }),
		...((tenantId ?? activeTenantId) && {
			tenantId: tenantId ?? TenantId.assumeExists(String(activeTenantId)),
		}),
		...instances,
	};
}

export const suspendProcessDefinitionCommand = defineCommand(
	"suspend",
	"process-definition",
	async (ctx, flags, args) => {
		const { profile } = ctx;
		const body = buildSelector({
			key: args.key,
			processDefinitionId: flags.processDefinitionId,
			version: ctx.version,
			tenantId: flags.tenantId,
			activeTenantId: ctx.tenantId,
			includeProcessInstances: flags.includeProcessInstances,
		});

		const dr = ctx.dryRun({
			command: "suspend process-definition",
			operation: "suspendProcessDefinitions",
			profile,
			body,
		});
		if (dr) return dr;

		const result = await callOperation(
			{
				...clusterInputOf(ctx),
				operation: "suspendProcessDefinitions",
				input: body,
			},
			{},
		);
		return {
			kind: "list",
			items: suspensionRows(result),
			emptyMessage: "No process definition versions were affected",
		};
	},
);

export const resumeProcessDefinitionCommand = defineCommand(
	"resume",
	"process-definition",
	async (ctx, flags, args) => {
		const { profile } = ctx;
		const body = buildSelector({
			key: args.key,
			processDefinitionId: flags.processDefinitionId,
			version: ctx.version,
			tenantId: flags.tenantId,
			activeTenantId: ctx.tenantId,
			includeProcessInstances: flags.includeProcessInstances,
		});

		const dr = ctx.dryRun({
			command: "resume process-definition",
			operation: "resumeProcessDefinitions",
			profile,
			body,
		});
		if (dr) return dr;

		const result = await callOperation(
			{
				...clusterInputOf(ctx),
				operation: "resumeProcessDefinitions",
				input: body,
			},
			{},
		);
		return {
			kind: "list",
			items: suspensionRows(result),
			emptyMessage: "No process definition versions were affected",
		};
	},
);

// ─── delete pd / resource ────────────────────────────────────────────────────

const DELETE_PD_USAGE =
	"Usage: c8 delete pd <key> [--deleteHistory], or c8 delete pd --processDefinitionId <id> [--version <n>] [--tenantId <id>] [--deleteHistory] [--yes]";

function deleteResourceBody(resourceKey: string, deleteHistory?: boolean) {
	return {
		resourceKey,
		...(deleteHistory && { deleteHistory }),
	};
}

/** The asynchronous history-cleanup batch operation key, if one was created. */
function historyCleanupKey(result: unknown): string | undefined {
	if (typeof result !== "object" || result === null) return undefined;
	const op = Reflect.get(result, "batchOperation");
	if (typeof op !== "object" || op === null) return undefined;
	const key = Reflect.get(op, "batchOperationKey");
	return key === undefined || key === null ? undefined : String(key);
}

function deletedMessage(what: string, result: unknown): string {
	const key = historyCleanupKey(result);
	return key
		? `${what} deleted; history cleanup batch operation ${key}`
		: `${what} deleted`;
}

/**
 * Delete a deployed resource (decision requirements, form, process
 * definition, ...) by key.
 */
export const deleteResourceCommand = defineCommand(
	"delete",
	"resource",
	async (ctx, flags, args) => {
		const input = deleteResourceBody(args.key, flags.deleteHistory);
		const dr = ctx.dryRun({
			command: "delete resource",
			profile: ctx.profile,
			operation: "deleteResource",
			pathParams: { resourceKey: input.resourceKey },
			...(input.deleteHistory && { body: { deleteHistory: true } }),
		});
		if (dr) return dr;

		const result = await callOperation(
			{ ...clusterInputOf(ctx), operation: "deleteResource", input },
			{},
		);
		return {
			kind: "success",
			message: deletedMessage(`Resource ${args.key}`, result),
		};
	},
);

/**
 * Delete one process definition version by key, or every version of a
 * process ID (`--processDefinitionId`, optionally `--version`). Running
 * instances are not deleted: they finish before the definition is removed.
 */
export const deleteProcessDefinitionCommand = defineCommand(
	"delete",
	"process-definition",
	async (ctx, flags, args) => {
		const { profile } = ctx;
		const { processDefinitionId, deleteHistory } = flags;
		const version = ctx.version;
		if (args.key && processDefinitionId) {
			throw new Error(
				"Pass either a process definition key or --processDefinitionId, not both",
			);
		}
		if (version !== undefined && !(Number.isInteger(version) && version > 0)) {
			throw new Error("Invalid --version: it must be a positive integer");
		}

		if (args.key) {
			if (version !== undefined || flags.tenantId) {
				throw new Error(
					"--version and --tenantId only apply with --processDefinitionId, not with a process definition key",
				);
			}
			const input = deleteResourceBody(args.key, deleteHistory);
			const dr = ctx.dryRun({
				command: "delete process-definition",
				profile,
				operation: "deleteResource",
				pathParams: { resourceKey: input.resourceKey },
				...(input.deleteHistory && { body: { deleteHistory: true } }),
			});
			if (dr) return dr;

			const result = await callOperation(
				{ ...clusterInputOf(ctx), operation: "deleteResource", input },
				{},
			);
			return {
				kind: "success",
				message: deletedMessage(`Process definition ${args.key}`, result),
			};
		}

		if (!processDefinitionId) {
			throw new Error(
				`Process definition key or --processDefinitionId required. ${DELETE_PD_USAGE}`,
			);
		}

		const tenantId =
			flags.tenantId ??
			(ctx.tenantId ? TenantId.assumeExists(ctx.tenantId) : undefined);
		const filter = {
			processDefinitionId,
			...(version !== undefined && { version }),
			...(tenantId && { tenantId }),
		};
		const searchBody = { filter };

		const dr = ctx.dryRun({
			command: "delete process-definition",
			profile,
			// The search for the matching versions, then one deletion per
			// version found.
			requests: [
				{ operation: "searchProcessDefinitions", body: searchBody },
				{
					operation: "deleteResource",
					pathParams: { resourceKey: "{processDefinitionKey}" },
					...(deleteHistory && { body: { deleteHistory: true } }),
				},
			],
		});
		if (dr) return dr;

		const { items } = await callPagedOperation(
			{
				...clusterInputOf(ctx),
				...(tenantId && { tenantId }),
				operation: "searchProcessDefinitions",
				input: searchBody,
			},
			{},
		);
		if (items.length === 0) {
			return {
				kind: "info",
				message: `No process definitions found for process ID '${processDefinitionId}'`,
			};
		}

		const describe = (pd: (typeof items)[number]) =>
			`${pd.processDefinitionId} v${pd.version} (key ${pd.processDefinitionKey}, tenant ${pd.tenantId})`;

		if (!ctx.yes) {
			const answer = await confirm({
				message: `Delete ${items.length} process definition version(s)? Running instances finish first.\n${items.map((pd) => `  ${describe(pd)}`).join("\n")}\n`,
				defaultValue: false,
			});
			if (!answer.value) {
				throw new Error(
					answer.interactive
						? "Cancelled"
						: "Refusing to delete without confirmation in a non-interactive session. Pass --yes to confirm.",
				);
			}
		}

		const rows: Record<string, unknown>[] = [];
		for (const [index, pd] of items.entries()) {
			let result: unknown;
			try {
				result = await callOperation(
					{
						...clusterInputOf(ctx),
						operation: "deleteResource",
						input: deleteResourceBody(pd.processDefinitionKey, deleteHistory),
					},
					{},
				);
			} catch (error) {
				// The search still lists versions deleted without
				// --deleteHistory. Such a version is already gone: report it
				// and go on with the others.
				if (isC8ctlError(error) && error.code === "not-found") {
					rows.push({
						Key: pd.processDefinitionKey,
						"Process ID": pd.processDefinitionId,
						Version: pd.version,
						"Tenant ID": pd.tenantId,
						Status: "already deleted",
					});
					continue;
				}
				// Deletions already sent cannot be undone: name them and the
				// failed key, so the user knows what is gone and what is left.
				const deleted = rows
					.filter((row) => row.Status === "deleted")
					.map((row) => String(row.Key));
				const notAttempted = items.length - index - 1;
				const cleanups = rows
					.filter((row) => row["History Cleanup"])
					.map((row) => `${row.Key}: ${row["History Cleanup"]}`);
				const reason = error instanceof Error ? error.message : String(error);
				const message =
					`Failed to delete process definition ${describe(pd)}: ${reason}. ` +
					(deleted.length
						? `Already deleted (${deleted.length}): ${deleted.join(", ")}. `
						: "No process definitions were deleted. ") +
					(cleanups.length
						? `History cleanup batch operations: ${cleanups.join(", ")}. `
						: "") +
					`Not attempted: ${notAttempted}.`;
				// Keep the typed error (code, problem) so --json scripts can
				// still classify the failure.
				if (isC8ctlError(error)) {
					throw new C8ctlError(error.code, message, {
						...(error.field !== undefined && { field: error.field }),
						...(error.problem !== undefined && { problem: error.problem }),
						details: {
							...error.details,
							deleted,
							failed: String(pd.processDefinitionKey),
							notAttempted,
						},
						cause: error,
					});
				}
				throw new Error(message, { cause: error });
			}
			rows.push({
				Key: pd.processDefinitionKey,
				"Process ID": pd.processDefinitionId,
				Version: pd.version,
				"Tenant ID": pd.tenantId,
				Status: "deleted",
				...(historyCleanupKey(result) && {
					"History Cleanup": historyCleanupKey(result),
				}),
			});
		}
		return {
			kind: "list",
			items: rows,
			emptyMessage: "No process definitions deleted",
		};
	},
);
