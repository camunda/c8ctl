/**
 * Generated cluster services: every Orchestration Cluster operation the SDK
 * ships, as one service built from the SDK's operation catalogue (its
 * `operations` map, `buildOperationRequest` and spec metadata).
 *
 * Hand-written services add meaning on top (shaped inputs, several steps);
 * a host uses `callOperation` for any operation that has no curated service.
 */

import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/orchestration-cluster-api/operations";
import { specMetadata } from "@camunda8/orchestration-cluster-api/spec-metadata";
import type {
	C8ctlContext,
	ClientCallInput,
	ClientCallResult,
	ClientOperation,
	ClusterInput,
} from "../core/index.ts";
import {
	C8ctlError,
	callCluster,
	clientFetchOf,
	clientRestAddressExact,
	connect,
	DEFAULT_PAGE_SIZE,
	fetchAllPages,
	getUserDataDir,
	invokeClientCall,
	isRecord,
	type PagedResponse,
} from "../core/index.ts";
import {
	type ApiSpecOperation,
	type RefreshableNamespace,
	readCatalogCache,
} from "../utils/index.ts";
import {
	type RawRequestInput,
	rawRequest,
	rawRequestPreview,
} from "./raw-request.ts";

/** An Orchestration Cluster operation: a `CamundaClient` method name. */
export type ClusterOperation = ClientOperation;
/** The input of an operation: path, query and body fields in one object. */
export type OperationInput<Op extends ClusterOperation> = ClientCallInput<Op>;
/** The result of an operation, as the SDK returns it. */
export type OperationResult<Op extends ClusterOperation> = ClientCallResult<Op>;

/** Operations whose result is one page of a search (`items` + `page`). */
export type PagedOperation = {
	[Op in ClusterOperation]: OperationResult<Op> extends {
		items: readonly unknown[];
		page: object;
	}
		? Op
		: never;
}[ClusterOperation];

/** One item of a paged operation's result. */
export type OperationItem<Op extends PagedOperation> =
	OperationResult<Op> extends { items: readonly (infer T)[] } ? T : never;

export interface CallOperationInput<Op extends ClusterOperation>
	extends ClusterInput {
	/** The operation, e.g. `getProcessInstance`. */
	operation: Op;
	/** Path parameters, query parameters and body fields in one object. */
	input: OperationInput<Op>;
	/**
	 * For reads of eventually consistent data: how long to wait for it.
	 * Default: `0` (do not wait).
	 */
	waitUpToMs?: number;
}

export interface CallPagedOperationInput<Op extends PagedOperation>
	extends CallOperationInput<Op> {
	/** Maximum number of items. Default: all pages. */
	limit?: number;
}

/** The request an operation makes, as `--dry-run` shows it. */
export interface OperationRequestPreview {
	method: string;
	url: string;
	body?: unknown;
}

interface OperationFacts {
	/**
	 * `tenantIdById`: only the by-ID variants of a union body carry a tenant
	 * (e.g. `suspendProcessDefinitions`); a by-key input names one
	 * definition, whose key already fixes its tenant.
	 */
	tenantDefault?: "tenantId" | "tenantIds" | "tenantIdById";
	eventuallyConsistent: boolean;
}

/** The facts of one spec metadata operation. */
function factsOf(op: ApiSpecOperation): OperationFacts {
	return {
		eventuallyConsistent: op.eventuallyConsistent,
		...(op.optionalTenantIdsInBody
			? { tenantDefault: "tenantIds" as const }
			: op.optionalTenantIdInBody
				? { tenantDefault: "tenantId" as const }
				: (op.optionalTenantIdInBodyVariants?.length ?? 0) > 0
					? { tenantDefault: "tenantIdById" as const }
					: {}),
	};
}

const facts: ReadonlyMap<string, OperationFacts> = new Map(
	specMetadata.operations.map((op) => [
		op.operationId.replace(/XML/g, "Xml"),
		factsOf(op),
	]),
);

