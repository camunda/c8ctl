/**
 * Generated cluster services: every Orchestration Cluster operation the SDK
 * ships, as one service built from the SDK's operation catalogue (its
 * `operations` map, `buildOperationRequest` and spec metadata).
 *
 * Hand-written services add meaning on top (shaped inputs, several steps);
 * a host uses `callOperation` for any operation that has no curated service.
 */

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
	connect,
	DEFAULT_PAGE_SIZE,
	fetchAllPages,
	invokeClientCall,
	isRecord,
	type PagedResponse,
} from "../core/index.ts";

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

const facts: ReadonlyMap<string, OperationFacts> = new Map(
	specMetadata.operations.map((op) => [
		op.operationId.replace(/XML/g, "Xml"),
		{
			eventuallyConsistent: op.eventuallyConsistent,
			...(op.optionalTenantIdsInBody
				? { tenantDefault: "tenantIds" as const }
				: op.optionalTenantIdInBody
					? { tenantDefault: "tenantId" as const }
					: op.optionalTenantIdInBodyVariants.length > 0
						? { tenantDefault: "tenantIdById" as const }
						: {}),
		},
	]),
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
): unknown {
	const tenantDefault = facts.get(operation)?.tenantDefault;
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
	input: { operation: string; input: unknown },
	tenantId: string | undefined,
	server: { restAddress: string; restAddressExact?: boolean },
): OperationRequestPreview {
	const { operation } = input;
	if (!isOperationId(operation)) {
		throw new C8ctlError(
			"invalid-input",
			`The SDK has no operation ${operation}`,
			{ field: "operation" },
		);
	}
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

export interface CallOperationByNameInput extends ClusterInput {
	/** The operation name, e.g. from a catalogue or user input. */
	operation: string;
	/** Path parameters, query parameters and body fields in one object. */
	input: Record<string, unknown>;
	/** As `CallOperationInput.waitUpToMs`. */
	waitUpToMs?: number;
}

/**
 * `callOperation` for an operation named at run time (e.g. by a generic
 * command): the input and result are not typed per operation.
 *
 * @throws {C8ctlError} as `callOperation`.
 */
export async function callOperationByName(
	input: CallOperationByNameInput,
	ctx: C8ctlContext = {},
): Promise<unknown> {
	const { operation } = input;
	if (!isClusterOperation(operation)) {
		throw new C8ctlError(
			"invalid-input",
			`The SDK has no operation ${operation}`,
			{ field: "operation" },
		);
	}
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
