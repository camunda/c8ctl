/**
 * Search services: process definitions, process instances, user tasks,
 * incidents, jobs, variables, wait states, element instances, message
 * subscriptions.
 *
 * String filters take `*` and `?` wildcards. The `i…` inputs (e.g. `iid`,
 * `iname`) match case-insensitively; the API cannot, so these searches
 * fetch larger pages and filter the results here.
 */

import type {
	ElementInstanceResult,
	ElementInstanceWaitStateResult,
	IncidentResult,
	JobSearchResult,
	MessageSubscriptionResult,
	ProcessDefinitionResult,
	ProcessInstanceResult,
	UserTaskResult,
	VariableSearchResult,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	brandInput,
	C8ctlError,
	callCluster,
	connect,
	DEFAULT_PAGE_SIZE,
	fetchAllPages,
	ProcessInstanceKey,
} from "../core/index.ts";
import {
	betweenFilterEntry,
	hasUnescapedWildcard,
	matchesCaseInsensitive,
	matchesCaseSensitive,
	toStringFilter,
} from "../utils/index.ts";

/** Max page size for case-insensitive search (client-side filtering needs broader result set) */
const CI_PAGE_SIZE = 1000;

const toBigIntSafe = (value: unknown): bigint => {
	try {
		return BigInt(String(value));
	} catch {
		return 0n;
	}
};

function applyBetween(
	filter: Record<string, unknown>,
	input: { between?: string; dateField?: string },
	defaultField: string,
) {
	const entry = betweenFilterEntry({
		between: input.between,
		dateField: input.dateField,
		defaultField,
	});
	if (entry) filter[entry.field] = entry.filter;
}

// ─── process definitions ─────────────────────────────────────────────────────

export interface SearchProcessDefinitionsInput {
	processDefinitionId?: string;
	name?: string;
	version?: number;
	/** Process definition key. */
	key?: string;
	/** Process definition ID, case-insensitive. */
	iid?: string;
	/** Name, case-insensitive. */
	iname?: string;
	/** Maximum number of results. Default: all. */
	limit?: number;
	/**
	 * Keep the server's order: send no sort and do not reorder, so the
	 * server decides which definitions a limit keeps. Default: newest first.
	 */
	serverOrder?: boolean;
	/** Only the latest version of each process definition (per tenant). */
	latestVersion?: boolean;
}

export function searchProcessDefinitionsRequest(
	input: SearchProcessDefinitionsInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.processDefinitionId) {
		filter.processDefinitionId = toStringFilter(input.processDefinitionId);
	}
	if (input.name) filter.name = toStringFilter(input.name);
	if (input.version !== undefined) filter.version = input.version;
	if (input.key) filter.processDefinitionKey = input.key;
	if (input.latestVersion) filter.isLatestVersion = true;
	// The API rejects a sort by version or key together with
	// `isLatestVersion`, so `searchProcessDefinitions` sorts those itself.
	if (input.serverOrder || input.latestVersion) {
		return {
			operation: "searchProcessDefinitions" as const,
			body: { filter },
		};
	}
	return {
		operation: "searchProcessDefinitions" as const,
		// Newest first, so that a limit keeps the newest definitions.
		body: {
			filter,
			sort: [
				{ field: "version" as const, order: "DESC" as const },
				{ field: "processDefinitionKey" as const, order: "DESC" as const },
			],
		},
	};
}

/** Newest first: by version, then by key, both descending (unless `serverOrder`). */
export async function searchProcessDefinitions(
	input: SearchProcessDefinitionsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ProcessDefinitionResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchProcessDefinitionsRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const caseInsensitive = !!(input.iid || input.iname);
	// If c8ctl filters or sorts the items itself, fetch all and limit the
	// matches.
	const sortedHere = input.latestVersion && !input.serverOrder;
	const maxItems = caseInsensitive || sortedHere ? undefined : input.limit;
	let items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchProcessDefinitions(f, opts),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				maxItems,
				signal,
				{ ignoreTotal: input.latestVersion },
			),
		ctx,
	);

	if (items.length && !input.serverOrder) {
		items = [...items].sort((left, right) => {
			const versionDelta =
				(Number(right.version) || 0) - (Number(left.version) || 0);
			if (versionDelta !== 0) return versionDelta;

			const leftKey = toBigIntSafe(left.processDefinitionKey);
			const rightKey = toBigIntSafe(right.processDefinitionKey);
			if (leftKey === rightKey) return 0;
			return rightKey > leftKey ? 1 : -1;
		});
	}

	if (caseInsensitive) {
		items = items.filter((pd) => {
			if (
				input.iid &&
				!matchesCaseInsensitive(pd.processDefinitionId, input.iid)
			)
				return false;
			if (input.iname && !matchesCaseInsensitive(pd.name, input.iname))
				return false;
			return true;
		});
	}
	return { items: items.slice(0, input.limit) };
}

