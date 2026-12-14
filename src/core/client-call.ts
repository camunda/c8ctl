/**
 * A `CamundaClient` call as one value: the method (an SDK operation) and its
 * input. A service sends it with `sendClientCall`, and the CLI previews the
 * same value for `--dry-run`, so the preview cannot drift from the request
 * that is sent.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { OperationId } from "@camunda8/orchestration-cluster-api/operations";
import { callCluster } from "./cluster-errors.ts";
import type { C8ctlContext } from "./context.ts";
import { assertNoDotSegmentOperationParams } from "./path-params.ts";

/** An SDK operation that is a `CamundaClient` method. */
export type ClientOperation = OperationId & keyof CamundaClient;

/** The input of a client method: body, path and query parameters in one object. */
export type ClientCallInput<Op extends ClientOperation> = Parameters<
	CamundaClient[Op]
>[0];

export type ClientCallResult<Op extends ClientOperation> = Awaited<
	ReturnType<CamundaClient[Op]>
>;

export interface ClientCall<Op extends ClientOperation = ClientOperation> {
	readonly operation: Op;
	readonly input: ClientCallInput<Op>;
	/** For reads: how long to wait for eventually consistent data. */
	readonly consistency?: { waitUpToMs: number };
}

/** A client call; `input` is checked against the client method. */
export function clientCall<Op extends ClientOperation>(
	operation: Op,
	input: ClientCallInput<Op>,
	consistency?: { waitUpToMs: number },
): ClientCall<Op> {
	return { operation, input, ...(consistency && { consistency }) };
}

/**
 * Start a client call, without error mapping.
 *
 * @throws {C8ctlError} `invalid-input` for a `.` or `..` path parameter,
 *   before anything is sent.
 */
export function invokeClientCall<Op extends ClientOperation>(
	client: CamundaClient,
	call: ClientCall<Op>,
): Promise<ClientCallResult<Op>> {
	const { operation, input, consistency } = call;
	assertNoDotSegmentOperationParams(operation, input);
	const args = consistency ? [input, { consistency }] : [input];
	return Reflect.apply(client[operation], client, args);
}

/**
 * Send a client call; failures become `C8ctlError`s and `ctx.signal`
 * cancels the request (see `callCluster`).
 */
export function sendClientCall<Op extends ClientOperation>(
	client: CamundaClient,
	call: ClientCall<Op>,
	ctx: Pick<C8ctlContext, "signal">,
): Promise<ClientCallResult<Op>> {
	return callCluster(() => invokeClientCall(client, call), ctx);
}