const specPaths: ReadonlyMap<string, string> = new Map(
	specMetadata.operations.map((op) => [
		op.operationId.replace(/XML/g, "Xml"),
		op.path,
	]),
);

/**
 * Refuse `.` and `..` as path parameters: URL normalisation removes such a
 * dot segment, so the request would go to a different endpoint (another
 * operation) than the one named and previewed.
 *
 * @throws {C8ctlError} `invalid-input` for a dot-segment path parameter.
 */
export function assertNoDotSegmentPathParams(
	path: string | undefined,
	input: unknown,
): void {
	if (!path || !isRecord(input)) return;
	for (const name of pathParamNames(path)) {
		const value = input[name];
		if (value === undefined || value === null) continue;
		let text: string;
		try {
			text = String(value);
		} catch {
			throw new C8ctlError(
				"invalid-input",
				`Path parameter '${name}' is not a valid value`,
				{ field: name },
			);
		}
		if (text === "." || text === "..") {
			throw new C8ctlError(
				"invalid-input",
				`Path parameter '${name}' must not be '${text}'`,
				{ field: name },
			);
		}
	}
}

/**
 * Operations that read one page of a search: a POST whose body is a query
 * (`…Query`, `…QueryRequest`, `…SearchRequest`) or whose path ends in
 * `/search`. Searches and statistics queries take a `page`; mutations never
 * do, so `callPagedOperation` refuses those before sending anything.
 *
 * The spec metadata does not say whether a response is paged, so a query
 * whose response has `items` but no `page` is listed in
 * `unpagedQueryOperations` and refused as well.
 */
const unpagedQueryOperations: ReadonlySet<string> = new Set([
	// ProcessDefinitionElementStatisticsQuery takes only a filter, and its
	// result has `items` but no `page`.
	"getProcessDefinitionStatistics",
]);

const pagedOperations: ReadonlySet<string> = new Set(
	specMetadata.operations
		.filter(
			(op) =>
				op.method.toLowerCase() === "post" &&
				!unpagedQueryOperations.has(op.operationId) &&
				(/\/search$/.test(op.path) ||
					/Query/.test(op.requestBodySchemaRef ?? "")),
		)
		.map((op) => op.operationId.replace(/XML/g, "Xml")),
);

function isOperationId(name: string): name is OperationId {
	return Object.hasOwn(operations, name);
}

/** Whether `name` is an SDK operation of the cluster client. */
export function isClusterOperation(name: string): name is ClusterOperation {
	return isOperationId(name) && facts.has(name);
}

function assertOperation(name: string): void {
	if (!isOperationId(name)) {
		throw new C8ctlError("invalid-input", `The SDK has no operation ${name}`, {
			field: "operation",
		});
	}
}

/**
 * Fill the tenant the client would add from its default tenant. The client
 * adds it only to the request it sends; resolving it here puts it in the
 * one input that is both previewed and sent.
 */
export function withTenantDefault(
	operation: string,
	input: unknown,
	tenantId: string | undefined,
	/** The operation's metadata, for an operation the SDK does not know. */
	spec?: ApiSpecOperation,
): unknown {
	const tenantDefault = (
		facts.get(operation) ?? (spec ? factsOf(spec) : undefined)
	)?.tenantDefault;
	if (!tenantDefault || !tenantId) return input;
	const fields = isRecord(input) ? input : {};
	if (tenantDefault === "tenantIdById") {
		const byKey = Object.keys(fields).some(
			(name) => name.endsWith("Key") && fields[name] !== undefined,
		);
		return byKey || (fields.tenantId !== undefined && fields.tenantId !== null)
			? input
			: { ...fields, tenantId };
	}
	if (tenantDefault === "tenantId") {
		return fields.tenantId === undefined || fields.tenantId === null
			? { ...fields, tenantId }
			: input;
	}
	const ids = fields.tenantIds;
	return fields.tenantFilter !== "ASSIGNED" &&
		!(Array.isArray(ids) && ids.length > 0)
		? { ...fields, tenantIds: [tenantId] }
		: input;
}