// ─── process instances ───────────────────────────────────────────────────────

export interface SearchProcessInstancesInput {
	processDefinitionId?: string;
	businessId?: string;
	processDefinitionKey?: string;
	state?: string;
	/** Process definition version. */
	version?: number;
	/** Process instance key. */
	key?: string;
	parentProcessInstanceKey?: string;
	/** Process definition ID, case-insensitive. */
	iid?: string;
	/** Date range `<from>..<to>`, e.g. `2024-01-01..2024-01-31` or `2024-01-01..`. */
	between?: string;
	/** Date field `between` filters on. Default: `startDate`. */
	dateField?: string;
	/** Maximum number of results. Default: all. */
	limit?: number;
}

export function searchProcessInstancesRequest(
	input: SearchProcessInstancesInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.processDefinitionId) {
		filter.processDefinitionId = toStringFilter(input.processDefinitionId);
	}
	if (input.businessId) filter.businessId = toStringFilter(input.businessId);
	if (input.processDefinitionKey) {
		filter.processDefinitionKey = input.processDefinitionKey;
	}
	if (input.version !== undefined) {
		filter.processDefinitionVersion = input.version;
	}
	if (input.state) filter.state = input.state;
	if (input.key) filter.processInstanceKey = input.key;
	if (input.parentProcessInstanceKey) {
		filter.parentProcessInstanceKey = input.parentProcessInstanceKey;
	}
	applyBetween(filter, input, "startDate");
	return {
		operation: "searchProcessInstances" as const,
		body: { filter },
	};
}

export async function searchProcessInstances(
	input: SearchProcessInstancesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ProcessInstanceResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchProcessInstancesRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const caseInsensitive = !!input.iid;
	// If c8ctl filters the items itself, fetch all and limit the matches.
	const maxItems = caseInsensitive ? undefined : input.limit;
	let items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchProcessInstances(f, opts),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				maxItems,
				signal,
			),
		ctx,
	);

	if (caseInsensitive) {
		items = items.filter((pi) => {
			if (
				input.iid &&
				!matchesCaseInsensitive(pi.processDefinitionId, input.iid)
			)
				return false;
			return true;
		});
	}
	return { items: items.slice(0, input.limit) };
}

// ─── user tasks ──────────────────────────────────────────────────────────────

export interface SearchUserTasksInput {
	state?: string;
	assignee?: string;
	processInstanceKey?: string;
	processDefinitionKey?: string;
	elementId?: string;
	/** Assignee, case-insensitive. */
	iassignee?: string;
	/** Date range `<from>..<to>`, e.g. `2024-01-01..2024-01-31` or `2024-01-01..`. */
	between?: string;
	/** Date field `between` filters on. Default: `creationDate`. */
	dateField?: string;
	/** Maximum number of results. Default: all. */
	limit?: number;
}

export function searchUserTasksRequest(
	input: SearchUserTasksInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.state) filter.state = input.state;
	if (input.assignee) filter.assignee = toStringFilter(input.assignee);
	if (input.processInstanceKey) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.processDefinitionKey) {
		filter.processDefinitionKey = input.processDefinitionKey;
	}
	if (input.elementId) filter.elementId = input.elementId;
	applyBetween(filter, input, "creationDate");
	return { operation: "searchUserTasks" as const, body: { filter } };
}

export async function searchUserTasks(
	input: SearchUserTasksInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: UserTaskResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchUserTasksRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const caseInsensitive = !!input.iassignee;
	// If c8ctl filters the items itself, fetch all and limit the matches.
	const maxItems = caseInsensitive ? undefined : input.limit;
	let items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchUserTasks(f, opts),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				maxItems,
				signal,
			),
		ctx,
	);

	if (caseInsensitive) {
		items = items.filter((task) => {
			if (
				input.iassignee &&
				!matchesCaseInsensitive(task.assignee, input.iassignee)
			)
				return false;
			return true;
		});
	}
	return { items: items.slice(0, input.limit) };
}

// ─── incidents ───────────────────────────────────────────────────────────────

