/**
 * Message commands: the CLI bindings of the publishMessage and
 * correlateMessage services.
 */

import { isC8ctlError } from "../core/index.ts";
import {
	clusterInputOf,
	defineCommand,
	defineServiceCommand,
} from "../framework/index.ts";
import {
	correlateMessage,
	correlateMessageRequest,
	publishMessage,
	publishMessageRequest,
} from "../services/index.ts";
import { parseVariablesFlag } from "../utils/index.ts";
import {
	outcomeUnknownHints,
	PUBLISH_MESSAGE_OUTCOME_CHECK,
} from "./helpers/outcome-unknown.ts";

/**
 * Publish message
 */
export const publishMessageCommand = defineServiceCommand(
	"publish",
	"message",
	{
		toInput: (flags, args) => ({
			name: args.name,
			correlationKey: flags.correlationKey,
			variables: flags.variables
				? parseVariablesFlag({ raw: flags.variables })
				: undefined,
			timeToLive: flags.timeToLive ? parseInt(flags.timeToLive, 10) : undefined,
		}),
		dryRun: { command: "publish message", request: publishMessageRequest },
		service: publishMessage,
		render: (_message, { name }) => ({
			kind: "success",
			message: `Message '${name}' published`,
		}),
		errorHints: outcomeUnknownHints(PUBLISH_MESSAGE_OUTCOME_CHECK),
	},
);

/**
 * Correlate message — synchronous correlation via POST /messages/correlation.
 * Unlike publish, the message is not buffered: it either correlates to a
 * waiting subscription immediately or the request fails with 404.
 */
export const correlateMessageCommand = defineCommand(
	"correlate",
	"message",
	async (ctx, flags, args) => {
		const input = {
			name: args.name,
			correlationKey: flags.correlationKey || "",
			variables: flags.variables
				? parseVariablesFlag({ raw: flags.variables })
				: undefined,
		};

		const dr = ctx.dryRun({
			command: "correlate message",
			profile: ctx.profile,
			...correlateMessageRequest(input, ctx.tenantId),
		});
		if (dr) return dr;

		try {
			const result = await correlateMessage(
				{ ...input, ...clusterInputOf(ctx) },
				{},
			);
			return {
				kind: "get",
				data: {
					messageKey: result.messageKey,
					processInstanceKey: result.processInstanceKey,
					tenantId: result.tenantId,
				},
				message: `Message '${input.name}' correlated to process instance ${result.processInstanceKey}`,
			};
		} catch (error) {
			if (isC8ctlError(error) && error.code === "not-found") {
				throw new Error(
					`No matching subscription for message '${input.name}' with correlation key '${input.correlationKey}'. ` +
						"Check the message name and correlation key, or use 'c8ctl publish message' with a positive --timeToLive (milliseconds) to buffer the message until a subscription opens.",
				);
			}
			throw error;
		}
	},
);
