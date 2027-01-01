/**
 * Incident commands — CLI bindings of the incident services.
 *
 * `get incident` and `resolve incident` are generated operations declared
 * in the registry (`resourceOperations`), with no handler here.
 */

import { defineServiceCommand } from "../framework/index.ts";
import {
	DEFAULT_INCIDENT_STATE,
	listIncidents,
	listIncidentsRequest,
} from "../services/index.ts";
import { defaultStateCriteria } from "../utils/index.ts";

/**
 * List incidents
 */
export const listIncidentsCommand = defineServiceCommand("list", "incident", {
	toInput: (flags, _args, scope) => ({
		state: flags.state,
		processInstanceKey: flags.processInstanceKey,
		includeCalled: flags.includeCalled,
		processDefinitionKey: flags.processDefinitionKey,
		errorType: flags.errorType,
		errorMessage: flags.errorMessage,
		processDefinitionId:
			flags.id || flags.processDefinitionId || flags.bpmnProcessId,
		ierrorMessage: flags.ierrorMessage,
		iid: flags.iid,
		between: scope.between,
		dateField: scope.dateField,
		limit: scope.limit,
	}),
	dryRun: { command: "list incidents", request: listIncidentsRequest },
	service: listIncidents,
	defaultCriteria: ({ state }) =>
		defaultStateCriteria("Incidents", state, DEFAULT_INCIDENT_STATE),
	render: ({ items }) => ({
		kind: "list",
		items: items.map((incident) => ({
			Key: incident.incidentKey,
			Type: incident.errorType,
			Message: incident.errorMessage?.substring(0, 50) || "",
			State: incident.state,
			Created: incident.creationTime || "-",
			"Process Instance": incident.processInstanceKey,
			"Tenant ID": incident.tenantId,
		})),
		emptyMessage: "No incidents found",
	}),
});