export interface SearchIncidentsInput {
	state?: string;
	/** Like `state`, but matched here instead of sent to the cluster. */
	localState?: string;
	processInstanceKey?: string;
	processDefinitionKey?: string;
	errorType?: string;
	errorMessage?: string;
	processDefinitionId?: string;
	/** Error message, case-insensitive. */
	ierrorMessage?: string;
	/** Process definition ID, case-insensitive. */
	iid?: string;
	/** Creation time range `<from>..<to>`, e.g. `2024-01-01..2024-01-31` or `2024-01-01..`. */
	between?: string;
	/** Date field `between` filters on. Incidents support only `creationTime`. */
	dateField?: string;
	/** Also the incidents of the process and decision instances that
	 *  `processInstanceKey` called. Requires `processInstanceKey`. */
	includeCalled?: boolean;
	/** Maximum number of results. Default: all. */
	limit?: number;
}

/**
 * The incident API has no `$like` filter for `errorMessage`, so a wildcard
 * error message is matched here instead of sent.
 */
function errorMessageHasWildcard(input: SearchIncidentsInput): boolean {
	return !!(input.errorMessage && hasUnescapedWildcard(input.errorMessage));
}

export function searchIncidentsRequest(
	input: SearchIncidentsInput,
	tenantId: string | undefined,
) {
	if (input.includeCalled && !input.processInstanceKey) {
		throw new C8ctlError(
			"invalid-input",
			"--includeCalled requires --processInstanceKey",
			{ field: "processInstanceKey" },
		);
	}
	// With includeCalled, the root instance in the endpoint path also scopes
	// the tenant: called instances run in the tenant of their caller.
	const filter: Record<string, unknown> = input.includeCalled
		? {}
		: { tenantId };
	if (input.state) filter.state = input.state;
	if (input.processInstanceKey && !input.includeCalled) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.processDefinitionKey) {
		filter.processDefinitionKey = input.processDefinitionKey;
	}
	if (input.errorType) filter.errorType = input.errorType;
	if (input.errorMessage && !errorMessageHasWildcard(input)) {
		filter.errorMessage = input.errorMessage;
	}
	if (input.processDefinitionId) {
		filter.processDefinitionId = toStringFilter(input.processDefinitionId);
	}
	if (input.dateField?.trim() && input.dateField !== "creationTime") {
		throw new C8ctlError(
			"invalid-input",
			`Invalid --dateField value "${input.dateField}" for incidents: the only supported date field is creationTime`,
			{ field: "dateField" },
		);
	}
	applyBetween(filter, input, "creationTime");
	if (input.includeCalled) {
		// Camunda 8.8 accepts no filter on this endpoint, not even an empty one.
		return {
			operation: "searchProcessInstanceIncidents" as const,
			pathParams: { processInstanceKey: input.processInstanceKey ?? "" },
			body: Object.keys(filter).length > 0 ? { filter } : {},
		};
	}
	return { operation: "searchIncidents" as const, body: { filter } };
}

export async function searchIncidents(
	input: SearchIncidentsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: IncidentResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchIncidentsRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const wildcardMessage = errorMessageHasWildcard(input);
	const caseInsensitive = !!(
		input.ierrorMessage ||
		input.iid ||
		input.localState ||
		wildcardMessage
	);
	const rootKey = input.includeCalled
		? brandInput(
				"processInstanceKey",
				input.processInstanceKey ?? "",
				ProcessInstanceKey.assumeExists,
			)
		: undefined;
	// If c8ctl filters the items itself, fetch all and limit the matches.
	const maxItems = caseInsensitive ? undefined : input.limit;
	let items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) =>
					rootKey
						? client.searchProcessInstanceIncidents(
								{ ...f, processInstanceKey: rootKey },
								opts,
							)
						: client.searchIncidents(f, opts),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				maxItems,
				signal,
			),
		ctx,
	);

	if (caseInsensitive) {
		items = items.filter((incident) => {
			if (input.localState && incident.state !== input.localState) return false;
			if (
				input.ierrorMessage &&
				!matchesCaseInsensitive(incident.errorMessage, input.ierrorMessage)
			)
				return false;
			if (
				input.iid &&
				!matchesCaseInsensitive(incident.processDefinitionId, input.iid)
			)
				return false;
			if (
				wildcardMessage &&
				input.errorMessage &&
				!matchesCaseSensitive(incident.errorMessage, input.errorMessage)
			)
				return false;
			return true;
		});
	}
	return { items: items.slice(0, input.limit) };
}

// ─── jobs ────────────────────────────────────────────────────────────────────

