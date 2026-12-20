/**
 * Incident services: list, get, resolve.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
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

/** Alias of the generated `getIncident` operation (`callOperation`). */
export function getIncident(
	input: IncidentKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<Incident> {
	const { incidentKey, ...cluster } = input;
	return callOperation(
		{ ...cluster, operation: "getIncident", input: { incidentKey } },
		ctx,
	);
}

/** Alias of the generated `resolveIncident` operation (`callOperation`). */
export async function resolveIncident(
	input: IncidentKeyInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ incidentKey: string }> {
	const { incidentKey, ...cluster } = input;
	await callOperation(
		{ ...cluster, operation: "resolveIncident", input: { incidentKey } },
		ctx,
	);
	return { incidentKey };
}