function completeInput<Op extends ClusterOperation>(
	operation: Op,
	input: OperationInput<Op>,
	tenantId: string | undefined,
): OperationInput<Op> {
	const completed = withTenantDefault(operation, input, tenantId);
	// The tenant default only adds a tenant field the operation's input has.
	return completed === input ? input : Object.assign({}, input, completed);
}

/**
 * The request `callOperation` sends for `input`, with the tenant filled
 * from `tenantId` as the service does. `restAddress` is the REST base URL
 * (…/v2); with `restAddressExact`, it is used as is.
 */
export function callOperationRequest(
	input: { operation: string; input: unknown; spec?: ApiSpecOperation },
	tenantId: string | undefined,
	server: { restAddress: string; restAddressExact?: boolean },
	ctx: C8ctlContext = {},
): OperationRequestPreview {
	const { operation } = input;
	if (!isOperationId(operation)) {
		// Not in the SDK: an operation of a refreshed catalogue, sent raw.
		const spec = refreshedOperation("cluster-api", operation, input.spec, ctx);
		const completed = withTenantDefault(operation, input.input, tenantId, spec);
		return rawRequestPreview(
			catalogOperationRequest(
				spec,
				isRecord(completed) ? completed : {},
				server.restAddress,
				{ form: false, restAddressExact: server.restAddressExact === true },
			),
		);
	}
	assertNoDotSegmentPathParams(specPaths.get(operation), input.input);
	const completed = withTenantDefault(operation, input.input, tenantId);
	return previewOrInvalidInput(() =>
		buildOperationRequest(
			operation,
			completed === undefined
				? undefined
				: isRecord(completed)
					? completed
					: {},
			server.restAddress,
			{ restAddressExact: server.restAddressExact === true },
		),
	);
}

/**
 * Run an SDK request builder; its failures (e.g. a missing path
 * parameter) are invalid input, so hosts get a `C8ctlError`.
 */
export function previewOrInvalidInput<T>(build: () => T): T {
	try {
		return build();
	} catch (error) {
		if (error instanceof C8ctlError) throw error;
		throw new C8ctlError(
			"invalid-input",
			error instanceof Error ? error.message : String(error),
			{ field: "input" },
		);
	}
}

function consistencyOf(operation: string, waitUpToMs: number | undefined) {
	return facts.get(operation)?.eventuallyConsistent
		? { waitUpToMs: waitUpToMs ?? 0 }
		: undefined;
}

/**
 * Call any Orchestration Cluster operation. The tenant is filled from
 * `tenantId` (default: the profile's default tenant) where the operation
 * takes one; the result is what the SDK returns.
 *
 * @throws {C8ctlError} `invalid-input` for an unknown operation; the
 *   cluster error codes (`not-found`, `unauthorized`, …); `cancelled`.
 */
export async function callOperation<Op extends ClusterOperation>(
	input: CallOperationInput<Op>,
	ctx: C8ctlContext = {},
): Promise<OperationResult<Op>> {
	assertOperation(input.operation);
	assertNoDotSegmentPathParams(specPaths.get(input.operation), input.input);
	const { client, defaultTenantId } = connect(input.target, ctx);
	const consistency = consistencyOf(input.operation, input.waitUpToMs);
	const call = {
		operation: input.operation,
		input: completeInput(
			input.operation,
			input.input,
			input.tenantId ?? defaultTenantId,
		),
		...(consistency && { consistency }),
	};
	return callCluster(() => invokeClientCall(client, call), ctx);
}

/**
 * `ctx` with the fetch `client` sends its requests with, so a request sent
 * outside the SDK for the same connection gets the same custom headers and
 * base-URL handling (gateway profiles).
 */
export function withClientFetch(
	client: CamundaClient,
	ctx: C8ctlContext,
): C8ctlContext {
	const fetch = clientFetchOf(client);
	return fetch ? { ...ctx, fetch } : ctx;
}

