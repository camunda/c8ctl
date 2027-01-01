/**
 * Incident services: list, get, resolve.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import { stateOrDefault } from "../utils/index.ts";
import { callOperation } from "./operations.ts";
import {
	type SearchIncidentsInput,
	searchIncidents,
	searchIncidentsRequest,
} from "./search.ts";

type Incident = Awaited<ReturnType<CamundaClient["getIncident"]>>;

/**
 * `list incident` takes the same filters as `search incident`, including
 * `includeCalled`, with a default state.
 */
export interface ListIncidentsInput
	extends Omit<SearchIncidentsInput, "localState"> {
	/** Incident state. Default: `ACTIVE`; `any` removes the state filter. */
	state?: string;
}

/** The state `listIncidents` keeps when the input names none. */
export const DEFAULT_INCIDENT_STATE = "ACTIVE";

function withDefaultState(input: ListIncidentsInput): SearchIncidentsInput {
	// Camunda 8.8 accepts no filter with `includeCalled`, so the default state
	// is matched here. A state the caller names is sent.
	if (input.includeCalled && !input.state) {
		return { ...input, state: undefined, localState: DEFAULT_INCIDENT_STATE };
	}
	return {
		...input,
		state: stateOrDefault(input.state, DEFAULT_INCIDENT_STATE),
	};
}

/** The search request `listIncidents` sends. */
export function listIncidentsRequest(
	input: ListIncidentsInput,
	tenantId: string | undefined,
) {
	return searchIncidentsRequest(withDefaultState(input), tenantId);
}

export async function listIncidents(
	input: ListIncidentsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: Incident[] }> {
	return searchIncidents({ ...input, ...withDefaultState(input) }, ctx);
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
