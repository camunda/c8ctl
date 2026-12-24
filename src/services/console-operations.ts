/**
 * Generated Console services: every Camunda Console API operation the
 * Console SDK ships, as one service built from its operation catalogue
 * (`@camunda8/console-api/operations`).
 *
 * Console is configured by the Console client's own `CAMUNDA_CONSOLE_*`
 * variables (`CAMUNDA_CONSOLE_CLIENT_ID`, `CAMUNDA_CONSOLE_CLIENT_SECRET`,
 * `CAMUNDA_CONSOLE_BASE_URL`, …), read from `ctx.env` only.
 */

import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/console-api/operations";
import type { C8ctlContext, ConsoleClient } from "../core/index.ts";
import {
	assertNoDotSegmentPathParams,
	C8ctlError,
	CONSOLE_CREDENTIALS_HINT,
	callConsole,
	consoleBaseUrl,
	createConsoleApiClient,
	isRecord,
	loadConsoleSdk,
	throwIfCancelled,
} from "../core/index.ts";
import {
	type OperationRequestPreview,
	previewOrInvalidInput,
} from "./operations.ts";

/** A Console operation: a `ConsoleClient` method name. */
export type ConsoleOperation = OperationId & keyof ConsoleClient;
/** The input of a Console operation: path, query and body fields in one object. */
export type ConsoleOperationInput<Op extends ConsoleOperation> =
	TakesInput<Op> extends true ? Parameters<ConsoleClient[Op]>[0] : undefined;
/** The result of a Console operation, as the Console SDK returns it. */
export type ConsoleOperationResult<Op extends ConsoleOperation> = Awaited<
	ReturnType<ConsoleClient[Op]>
>;

type TakesInput<Op extends ConsoleOperation> =
	(typeof operations)[Op]["pathParams"] extends readonly []
		? (typeof operations)[Op]["queryParams"] extends readonly []
			? (typeof operations)[Op]["requestBodyContentTypes"] extends readonly []
				? false
				: true
			: true
		: true;

/**
 * Create a Console client from `ctx.env` and `ctx.fetch`. A host that calls
 * Console repeatedly keeps it and passes it as `client`.
 *
 * @throws {C8ctlError} `invalid-connection` for an invalid configuration
 *   (e.g. missing credentials).
 */
export async function createConsoleServiceClient(
	ctx: C8ctlContext = {},
): Promise<ConsoleClient> {
	await loadConsoleSdk();
	try {
		return createConsoleApiClient({
			env: ctx.env ?? {},
			// Silent without `ctx.env` (services never print); an explicit
			// `ctx.sdkLogLevel` wins, as for cluster clients.
			logLevel: ctx.sdkLogLevel ?? (ctx.env ? undefined : "silent"),
			...(ctx.fetch && { fetch: ctx.fetch }),
		});
	} catch (error) {
		// A setting the SDK flagged already names it in `field`: keep it.
		if (error instanceof C8ctlError) throw error;
		throw new C8ctlError(
			"invalid-connection",
			`The Console configuration is invalid: ${(error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/g, "; ")}. ${CONSOLE_CREDENTIALS_HINT}`,
		);
	}
}

/** Whether `name` is an operation of the Console client. */
export function isConsoleOperation(name: string): name is ConsoleOperation {
	return Object.hasOwn(operations, name);
}

function assertOperation(name: string): asserts name is ConsoleOperation {
	if (!isConsoleOperation(name)) {
		throw new C8ctlError(
			"invalid-input",
			`The Console SDK has no operation ${name}`,
			{ field: "operation" },
		);
	}
}

/**
 * Whether the operation's client method takes an input object. A method
 * without path, query or body parameters takes only the SDK's per-call
 * options, so no input is passed to it.
 */
function takesInput(operation: ConsoleOperation): boolean {
	const meta = operations[operation];
	return (
		meta.pathParams.length > 0 ||
		meta.queryParams.length > 0 ||
		meta.requestBodyContentTypes.length > 0
	);
}