export interface SearchJobsInput {
	/** Job state; a list matches any of its states. */
	state?: string | readonly string[];
	type?: string;
	processInstanceKey?: string;
	processDefinitionKey?: string;
	/** Job type, case-insensitive. */
	itype?: string;
	/** Date range `<from>..<to>`, e.g. `2024-01-01..2024-01-31` or `2024-01-01..`. */
	between?: string;
	/** Date field `between` filters on. Default: `creationTime`. */
	dateField?: string;
	/** Maximum number of results. Default: all. */
	limit?: number;
}

export function searchJobsRequest(
	input: SearchJobsInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.state) {
		filter.state =
			typeof input.state === "string" ? input.state : { $in: [...input.state] };
	}
	if (input.type) filter.type = toStringFilter(input.type);
	if (input.processInstanceKey) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.processDefinitionKey) {
		filter.processDefinitionKey = input.processDefinitionKey;
	}
	applyBetween(filter, input, "creationTime");
	return { operation: "searchJobs" as const, body: { filter } };
}

export async function searchJobs(
	input: SearchJobsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: JobSearchResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchJobsRequest(input, input.tenantId ?? defaultTenantId);
	const caseInsensitive = !!input.itype;
	// If c8ctl filters the items itself, fetch all and limit the matches.
	const maxItems = caseInsensitive ? undefined : input.limit;
	let items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchJobs(f, opts),
				body,
				caseInsensitive ? CI_PAGE_SIZE : undefined,
				maxItems,
				signal,
			),
		ctx,
	);

	if (caseInsensitive) {
		items = items.filter((job) => {
			if (input.itype && !matchesCaseInsensitive(job.type, input.itype))
				return false;
			return true;
		});
	}
	return { items: items.slice(0, input.limit) };
}

// ─── variables ───────────────────────────────────────────────────────────────

export interface SearchVariablesInput {
	name?: string;
	value?: string;
	processInstanceKey?: string;
	scopeKey?: string;
	/** Name, case-insensitive. */
	iname?: string;
	/** Value, case-insensitive; a JSON string value is compared unquoted. */
	ivalue?: string;
	/** Return full values. Default: values are truncated. */
	fullValue?: boolean;
	/**
	 * Not supported: variables have no date field to filter on. Given, it
	 * is rejected rather than ignored.
	 */
	between?: string;
	/** Not supported, see `between`. */
	dateField?: string;
	/** Maximum number of variables. Default: all. */
	limit?: number;
}

export function searchVariablesRequest(
	input: SearchVariablesInput,
	tenantId: string | undefined,
) {
	for (const field of ["between", "dateField"] as const) {
		if (input[field] !== undefined) {
			throw new C8ctlError(
				"invalid-input",
				`--${field} is not supported for variables: the API has no date field to filter variables on`,
				{ field },
			);
		}
	}
	const filter: Record<string, unknown> = { tenantId };
	if (input.name) filter.name = toStringFilter(input.name);
	if (input.value) filter.value = toStringFilter(input.value);
	if (input.processInstanceKey) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.scopeKey) filter.scopeKey = input.scopeKey;
	return {
		operation: "searchVariables" as const,
		// The SDK sends truncateValues as a query parameter, not in the body.
		query: { truncateValues: !input.fullValue },
		body: { filter },
	};
}

export async function searchVariables(
	input: SearchVariablesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: VariableSearchResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const {
		query: { truncateValues },
		body: { filter },
	} = searchVariablesRequest(input, input.tenantId ?? defaultTenantId);
	const caseInsensitive = !!(input.iname || input.ivalue);
	// If c8ctl filters the items itself, fetch all and limit the matches.
	const maxItems = caseInsensitive ? undefined : input.limit;
	let items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchVariables({ ...f, truncateValues }, opts),
				{ filter },
				caseInsensitive ? CI_PAGE_SIZE : DEFAULT_PAGE_SIZE,
				maxItems,
				signal,
			),
		ctx,
	);

	if (caseInsensitive) {
		items = items.filter((variable) => {
			if (input.iname && !matchesCaseInsensitive(variable.name, input.iname))
				return false;
			if (input.ivalue) {
				// Variable values come JSON-encoded from the API (e.g., '"PendingReview"').
				// Unwrap the JSON string for comparison so users can match the actual value.
				let rawValue =
					typeof variable.value === "string"
						? variable.value
						: String(variable.value ?? "");
				try {
					const parsed = JSON.parse(rawValue);
					if (typeof parsed === "string") rawValue = parsed;
				} catch {
					/* keep original value */
				}
				if (!matchesCaseInsensitive(rawValue, input.ivalue)) return false;
			}
			return true;
		});
	}
	return { items: items.slice(0, input.limit) };
}

