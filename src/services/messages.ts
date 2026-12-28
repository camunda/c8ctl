/**
 * Message services: publish, correlate.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	C8ctlError,
	clientCall,
	connect,
	sendClientCall,
	TenantId,
} from "../core/index.ts";

type PublishedMessage = Awaited<ReturnType<CamundaClient["publishMessage"]>>;
type CorrelatedMessage = Awaited<ReturnType<CamundaClient["correlateMessage"]>>;

export interface PublishMessageInput {
	name: string;
	/** Default: an empty correlation key. */
	correlationKey?: string;
	variables?: Record<string, unknown>;
	/** Buffer time in milliseconds; a non-negative integer. */
	timeToLive?: number;
}

/** The request `publishMessage` sends. */
export function publishMessageRequest(
	input: PublishMessageInput,
	tenantId: string | undefined,
) {
	if (
		input.timeToLive !== undefined &&
		(Number.isNaN(input.timeToLive) || input.timeToLive < 0)
	) {
		throw new C8ctlError(
			"invalid-input",
			"--timeToLive must be a non-negative integer (milliseconds)",
			{ field: "timeToLive" },
		);
	}
	return clientCall("publishMessage", {
		name: input.name,
		...(tenantId !== undefined && {
			tenantId: brandInput("tenantId", tenantId, TenantId.assumeExists),
		}),
		correlationKey: input.correlationKey || "",
		...(input.variables !== undefined && { variables: input.variables }),
		...(input.timeToLive !== undefined && { timeToLive: input.timeToLive }),
	});
}

export async function publishMessage(
	input: PublishMessageInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<PublishedMessage> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	return sendClientCall(client, publishMessageRequest(input, tenantId), ctx);
}

export interface CorrelateMessageInput {
	name: string;
	/** Default: an empty correlation key. */
	correlationKey?: string;
	variables?: Record<string, unknown>;
}

/** The request `correlateMessage` sends. */
export function correlateMessageRequest(
	input: CorrelateMessageInput,
	tenantId: string | undefined,
) {
	return clientCall("correlateMessage", {
		name: input.name,
		...(tenantId !== undefined && {
			tenantId: brandInput("tenantId", tenantId, TenantId.assumeExists),
		}),
		correlationKey: input.correlationKey || "",
		...(input.variables !== undefined && { variables: input.variables }),
	});
}

/**
 * Correlate a message to a matching subscription. Unlike publish, the
 * message is not buffered.
 *
 * @throws {C8ctlError} `not-found` when no subscription matches the
 *   message; the codes of `callCluster` otherwise.
 */
export async function correlateMessage(
	input: CorrelateMessageInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<CorrelatedMessage> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	return sendClientCall(client, correlateMessageRequest(input, tenantId), ctx);
}
