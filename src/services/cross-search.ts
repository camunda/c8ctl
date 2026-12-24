/**
 * Cross-resource search (#1674): `c8ctl search <text>` looks for one text in
 * several resources at once.
 *
 * - process instances by business ID, and by key when the text is a key;
 * - variables whose value is exactly the text (as a JSON string, or as a
 *   number when the text is a key);
 * - user tasks, incidents, jobs, process definitions and element instances
 *   by key, when the text is a key.
 *
 * There is no wildcard or "contains" matching: every filter is an exact
 * match, so no search scans all variables. Each resource gets one page of
 * at most `limit` matches; `more` says whether the page was full.
 *
 * One failed search does not fail the others: its error is listed in
 * `errors`, and the other results are returned.
 */

import type {
	ElementInstanceResult,
	IncidentResult,
	JobSearchResult,
	ProcessDefinitionResult,
	ProcessInstanceResult,
	UserTaskResult,
	VariableSearchResult,
} from "@camunda8/orchestration-cluster-api";
import type { C8ctlContext, ClusterInput } from "../core/index.ts";
import {
	C8ctlError,
	callCluster,
	connect,
	fetchAllPages,
} from "../core/index.ts";
import {
	isKeyText,
	isVersionNewer,
	TEXT_SEARCH_DEFAULT_LIMIT,
	TEXT_SEARCH_MAX_LIMIT,
} from "../utils/index.ts";

/**
 * The first server version whose process instance search filters on
 * `businessId` (the spec's `x-properties-added-in-version`).
 */
export const BUSINESS_ID_FILTER_MIN_VERSION = "8.9";

/** The resources the cross-resource search looks in, in output order. */
export const TEXT_SEARCH_RESOURCES = [
	"processInstances",
	"variables",
	"userTasks",
	"incidents",
	"jobs",
	"processDefinitions",
	"elementInstances",
] as const;

export type TextSearchResource = (typeof TEXT_SEARCH_RESOURCES)[number];

/** What one search matches the text against. */
export type TextSearchField = "businessId" | "key" | "value";

/** One request of the cross-resource search. */
export type TextSearchRequest = {
	resource: TextSearchResource;
	by: TextSearchField;
} & (
	| {
			operation: "searchProcessInstances";
			body: { filter: Filter; page?: { limit: number } };
	  }
	| {
			operation: "searchVariables";
			query: { truncateValues: true };
			body: { filter: Filter; page?: { limit: number } };
	  }
	| {
			operation: "searchUserTasks";
			body: { filter: Filter; page?: { limit: number } };
	  }
	| {
			operation: "searchIncidents";
			body: { filter: Filter; page?: { limit: number } };
	  }
	| {
			operation: "searchJobs";
			body: { filter: Filter; page?: { limit: number } };
	  }
	| {
			operation: "searchProcessDefinitions";
			body: { filter: Filter; page?: { limit: number } };
	  }
	| {
			operation: "searchElementInstances";
			body: { filter: Filter; page?: { limit: number } };
	  }
);

type Filter = Record<string, unknown>;

export interface SearchTextInput {
	/** The text to look for. */
	text: string;
	/** Maximum matches per resource. Default: 10. */
	limit?: number;
}

/** A search that failed or could not be sent. */
export interface TextSearchError {
	resource: TextSearchResource;
	by: TextSearchField;
	/**
	 * A `C8CTL_ERROR_CODES` code for a failed request, or `not-available`
	 * when the cluster does not support the search (nothing was sent).
	 */
	code: string;
	message: string;
}

export interface TextSearchItems {
	processInstances: ProcessInstanceResult[];
	variables: VariableSearchResult[];
	userTasks: UserTaskResult[];
	incidents: IncidentResult[];
	jobs: JobSearchResult[];
	processDefinitions: ProcessDefinitionResult[];
	elementInstances: ElementInstanceResult[];
}

export interface SearchTextResult {
	/** Matches of every resource that was searched (and did not fail). */
	results: Partial<TextSearchItems>;
	/** Resources with more matches than `limit` (business ID or value only). */
	more: TextSearchResource[];
	/** Searches that failed or were not available. */
	errors: TextSearchError[];
	/** How many requests were sent. */
	sent: number;
}

/**
 * The requests of a cross-resource search for `text`. `businessId: false`
 * leaves out the business ID search (a cluster older than
 * `BUSINESS_ID_FILTER_MIN_VERSION`). Each request asks for one page of
 * `limit + 1` items, so that a full page tells there are more.
 */
