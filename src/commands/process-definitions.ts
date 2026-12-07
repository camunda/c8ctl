/**
 * Process definition commands — CLI bindings of the process definition
 * services.
 */

import {
	type ProcessDefinitionId,
	type ProcessDefinitionKey,
	type suspendProcessDefinitionsInput,
	TenantId,
} from "@camunda8/orchestration-cluster-api";
import {
	clusterInputOf,
	defineCommand,
	defineServiceCommand,
} from "../framework/index.ts";
import {
	callOperation,
	getProcessDefinition,
	getProcessDefinitionRequest,
	getProcessDefinitionXml,
	getProcessDefinitionXmlRequest,
	listProcessDefinitions,
	listProcessDefinitionsRequest,
} from "../services/index.ts";
import { suspensionRows } from "../utils/index.ts";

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
 * List process definitions
 */
export const listProcessDefinitionsCommand = defineServiceCommand(
	"list",
	"process-definition",
	{
		toInput: (_flags, _args, scope) => ({ limit: scope.limit }),
		dryRun: {
			command: "list process-definitions",
			request: listProcessDefinitionsRequest,
		},
		service: listProcessDefinitions,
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