// ─── wait states ─────────────────────────────────────────────────────────────

/** Element instances currently waiting for an external event. */
export interface SearchWaitStatesInput {
	processInstanceKey?: string;
	rootProcessInstanceKey?: string;
	elementInstanceKey?: string;
	elementId?: string;
	elementType?: string;
	/** e.g. `JOB`, `MESSAGE`, `TIMER`. */
	waitStateType?: string;
	/** Maximum number of wait states. Default: all. */
	limit?: number;
}

/** Wait states are not tenant-scoped: the request has no tenant filter. */
export function searchWaitStatesRequest(input: SearchWaitStatesInput) {
	const filter: Record<string, unknown> = {};
	if (input.processInstanceKey) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.rootProcessInstanceKey) {
		filter.rootProcessInstanceKey = input.rootProcessInstanceKey;
	}
	if (input.elementInstanceKey) {
		filter.elementInstanceKey = input.elementInstanceKey;
	}
	if (input.elementId) filter.elementId = toStringFilter(input.elementId);
	if (input.elementType) filter.elementType = input.elementType;
	if (input.waitStateType) filter.waitStateType = input.waitStateType;
	return {
		operation: "searchElementInstanceWaitStates" as const,
		body: { filter },
	};
}

export async function searchWaitStates(
	input: SearchWaitStatesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ElementInstanceWaitStateResult[] }> {
	const { client } = await connect(input.target, ctx);
	const { body } = searchWaitStatesRequest(input);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchElementInstanceWaitStates(f, opts),
				body,
				DEFAULT_PAGE_SIZE,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

// ─── element instances ───────────────────────────────────────────────────────

export interface SearchElementInstancesInput {
	processInstanceKey?: string;
	processDefinitionKey?: string;
	elementId?: string;
	/** BPMN element type, e.g. `SERVICE_TASK`. */
	elementType?: string;
	/** `ACTIVE`, `COMPLETED` or `TERMINATED`. */
	state?: string;
	/** Maximum number of element instances. Default: all. */
	limit?: number;
}

export function searchElementInstancesRequest(
	input: SearchElementInstancesInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.processInstanceKey) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.processDefinitionKey) {
		filter.processDefinitionKey = input.processDefinitionKey;
	}
	if (input.elementId) filter.elementId = toStringFilter(input.elementId);
	if (input.elementType) filter.type = input.elementType;
	if (input.state) filter.state = input.state;
	return { operation: "searchElementInstances" as const, body: { filter } };
}

export async function searchElementInstances(
	input: SearchElementInstancesInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: ElementInstanceResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchElementInstancesRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchElementInstances(f, opts),
				body,
				DEFAULT_PAGE_SIZE,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}

// ─── message subscriptions ───────────────────────────────────────────────────

export interface SearchMessageSubscriptionsInput {
	processInstanceKey?: string;
	messageName?: string;
	correlationKey?: string;
	/** `CREATED`, `CORRELATED`, `DELETED` or `MIGRATED`. */
	state?: string;
	/** Date range `<from>..<to>`, e.g. `2024-01-01..2024-01-31` or `2024-01-01..`. */
	between?: string;
	/** Date field `between` filters on. Default: `lastUpdatedDate`. */
	dateField?: string;
	/** Maximum number of message subscriptions. Default: all. */
	limit?: number;
}

export function searchMessageSubscriptionsRequest(
	input: SearchMessageSubscriptionsInput,
	tenantId: string | undefined,
) {
	const filter: Record<string, unknown> = { tenantId };
	if (input.processInstanceKey) {
		filter.processInstanceKey = input.processInstanceKey;
	}
	if (input.messageName) {
		filter.messageName = toStringFilter(input.messageName);
	}
	if (input.correlationKey) {
		filter.correlationKey = toStringFilter(input.correlationKey);
	}
	if (input.state) filter.messageSubscriptionState = input.state;
	applyBetween(filter, input, "lastUpdatedDate");
	return {
		operation: "searchMessageSubscriptions" as const,
		body: { filter },
	};
}

export async function searchMessageSubscriptions(
	input: SearchMessageSubscriptionsInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<{ items: MessageSubscriptionResult[] }> {
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const { body } = searchMessageSubscriptionsRequest(
		input,
		input.tenantId ?? defaultTenantId,
	);
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(f, opts) => client.searchMessageSubscriptions(f, opts),
				body,
				DEFAULT_PAGE_SIZE,
				input.limit,
				signal,
			),
		ctx,
	);
	return { items };
}