export interface CallOperationByNameInput extends ClusterInput {
	/** The operation name, e.g. from a catalogue or user input. */
	operation: string;
	/** Path parameters, query parameters and body fields in one object. */
	input: Record<string, unknown>;
	/** As `CallOperationInput.waitUpToMs`. */
	waitUpToMs?: number;
	/**
	 * The operation's spec metadata, for an operation the installed SDK does
	 * not know (from a refreshed catalogue). Default: looked up in the
	 * refreshed catalogue of `ctx.dataDir`.
	 */
	spec?: ApiSpecOperation;
}

/**
 * `callOperation` for an operation named at run time (e.g. by a generic
 * command): the input and result are not typed per operation.
 *
 * An operation the installed SDK does not know, but a refreshed catalogue
 * (`refreshApiCatalog`) has, is sent through `rawRequest` with the client's
 * REST address and credentials: same error codes, cancellation and tenant
 * default as an SDK call.
 *
 * @throws {C8ctlError} as `callOperation`.
 */
export async function callOperationByName(
	input: CallOperationByNameInput,
	ctx: C8ctlContext = {},
): Promise<unknown> {
	const { operation } = input;
	if (!isClusterOperation(operation)) {
		const spec = refreshedOperation("cluster-api", operation, input.spec, ctx);
		const { client, defaultTenantId } = connect(input.target, ctx);
		const completed = withTenantDefault(
			operation,
			input.input,
			input.tenantId ?? defaultTenantId,
			spec,
		);
		const request = catalogOperationRequest(
			spec,
			isRecord(completed) ? completed : {},
			client.getConfig().restAddress,
			{ restAddressExact: clientRestAddressExact(client) },
		);
		const headers = await callCluster(() => client.getAuthHeaders(), ctx);
		// The client's fetch: a gateway profile's headers and exact base URL.
		// That fetch may inject credentials (X-Api-Key) the headers here do
		// not show, so the request never follows a redirect.
		return rawRequest(
			{ ...request, headers, credentialed: true },
			withClientFetch(client, ctx),
		);
	}
	assertNoDotSegmentPathParams(specPaths.get(operation), input.input);
	const { client, defaultTenantId } = connect(input.target, ctx);
	const body = withTenantDefault(
		operation,
		input.input,
		input.tenantId ?? defaultTenantId,
	);
	const consistency = consistencyOf(operation, input.waitUpToMs);
	return callCluster(
		() =>
			Promise.resolve(
				Reflect.apply(
					client[operation],
					client,
					consistency ? [body, { consistency }] : [body],
				),
			),
		ctx,
	);
}

/**
 * Call a paged search operation and collect its pages, up to `limit` items
 * (default: all).
 *
 * @throws {C8ctlError} as `callOperation`.
 */
