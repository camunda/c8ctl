/**
 * Message services: publish and correlate.
 */

import {
	type CamundaClient,
	TenantId,
} from "@camunda8/orchestration-cluster-api";
import type {
	C8ctlContext,
	ClusterInput,
	OperationRequest,
} from "../core/index.ts";
import { brandInput, C8ctlError, callCluster, connect } from "../core/index.ts";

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
	const body: Record<string, unknown> = {
		name: input.name,
		tenantId,
		correlationKey: input.correlationKey || "",
	};
	if (input.variables !== undefined) body.variables = input.variables;
	if (input.timeToLive !== undefined) {
		if (Number.isNaN(input.timeToLive) || input.timeToLive < 0) {
			throw new C8ctlError(
				"invalid-input",
				"--timeToLive must be a non-negative integer (milliseconds)",
				{ field: "timeToLive" },
			);
		}
		body.timeToLive = input.timeToLive;
	}
	return { operation: "publishMessage", body } satisfies OperationRequest;
}

export async function publishMessage(
	input: PublishMessageInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<PublishedMessage> {
	const { client, defaultTenantId } = connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	// Validates the input before anything is sent.
	publishMessageRequest(input, tenantId);
	return callCluster(
		() =>
			client.publishMessage({
				name: input.name,
				...(tenantId !== undefined && {
					tenantId: brandInput("tenantId", tenantId, TenantId.assumeExists),
				}),
				correlationKey: input.correlationKey || "",
				...(input.variables !== undefined && { variables: input.variables }),
				...(input.timeToLive !== undefined && {
					timeToLive: input.timeToLive,
				}),
			}),
		ctx,
	);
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
	const body: Record<string, unknown> = {
		name: input.name,
		tenantId,
		correlationKey: input.correlationKey || "",
	};
	if (input.variables !== undefined) body.variables = input.variables;
	return { operation: "correlateMessage", body } satisfies OperationRequest;
}

/**
 * Correlate a message to a waiting subscription. Unlike publish, the message
 * is not buffered: with no matching subscription the call fails with
 * `not-found`.
 */
export async function correlateMessage(
	input: CorrelateMessageInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<CorrelatedMessage> {
	const { client, defaultTenantId } = connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	return callCluster(
		() =>
			client.correlateMessage({
				name: input.name,
				...(tenantId !== undefined && {
					tenantId: brandInput("tenantId", tenantId, TenantId.assumeExists),
				}),
				correlationKey: input.correlationKey || "",
				...(input.variables !== undefined && { variables: input.variables }),
			}),
		ctx,
	);
}
