/**
 * A request to the cluster, named by the SDK operation it calls.
 *
 * Services return these from their `<service>Request()` helpers and the CLI
 * previews them for `--dry-run`. Method and path come from the SDK's
 * operation map, so a preview cannot drift from the request the client sends.
 */

import type {
	OperationId,
	PathParamsOf,
} from "@camunda8/orchestration-cluster-api/operations";

/** Query-string values a request may carry. */
export type OperationQuery = Readonly<
	Record<string, string | number | boolean>
>;

type PathParamsArg<Op extends OperationId> = [keyof PathParamsOf<Op>] extends [
	never,
]
	? { readonly pathParams?: undefined }
	: { readonly pathParams: PathParamsOf<Op> };

/**
 * One request: the operation, its path parameters (required exactly when the
 * operation's path has placeholders), the query string and the body.
 */
export type OperationRequest<Op extends OperationId = OperationId> =
	Op extends OperationId
		? {
				readonly operation: Op;
				readonly query?: OperationQuery;
				readonly body?: unknown;
			} & PathParamsArg<Op>
		: never;

/** One request, or several sent in order. */
export type OperationRequests =
	| OperationRequest
	| { readonly requests: readonly OperationRequest[] };