export async function callPagedOperation<Op extends PagedOperation>(
	input: CallPagedOperationInput<Op>,
	ctx: C8ctlContext = {},
): Promise<{ items: OperationItem<Op>[] }> {
	assertOperation(input.operation);
	assertNoDotSegmentPathParams(specPaths.get(input.operation), input.input);
	// Refuse a non-search operation before any request: sending it first
	// would run a mutation (e.g. `deleteGroup`) and only then fail.
	if (!pagedOperations.has(input.operation)) {
		throw new C8ctlError(
			"invalid-input",
			`${input.operation} is not a paged search operation`,
			{ field: "operation" },
		);
	}
	const { client, defaultTenantId } = connect(input.target, ctx);
	const completed = completeInput(
		input.operation,
		input.input,
		input.tenantId ?? defaultTenantId,
	);
	const filter: Record<string, unknown> = isRecord(completed) ? completed : {};
	// Pages are collected forwards only; a `before` cursor would be dropped
	// and the search would silently restart from the beginning.
	if (
		isRecord(completed) &&
		isRecord(completed.page) &&
		"before" in completed.page &&
		completed.page.before !== undefined
	) {
		throw new C8ctlError(
			"invalid-input",
			"callPagedOperation collects pages forwards; page.before is not supported (use callOperation for a single page before a cursor)",
			{ field: "page.before" },
		);
	}
	let firstPage = true;
	const items = await callCluster(
		(signal) =>
			fetchAllPages(
				(page, options) => {
					// The first page honours the caller's consistency wait; later
					// pages follow a cursor, so they need no wait (like the SDK).
					const pageOptions =
						input.waitUpToMs !== undefined && firstPage
							? { consistency: { waitUpToMs: input.waitUpToMs } }
							: options;
					firstPage = false;
					const raw: unknown = Reflect.apply(client[input.operation], client, [
						page,
						pageOptions,
					]);
					const checked = Promise.resolve(raw).then((result) => {
						if (!isPage(result)) {
							throw new C8ctlError(
								"invalid-input",
								`${input.operation} is not a paged search operation`,
								{ field: "operation" },
							);
						}
						return result;
					});
					// Keep the SDK's cancel(), so an abort stops the page request.
					return Object.assign(checked, {
						cancel: () => {
							if (
								isRecord(raw) &&
								"cancel" in raw &&
								typeof raw.cancel === "function"
							) {
								raw.cancel();
							}
						},
					});
				},
				filter,
				DEFAULT_PAGE_SIZE,
				input.limit,
				signal,
				// Offset-only searches return no cursor; page them by `from`.
				// Start where the caller's `page` says (`after` or `from`).
				{ offset: true, start: startOf(completed) },
			),
		ctx,
	);
	return { items: items.filter(isItemOf(input.operation)) };
}

/** The caller's starting cursor or offset from `input.page`, if any. */
function startOf(input: unknown): { after?: string; from?: number } {
	const page = isRecord(input) && isRecord(input.page) ? input.page : {};
	return {
		...(typeof page.after === "string" ? { after: page.after } : {}),
		...(typeof page.from === "number" ? { from: page.from } : {}),
	};
}

function isPage(value: unknown): value is PagedResponse<unknown> {
	return isRecord(value) && Array.isArray(value.items) && isRecord(value.page);
}

/**
 * Items of a page are the operation's items: `isPage` checked the shape the
 * SDK typed, so every element is narrowed to the operation's item type.
 */
function isItemOf<Op extends PagedOperation>(
	_operation: Op,
): (item: unknown) => item is OperationItem<Op> {
	return (item): item is OperationItem<Op> => item !== undefined;
}

// ─── Operations of a refreshed catalogue ────────────────────────────────────

/**
 * The metadata of `operation` (operation ID or client method name) for an
 * operation the SDK does not know: `given`, else the refreshed catalogue of
 * `namespace` in `ctx.dataDir`.
 *
 * @throws {C8ctlError} `invalid-input` when neither has it.
 */
export function refreshedOperation(
	namespace: RefreshableNamespace,
	operation: string,
	given: ApiSpecOperation | undefined,
	ctx: C8ctlContext,
): ApiSpecOperation {
	const matches = (op: ApiSpecOperation) =>
		op.operationId === operation ||
		op.operationId.replace(/XML/g, "Xml") === operation;
	if (given) return given;
	const read = readCatalogCache(namespace, ctx.dataDir ?? getUserDataDir());
	const found =
		read.kind === "cache" ? read.cache.operations.find(matches) : undefined;
	if (!found) {
		throw new C8ctlError(
			"invalid-input",
			`The ${namespace === "hub" ? "Hub SDK" : "SDK"} has no operation ${operation}${read.kind === "cache" ? ", and neither has the refreshed catalog" : ""}`,
			{ field: "operation" },
		);
	}
	return found;
}

function pathParamNames(path: string): string[] {
	return [...path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]);
}