export function searchTextRequests(
	input: SearchTextInput,
	tenantId: string | undefined,
	options: { businessId?: boolean } = {},
): TextSearchRequest[] {
	const pageSize = limitOf(input) + 1;
	const { text } = input;
	const isKey = isKeyText(text);
	const withTenant = (filter: Filter): Filter =>
		tenantId === undefined ? filter : { ...filter, tenantId };
	const requests: TextSearchRequest[] = [];
	if (options.businessId !== false) {
		requests.push({
			resource: "processInstances",
			by: "businessId",
			operation: "searchProcessInstances",
			body: { filter: withTenant({ businessId: text }) },
		});
	}
	if (isKey) {
		requests.push({
			resource: "processInstances",
			by: "key",
			operation: "searchProcessInstances",
			body: { filter: withTenant({ processInstanceKey: text }) },
		});
	}
	// Variable values are JSON: a string value is quoted. A key-like text
	// may also be stored as a number.
	const values = isKey ? [JSON.stringify(text), text] : [JSON.stringify(text)];
	requests.push({
		resource: "variables",
		by: "value",
		operation: "searchVariables",
		query: { truncateValues: true },
		body: {
			filter: withTenant({
				value: values.length === 1 ? values[0] : { $in: values },
			}),
		},
	});
	if (isKey) {
		requests.push(
			{
				resource: "userTasks",
				by: "key",
				operation: "searchUserTasks",
				body: { filter: withTenant({ userTaskKey: text }) },
			},
			{
				resource: "incidents",
				by: "key",
				operation: "searchIncidents",
				body: { filter: withTenant({ incidentKey: text }) },
			},
			{
				resource: "jobs",
				by: "key",
				operation: "searchJobs",
				body: { filter: withTenant({ jobKey: text }) },
			},
			{
				resource: "processDefinitions",
				by: "key",
				operation: "searchProcessDefinitions",
				body: { filter: withTenant({ processDefinitionKey: text }) },
			},
			{
				resource: "elementInstances",
				by: "key",
				operation: "searchElementInstances",
				body: { filter: withTenant({ elementInstanceKey: text }) },
			},
		);
	}
	// The page each search asks for, so a --dry-run preview shows the
	// bounded request that is sent.
	for (const request of requests) request.body.page = { limit: pageSize };
	return requests;
}

/**
 * The limit of a search: a positive integer of at most
 * `TEXT_SEARCH_MAX_LIMIT`, 10 when not given.
 */
function limitOf(input: SearchTextInput): number {
	const { limit = TEXT_SEARCH_DEFAULT_LIMIT } = input;
	if (!Number.isInteger(limit) || limit < 1) {
		throw new C8ctlError(
			"invalid-input",
			"--limit must be a positive integer.",
			{ field: "limit" },
		);
	}
	if (limit > TEXT_SEARCH_MAX_LIMIT) {
		throw new C8ctlError(
			"invalid-input",
			`--limit must be at most ${TEXT_SEARCH_MAX_LIMIT} for a search across resources.`,
			{ field: "limit" },
		);
	}
	return limit;
}

/**
 * Whether the cluster filters process instances on `businessId`. An
 * unknown or unreadable version counts as supported: the search is sent,
 * and a cluster that rejects it reports an error for it alone.
 */
async function supportsBusinessIdFilter(
	client: Awaited<ReturnType<typeof connect>>["client"],
	ctx: C8ctlContext,
): Promise<{ supported: boolean; version?: string }> {
	let version: string | undefined;
	try {
		const topology = await callCluster(() => client.getTopology(), ctx);
		version =
			typeof topology.gatewayVersion === "string"
				? topology.gatewayVersion
				: undefined;
	} catch (error) {
		if (error instanceof C8ctlError && error.code === "cancelled") throw error;
		return { supported: true };
	}
	if (!version) return { supported: true };
	return {
		supported: isVersionNewer(BUSINESS_ID_FILTER_MIN_VERSION, version) !== true,
		version,
	};
}

/** The items one request found, tagged with their resource. */
type Page = {
	[K in TextSearchResource]: { resource: K; items: TextSearchItems[K] };
}[TextSearchResource];

/**
 * `existing` with `items` added, at most `limit` in all, leaving out an
 * item whose `identity` is already there.
 */
function appendUpTo<T>(
	existing: T[] | undefined,
	items: readonly T[],
	limit: number,
	identity?: (item: T) => string,
): T[] {
	const group = [...(existing ?? [])];
	for (const item of items) {
		if (group.length >= limit) break;
		if (identity && group.some((seen) => identity(seen) === identity(item))) {
			continue;
		}
		group.push(item);
	}
	return group;
}

