/**
 * Topology services: get.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { callOperation } from "./operations.ts";

type Topology = Awaited<ReturnType<CamundaClient["getTopology"]>>;

export function getTopologyRequest() {
	return { operation: "getTopology" as const };
}

export async function getTopology(
	input: ClusterInput,
	ctx: C8ctlContext = {},
): Promise<Topology> {
	return callOperation(
		{ ...input, operation: "getTopology", input: undefined },
		ctx,
	);
}