function queryValue(value: unknown): string | string[] {
	if (Array.isArray(value)) return value.flatMap((v) => queryValue(v));
	if (typeof value === "object" && value !== null) return JSON.stringify(value);
	return String(value);
}

function formValue(form: FormData, name: string, value: unknown): void {
	if (value === undefined || value === null) return;
	if (Array.isArray(value)) {
		for (const v of value) formValue(form, name, v);
		return;
	}
	if (value instanceof Blob) {
		form.append(name, value, value instanceof File ? value.name : name);
		return;
	}
	form.append(
		name,
		typeof value === "object" ? JSON.stringify(value) : String(value),
	);
}

/**
 * The root of the Orchestration Cluster API's cluster-scoped paths
 * (`/cluster/v2/…`). A catalogue keeps these paths whole: they are not
 * under the REST base (`…/v2`) but beside it, so they are sent to the
 * REST base's parent.
 */
export const CLUSTER_SCOPED_PREFIX = "/cluster/v2";

/** The base a catalogue path is appended to. */
function catalogBase(
	restAddress: string,
	path: string,
	restAddressExact: boolean,
): string {
	if (restAddressExact) return restAddress;
	if (!path.startsWith(`${CLUSTER_SCOPED_PREFIX}/`)) return restAddress;
	let end = restAddress.length;
	while (end > 0 && restAddress[end - 1] === "/") end--;
	const trimmed = restAddress.slice(0, end);
	return trimmed.endsWith("/v2") ? trimmed.slice(0, -"/v2".length) : trimmed;
}

/**
 * The raw request of a spec metadata operation for a flattened input, as
 * the SDK splits it (`buildOperationRequest`): path parameters fill the
 * path, query parameters the query string, and the remaining fields form
 * the body (multipart when the operation takes `multipart/*`).
 * `restAddress` is the REST base URL; the path is joined to it verbatim,
 * except a cluster-scoped (`/cluster/v2/…`) path, which is joined to the
 * REST base's parent — unless `restAddressExact` is set, when the base is
 * used verbatim, as the SDK's `buildOperationRequest` does.
 *
 * @throws {C8ctlError} `invalid-input` for a missing path parameter.
 */
export function catalogOperationRequest(
	spec: ApiSpecOperation,
	input: Record<string, unknown>,
	restAddress: string,
	/** `form: false` keeps a multipart body as an object (for a preview). */
	options: { form?: boolean; restAddressExact?: boolean } = {},
): RawRequestInput {
	const rest: Record<string, unknown> = Object.assign(
		Object.create(null),
		input,
	);
	assertNoDotSegmentPathParams(spec.path, input);
	let path = spec.path;
	const pathNames = pathParamNames(spec.path);
	for (const name of pathNames) {
		const value = rest[name];
		if (value === undefined || value === null || value === "") {
			throw new C8ctlError(
				"invalid-input",
				`Missing path parameter '${name}' for operation ${spec.operationId}`,
				{ field: name },
			);
		}
		path = path.split(`{${name}}`).join(encodeURIComponent(String(value)));
		delete rest[name];
	}
	const query: Record<string, string | string[]> = Object.create(null);
	for (const { name } of spec.queryParams) {
		const value = rest[name];
		delete rest[name];
		if (value === undefined || value === null) continue;
		query[name] = queryValue(value);
	}
	const takesBody = spec.requestBodyContentTypes.length > 0;
	let body: unknown;
	if (takesBody) {
		if (
			options.form !== false &&
			spec.requestBodyContentTypes.some((t) => t.startsWith("multipart/"))
		) {
			const form = new FormData();
			for (const [name, value] of Object.entries(rest)) {
				formValue(form, name, value);
			}
			body = form;
		} else {
			body = { ...rest };
		}
	}
	return {
		method: spec.method.toUpperCase(),
		url: `${catalogBase(restAddress, spec.path, options.restAddressExact === true)}${path}`,
		...(Object.keys(query).length > 0 && { query }),
		...(body !== undefined && { body }),
	};
}