/** Send one request: one page of at most `pageSize` items. */
async function send(
	client: Awaited<ReturnType<typeof connect>>["client"],
	request: TextSearchRequest,
	pageSize: number,
	ctx: C8ctlContext,
): Promise<Page> {
	switch (request.operation) {
		case "searchProcessInstances":
			return {
				resource: "processInstances",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) => client.searchProcessInstances(f, opts),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
		case "searchVariables":
			return {
				resource: "variables",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) =>
								client.searchVariables(
									{ ...f, truncateValues: request.query.truncateValues },
									opts,
								),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
		case "searchUserTasks":
			return {
				resource: "userTasks",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) => client.searchUserTasks(f, opts),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
		case "searchIncidents":
			return {
				resource: "incidents",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) => client.searchIncidents(f, opts),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
		case "searchJobs":
			return {
				resource: "jobs",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) => client.searchJobs(f, opts),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
		case "searchProcessDefinitions":
			return {
				resource: "processDefinitions",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) => client.searchProcessDefinitions(f, opts),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
		case "searchElementInstances":
			return {
				resource: "elementInstances",
				items: await callCluster(
					(signal) =>
						fetchAllPages(
							(f, opts) => client.searchElementInstances(f, opts),
							request.body,
							pageSize,
							pageSize,
							signal,
						),
					ctx,
				),
			};
	}
}

/**
 * Search several resources for `text` (see the module doc). Fails only
 * when the input is invalid, the target cannot be resolved, or the call is
 * cancelled; a failed search is listed in `errors`.
 */
export async function searchText(
	input: SearchTextInput & ClusterInput,
	ctx: C8ctlContext = {},
): Promise<SearchTextResult> {
	const limit = limitOf(input);
	if (input.text.trim() === "") {
		throw new C8ctlError(
			"invalid-input",
			"The search text must not be empty.",
			{ field: "text" },
		);
	}
	const { client, defaultTenantId } = await connect(input.target, ctx);
	const tenantId = input.tenantId ?? defaultTenantId;
	const errors: TextSearchError[] = [];
	const businessId = await supportsBusinessIdFilter(client, ctx);
	if (!businessId.supported) {
		errors.push({
			resource: "processInstances",
			by: "businessId",
			code: "not-available",
			message: `Search by business ID needs Camunda ${BUSINESS_ID_FILTER_MIN_VERSION} or later; the cluster runs ${businessId.version}.`,
		});
	}
	const requests = searchTextRequests(input, tenantId, {
		businessId: businessId.supported,
	});
	const settled = await Promise.allSettled(
		requests.map((request) => send(client, request, limit + 1, ctx)),
	);

	const results: Partial<TextSearchItems> = {};
	const more = new Set<TextSearchResource>();
	// A process instance can be found by business ID and by key: count the
	// distinct ones across both searches to tell whether there are more.
	const processInstanceKeys = new Set<string>();
	settled.forEach((outcome, index) => {
		const request = requests[index];
		if (outcome.status === "rejected") {
			const error = outcome.reason;
			if (error instanceof C8ctlError && error.code === "cancelled") {
				throw error;
			}
			errors.push({
				resource: request.resource,
				by: request.by,
				code: error instanceof C8ctlError ? error.code : "unknown",
				message: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const page = outcome.value;
		if (page.items.length > limit) more.add(page.resource);
		switch (page.resource) {
			case "processInstances":
				for (const pi of page.items) {
					processInstanceKeys.add(String(pi.processInstanceKey));
				}
				if (processInstanceKeys.size > limit) more.add("processInstances");
				// Found by business ID and by key: list it once.
				results.processInstances = appendUpTo(
					results.processInstances,
					page.items,
					limit,
					(pi) => String(pi.processInstanceKey),
				);
				break;
			case "variables":
				results.variables = appendUpTo(results.variables, page.items, limit);
				break;
			case "userTasks":
				results.userTasks = appendUpTo(results.userTasks, page.items, limit);
				break;
			case "incidents":
				results.incidents = appendUpTo(results.incidents, page.items, limit);
				break;
			case "jobs":
				results.jobs = appendUpTo(results.jobs, page.items, limit);
				break;
			case "processDefinitions":
				results.processDefinitions = appendUpTo(
					results.processDefinitions,
					page.items,
					limit,
				);
				break;
			case "elementInstances":
				results.elementInstances = appendUpTo(
					results.elementInstances,
					page.items,
					limit,
				);
				break;
		}
	});
	return {
		results,
		more: TEXT_SEARCH_RESOURCES.filter((r) => more.has(r)),
		errors,
		sent: requests.length,
	};
}