function inputRecord(input: unknown): Record<string, unknown> | undefined {
	if (input === undefined) return undefined;
	return isRecord(input) ? input : {};
}

/**
 * The request `callConsoleOperation` sends for `input`, to `baseUrl`
 * (default: the address `ctx.env` configures). Needs no credentials.
 *
 * @throws {C8ctlError} `invalid-input` for an unknown operation or an
 *   input the request cannot be built from.
 */
export function callConsoleOperationRequest(
	input: { operation: string; input: unknown },
	baseUrl?: string,
	ctx: C8ctlContext = {},
): OperationRequestPreview {
	const { operation } = input;
	assertOperation(operation);
	assertNoDotSegmentPathParams(operations[operation].path, input.input);
	return previewOrInvalidInput(() =>
		buildOperationRequest(
			operation,
			inputRecord(input.input),
			baseUrl ?? consoleBaseUrl(ctx.env ?? {}),
		),
	);
}

function send<T>(
	client: ConsoleClient,
	operation: ConsoleOperation,
	input: unknown,
	ctx: C8ctlContext,
): Promise<T> {
	const args = takesInput(operation) ? [input ?? {}] : [];
	return callConsole(
		() => Promise.resolve(Reflect.apply(client[operation], client, args)),
		ctx,
		operations[operation].method,
	);
}

/**
 * `input` is required for an operation that takes path, query or body
 * fields, and absent for one that takes none (e.g. `getClusters`).
 */
export type CallConsoleOperationInput<Op extends ConsoleOperation> =
	// Distributes over a union of operations, so each keeps its own input.
	Op extends ConsoleOperation
		? {
				/** The operation, e.g. `getClusters`. */
				operation: Op;
				/** A Console client to reuse. Default: one created from `ctx`. */
				client?: ConsoleClient;
			} & (TakesInput<Op> extends true
				? {
						/** Path parameters, query parameters and body fields in one object. */
						input: ConsoleOperationInput<Op>;
					}
				: { input?: undefined })
		: never;

/**
 * Call any Console operation.
 *
 * @throws {C8ctlError} `invalid-connection` for an invalid configuration;
 *   `invalid-input` for an unknown operation; the Console error codes
 *   (`not-found`, `unauthorized`, …); `cancelled`.
 */
export async function callConsoleOperation<Op extends ConsoleOperation>(
	input: CallConsoleOperationInput<Op>,
	ctx: C8ctlContext = {},
): Promise<ConsoleOperationResult<Op>> {
	assertOperation(input.operation);
	assertNoDotSegmentPathParams(operations[input.operation].path, input.input);
	throwIfCancelled(ctx);
	// Created outside callConsole so a configuration error keeps its
	// invalid-connection code.
	const client = input.client ?? (await createConsoleServiceClient(ctx));
	// The SDK types the result per operation; the dispatch is by name.
	return send<ConsoleOperationResult<Op>>(
		client,
		input.operation,
		input.input,
		ctx,
	);
}

export interface CallConsoleOperationByNameInput {
	/** The operation name, e.g. from the catalogue or user input. */
	operation: string;
	/** Path parameters, query parameters and body fields in one object. */
	input: Record<string, unknown>;
	/** A Console client to reuse. Default: one created from `ctx`. */
	client?: ConsoleClient;
}

/**
 * `callConsoleOperation` for an operation named at run time: the input
 * and result are not typed per operation.
 *
 * @throws {C8ctlError} as `callConsoleOperation`.
 */
export async function callConsoleOperationByName(
	input: CallConsoleOperationByNameInput,
	ctx: C8ctlContext = {},
): Promise<unknown> {
	const { operation } = input;
	assertOperation(operation);
	assertNoDotSegmentPathParams(operations[operation].path, input.input);
	throwIfCancelled(ctx);
	const client = input.client ?? (await createConsoleServiceClient(ctx));
	return send<unknown>(client, operation, input.input, ctx);
}
