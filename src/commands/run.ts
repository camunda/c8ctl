/**
 * Run command — deploy a BPMN file and start a process instance in one step.
 *
 * Per #288, the body lives directly in the `defineCommand` handler:
 * dry-run preview via the context's `ctx.dryRun()` helper, validation
 * up-front, and `throw` on every error path so the framework's
 * `handleCommandError` wrapper owns process termination.
 */

import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { resolveTenantId } from "../core/index.ts";
import { clusterInputOf, defineCommand } from "../framework/index.ts";
import {
	callOperation,
	ProcessDefinitionId,
	TenantId,
} from "../services/index.ts";
import { extractProcessId, parseVariablesFlag } from "../utils/index.ts";
import {
	outcomeUnknownHints,
	RUN_OUTCOME_CHECK,
} from "./helpers/outcome-unknown.ts";

// ─── defineCommand ───────────────────────────────────────────────────────────

/**
 * Side-effectful: deploys a BPMN file and creates a process instance,
 * logging progress inline. Self-rendering, so returns `{ kind: "none" }`.
 */
export const runCommand = defineCommand(
	"run",
	"",
	async (ctx, flags) => {
		const path = ctx.resource;

		// Dry-run preview comes first, mirroring the pre-#288 order pinned by
		// `tests/unit/form-topology-run-behaviour.test.ts`. It lists both
		// requests `run` sends: the deployment, then the process instance.
		const dr = ctx.dryRun({
			command: "run",
			profile: ctx.profile,
			requests: [
				{ operation: "createDeployment", body: { path } },
				{
					operation: "createProcessInstance",
					body: { variables: flags.variables, businessId: flags.businessId },
				},
			],
		});
		if (dr) return dr;

		// Validate file extension unless --force is set.
		// `run` deploys and starts a process instance, which requires a BPMN
		// process ID — only .bpmn files are valid here.
		const ext = extname(path);
		if (!flags.force && ext !== ".bpmn") {
			throw new Error(
				`run requires a .bpmn file (got "${ext || "<no extension>"}"). ` +
					`Use "c8 deploy" for other resource types, or --force to override.`,
			);
		}

		// Parse --variables up-front, before any I/O. Pre-#288 this happened
		// after the deploy network call, which made the bad-JSON path
		// untestable in unit tests and wasted a deploy round-trip on a
		// user-fixable input error. Validate at the boundary, where it
		// belongs.
		let variables: Record<string, unknown> | undefined;
		if (flags.variables !== undefined) {
			variables = parseVariablesFlag({ raw: flags.variables });
		}

		// Read BPMN file and extract process ID.
		const content = readFileSync(path, "utf-8");
		const processId = extractProcessId(content);
		if (!processId) {
			throw new Error("Could not extract process ID from BPMN file");
		}

		const { logger } = ctx;
		const tenantId = resolveTenantId(ctx.profile);
		const cluster = { ...clusterInputOf(ctx), tenantId };

		logger.info(`Deploying ${path}...`);

		// Deploy the BPMN file. Convert to a File object with the correct
		// MIME type so the multipart boundary the SDK builds is well-formed.
		const fileName = basename(path) || "process.bpmn";
		const deployResult = await callOperation(
			{
				...cluster,
				operation: "createDeployment",
				input: {
					tenantId: TenantId.assumeExists(tenantId),
					resources: [
						new File([Buffer.from(content)], fileName, {
							type: "application/xml",
						}),
					],
				},
			},
			{},
		);
		logger.success(
			"Deployment successful",
			deployResult.deploymentKey.toString(),
			{ dataFollows: true },
		);

		// Create process instance.
		logger.info(`Creating process instance for ${processId}...`);
		const createResult = await callOperation(
			{
				...cluster,
				operation: "createProcessInstance",
				input: {
					processDefinitionId: ProcessDefinitionId.assumeExists(processId),
					tenantId: TenantId.assumeExists(tenantId),
					...(variables !== undefined && { variables }),
					...(flags.businessId !== undefined && {
						businessId: flags.businessId,
					}),
				},
			},
			{},
		);
		logger.success("Process instance created", createResult.processInstanceKey);

		return { kind: "none" };
	},
	{ errorHints: outcomeUnknownHints(RUN_OUTCOME_CHECK) },
);
