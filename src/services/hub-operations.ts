/**
 * Generated Hub services: every Camunda Hub Public API operation the Hub SDK
 * ships, as one service built from its operation catalogue.
 *
 * Hub is configured by the Hub client's own `CAMUNDA_*` variables
 * (`CAMUNDA_HUB_ADDRESS` and the API client credentials), read from
 * `ctx.env` only.
 */

import createHubClient from "@camunda8/hub-api";
import {
	buildOperationRequest,
	type OperationId,
	operations,
} from "@camunda8/hub-api/operations";
import { specMetadata } from "@camunda8/hub-api/spec-metadata";
import type {
	C8ctlContext,
	HubClient,
	HubTokenProvider,
} from "../core/index.ts";
import {
	C8ctlError,
	callHub,
	createHubApiClient,
	HUB_CREDENTIALS_HINT,
	hubClientFetchOf,
	isRecord,
	registerHubSdk,
	throwIfCancelled,
	toHubAuthError,
} from "../core/index.ts";
import type { ApiSpecOperation } from "../utils/index.ts";
import {
	assertNoDotSegmentPathParams,
	catalogOperationRequest,
	type OperationRequestPreview,
	previewOrInvalidInput,
	refreshedOperation,
} from "./operations.ts";
import { rawRequest, rawRequestPreview } from "./raw-request.ts";

// Core creates Hub clients without importing the Hub SDK (#1651); register
// the factory when the services layer loads.
registerHubSdk(createHubClient);

/** A Hub operation: a `HubClient` method name. */
export type HubOperation = OperationId & keyof HubClient;
/** The input of a Hub operation: path, query and body fields in one object. */
export type HubOperationInput<Op extends HubOperation> = Parameters<
	HubClient[Op]
>[0];
/** The result of a Hub operation, as the Hub SDK returns it. */
export type HubOperationResult<Op extends HubOperation> = Awaited<
	ReturnType<HubClient[Op]>
>;

export interface CreateHubClientInput {
	/** A bearer token source that replaces the configured authentication. */
	tokenProvider?: HubTokenProvider;
}

/**
 * Create a Hub client from `ctx.env` and `ctx.fetch`. A host that calls Hub
 * repeatedly keeps it and passes it as `client`.
 *
 * @throws {C8ctlError} `invalid-connection` for an invalid configuration.
 */
export function createHubServiceClient(
	input: CreateHubClientInput = {},
	ctx: C8ctlContext = {},
): HubClient {
	const env = ctx.env ?? {};
	if (
		env.CAMUNDA_CONSOLE_BASE_URL?.trim() &&
		!env.CAMUNDA_HUB_ADDRESS?.trim()
	) {
		throw new C8ctlError(
			"invalid-connection",
			"CAMUNDA_HUB_ADDRESS is not set. CAMUNDA_CONSOLE_BASE_URL is the Console API, not Hub, and is never used as the Hub address: set CAMUNDA_HUB_ADDRESS (SaaS Hub is https://hub.camunda.io).",
			{ field: "CAMUNDA_HUB_ADDRESS" },
		);
	}
	try {
		return createHubApiClient({
			env: ctx.env ?? {},
			// Silent without `ctx.env` (services never print); an explicit
			// `ctx.sdkLogLevel` wins, as for cluster clients.
			logLevel: ctx.sdkLogLevel ?? (ctx.env ? undefined : "silent"),
			...(input.tokenProvider && { tokenProvider: input.tokenProvider }),
			...(ctx.fetch && { fetch: ctx.fetch }),
		});
	} catch (error) {
		throw new C8ctlError(
			"invalid-connection",
			`The Hub configuration is invalid: ${error instanceof Error ? error.message : String(error)}${credentialsMisconfigured(error) ? ` ${HUB_CREDENTIALS_HINT}` : ""}`,
			{ cause: error },
		);
	}
}

/** Whether an SDK configuration error is about the client credentials. */
function credentialsMisconfigured(error: unknown): boolean {
	const errors: unknown =
		error instanceof Error ? Reflect.get(error, "errors") : undefined;
	return (
		Array.isArray(errors) &&
		errors.some((issue: unknown) => {
			const key: unknown =
				typeof issue === "object" && issue !== null
					? Reflect.get(issue, "key")
					: undefined;
			return typeof key === "string" && /CLIENT_(ID|SECRET)$/.test(key);
		})
	);
}

export interface CallHubOperationInput<Op extends HubOperation>
	extends CreateHubClientInput {
	/** The operation, e.g. `searchCatalogAssets`. */
	operation: Op;
	/** Path parameters, query parameters and body fields in one object. */
	input: HubOperationInput<Op>;
	/** A Hub client to reuse. Default: one created from `ctx`. */
	client?: HubClient;
}

