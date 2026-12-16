/**
 * Incident services: list, get, resolve.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { clientCall, connect, sendClientCall } from "../core/index.ts";
import { callOperation } from "./operations.ts";
import {
	type SearchIncidentsInput,
	searchIncidents,
	searchIncidentsRequest,
} from "./search.ts";

type Incident = Awaited<ReturnType<CamundaClient["getIncident"]>>;

/**
 * `list incident` takes the same filters as `search incident`, except
 * `includeCalled`.
 */
export type ListIncidentsInput = Omit<SearchIncidentsInput, "includeCalled">;

/** The search request `listIncidents` sends. */
export function listIncidentsRequest(
	input: ListIncidentsInput,
	tenantId: string | undefined,
) {
	return searchIncidentsRequest(input, tenantId);
}

export async function listIncidents(
	input: ListIncidentsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Incident[] }> {
	return searchIncidents(input, ctx);
}

export interface IncidentKeyInput {
	incidentKey: string;
}

export function getIncidentRequest(input: IncidentKeyInput) {
	return clientCall(
		"getIncident",
		{ incidentKey: input.incidentKey },
		{ waitUpToMs: 0 },
	);
}

export async function getIncident(
	input: IncidentKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<Incident> {
	return callOperation(
		{
			...input,
			operation: "getIncident",
			input: { incidentKey: input.incidentKey },
		},
		ctx,
	);
}

export function resolveIncidentRequest(input: IncidentKeyInput) {
	return clientCall("resolveIncident", {
		incidentKey: input.incidentKey,
	});
}

export async function resolveIncident(
	input: IncidentKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ incidentKey: string }> {
	const { client } = connect(input.target, ctx);
	await sendClientCall(client, resolveIncidentRequest(input), ctx);
	return { incidentKey: input.incidentKey };
}
