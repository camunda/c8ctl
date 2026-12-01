/**
 * Message commands
 */

import { TenantId } from "@camunda8/orchestration-cluster-api";
import { isRecord, resolveTenantId } from "../core/index.ts";
import { defineCommand } from "../framework/index.ts";
import { parseVariablesFlag } from "../utils/index.ts";

/**
 * Publish message
 */
export const publishMessageCommand = defineCommand(
	"publish",
	"message",
	async (ctx, flags, args) => {
		const { client, profile } = ctx;
		const name = args.name;
		const tenantId = resolveTenantId(profile);

		const body: Record<string, unknown> = {
			name,
			tenantId,
			correlationKey: flags.correlationKey || "",
		};
		let variables: Record<string, unknown> | undefined;
		if (flags.variables) {
			variables = parseVariablesFlag({ raw: flags.variables });
			body.variables = variables;
		}
		const timeToLive = flags.timeToLive
			? parseInt(flags.timeToLive, 10)
			: undefined;
		if (timeToLive !== undefined) {
			if (Number.isNaN(timeToLive) || timeToLive < 0) {
				throw new Error(
					"--timeToLive must be a non-negative integer (milliseconds)",
				);
			}
			body.timeToLive = timeToLive;
		}

		const dr = ctx.dryRun({
			command: "publish message",
			method: "POST",
			endpoint: "/messages/publication",
			profile,
			body,
		});
		if (dr) return dr;

		await client.publishMessage({
			name,
			...(tenantId !== undefined && {
				tenantId: TenantId.assumeExists(tenantId),
			}),
			correlationKey: flags.correlationKey || "",
			...(variables !== undefined && { variables }),
			...(timeToLive !== undefined && { timeToLive }),
		});
		return { kind: "success", message: `Message '${name}' published` };
	},
);

/** Extract HTTP status code from an unknown error (SDK errors expose statusCode or status). */
function getErrorStatus(error: unknown): number | undefined {
	if (isRecord(error)) {
		if (typeof error.statusCode === "number") return error.statusCode;
		if (typeof error.status === "number") return error.status;
	}
	return undefined;
}

/**
 * Correlate message — synchronous correlation via POST /messages/correlation.
 * Unlike publish, the message is not buffered: it either correlates to a
 * waiting subscription immediately or the request fails with 404.
 */
export const correlateMessageCommand = defineCommand(
	"correlate",
	"message",
	async (ctx, flags, args) => {
		const { profile } = ctx;
		const name = args.name;
		const tenantId = resolveTenantId(profile);
		const correlationKey = flags.correlationKey || "";

		const body: Record<string, unknown> = { name, tenantId, correlationKey };
		let variables: Record<string, unknown> | undefined;
		if (flags.variables) {
			variables = parseVariablesFlag({ raw: flags.variables });
			body.variables = variables;
		}

		const dr = ctx.dryRun({
			command: "correlate message",
			method: "POST",
			endpoint: "/messages/correlation",
			profile,
			body,
		});
		if (dr) return dr;

		try {
			const result = await ctx.client.correlateMessage({
				name,
				...(tenantId !== undefined && {
					tenantId: TenantId.assumeExists(tenantId),
				}),
				correlationKey,
				...(variables !== undefined && { variables }),
			});
			return {
				kind: "get",
				data: {
					messageKey: result.messageKey,
					processInstanceKey: result.processInstanceKey,
					tenantId: result.tenantId,
				},
				message: `Message '${name}' correlated to process instance ${result.processInstanceKey}`,
			};
		} catch (error) {
			if (getErrorStatus(error) === 404) {
				throw new Error(
					`No process instance is waiting for message '${name}' with correlation key '${correlationKey}'. ` +
						"Check the message name and correlation key, or use 'c8ctl publish message' with a positive --timeToLive (milliseconds) to buffer the message until a subscription opens.",
				);
			}
			throw error;
		}
	},
);