const specPaths: ReadonlyMap<string, string> = new Map(
	specMetadata.operations.map((op) => [op.operationId, op.path]),
);

function assertOperation(name: string): void {
	if (!isHubOperation(name)) {
		throw new C8ctlError(
			"invalid-input",
			`The Hub SDK has no operation ${name}`,
			{ field: "operation" },
		);
	}
}

function isOperationId(name: string): name is OperationId {
	return Object.hasOwn(operations, name);
}

/** Whether `name` is an operation of the Hub client. */
export function isHubOperation(name: string): name is HubOperation {
	return isOperationId(name);
}

/** The request `callHubOperation` sends for `input` to `restAddress`. */
export function callHubOperationRequest(
	input: { operation: string; input: unknown; spec?: ApiSpecOperation },
	restAddress: string,
	ctx: C8ctlContext = {},
): OperationRequestPreview {
	const { operation } = input;
	if (!isHubOperation(operation)) {
		// Not in the Hub SDK: an operation of a refreshed catalogue, sent raw.
		const spec = refreshedOperation("hub", operation, input.spec, ctx);
		return rawRequestPreview(
			catalogOperationRequest(
				spec,
				isRecord(input.input) ? input.input : {},
				restAddress,
				{ form: false },
			),
		);
	}
	assertNoDotSegmentPathParams(specPaths.get(operation), input.input);
	return previewOrInvalidInput(() =>
		buildOperationRequest(
			operation,
			input.input === undefined
				? undefined
				: isRecord(input.input)
					? input.input
					: {},
			restAddress,
		),
	);
}

/**
 * Call any Hub operation.
 *
 * @throws {C8ctlError} `invalid-connection` for an invalid configuration;
 *   `invalid-input` for an unknown operation; the Hub error codes
 *   (`not-found`, `unauthorized`, …); `cancelled`.
 */
export async function callHubOperation<Op extends HubOperation>(
	input: CallHubOperationInput<Op>,
	ctx: C8ctlContext = {},
): Promise<HubOperationResult<Op>> {
	assertOperation(input.operation);
	assertNoDotSegmentPathParams(specPaths.get(input.operation), input.input);
	throwIfCancelled(ctx);
	// Created outside callHub so a configuration error keeps its
	// invalid-connection code.
	const client = input.client ?? createHubServiceClient(input, ctx);
	return callHub(
		() =>
			Promise.resolve(
				Reflect.apply(client[input.operation], client, [input.input]),
			),
		ctx,
	);
}

export interface CallHubOperationByNameInput extends CreateHubClientInput {
	/** The operation name, e.g. from a catalogue or user input. */
	operation: string;
	/** Path parameters, query parameters and body fields in one object. */
	input: Record<string, unknown>;
	/** A Hub client to reuse. Default: one created from `ctx`. */
	client?: HubClient;
	/**
	 * The operation's spec metadata, for an operation the installed Hub SDK
	 * does not know (from a refreshed catalogue). Default: looked up in the
	 * refreshed Hub catalogue of `ctx.dataDir`.
	 */
	spec?: ApiSpecOperation;
}

/**
 * `callHubOperation` for an operation named at run time: the input and
 * result are not typed per operation. An operation only a refreshed
 * catalogue has goes through `rawRequest` with the Hub client's address
 * and credentials.
 *
 * @throws {C8ctlError} as `callHubOperation`.
 */
export async function callHubOperationByName(
	input: CallHubOperationByNameInput,
	ctx: C8ctlContext = {},
): Promise<unknown> {
	const { operation } = input;
	if (!isHubOperation(operation)) {
		const spec = refreshedOperation("hub", operation, input.spec, ctx);
		assertNoDotSegmentPathParams(spec.path, input.input, { encoded: true });
		throwIfCancelled(ctx);
		const client = input.client ?? createHubServiceClient(input, ctx);
		const request = catalogOperationRequest(
			spec,
			input.input,
			client.getConfig().restAddress,
		);
		const headers = await callHub(() => client.getAuthHeaders(), ctx);
		try {
			// The client's own fetch (a tokenProvider's bearer token, the
			// host's fetch); it may add credentials, so never follow redirects.
			const fetch = hubClientFetchOf(client);
			return await callHub(
				() =>
					rawRequest(
						{ ...request, headers, credentialed: true },
						fetch ? { ...ctx, fetch } : ctx,
					),
				ctx,
			);
		} catch (error) {
			// rawRequest's 401/403 errors keep the response, which can echo
			// the bearer token: replace them with the Hub errors.
			throw toHubAuthError(error);
		}
	}
	assertNoDotSegmentPathParams(specPaths.get(operation), input.input);
	throwIfCancelled(ctx);
	const client = input.client ?? createHubServiceClient(input, ctx);
	return callHub(
		() =>
			Promise.resolve(Reflect.apply(client[operation], client, [input.input])),
		ctx,
	);
}
