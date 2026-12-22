/**
 * Secret services: list.
 *
 * Only the `camunda.secrets.*` references are read, never the values.
 */

import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { clientCall, connect, sendClientCall } from "../core/index.ts";

export interface SecretList {
	/** References of the form `camunda.secrets.<name>`. */
	references: string[];
}

/** The request `listSecrets` sends. */
export function listSecretsRequest() {
	return clientCall("listSecrets", {});
}

/**
 * List the secret references the caller may read (Camunda 8.10+).
 *
 * @throws {C8ctlError} `not-found` when the cluster has no secrets
 *   endpoint; the codes of `callCluster` otherwise.
 */
export async function listSecrets(
	input: ClusterInput,
	ctx: C8ctlContext = {},
): Promise<SecretList> {
	const { client } = await connect(input.target, ctx);
	const { references } = await sendClientCall(
		client,
		listSecretsRequest(),
		ctx,
	);
	return { references };
}
