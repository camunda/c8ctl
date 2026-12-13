/**
 * Path parameter checks shared by every request path: generated operations,
 * client calls (classic commands), `--dry-run` previews and extensions.
 */

import { operations } from "@camunda8/orchestration-cluster-api/operations";
import { C8ctlError } from "./c8ctl-error.ts";
import { isRecord } from "./logger.ts";

/** The `{name}` parameters of an OpenAPI path template, in order. */
export function pathParamNames(path: string): string[] {
	return [...path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]);
}

function isDotSegment(text: string, encoded: boolean): boolean {
	if (text === "." || text === "..") return true;
	// A percent-encoded value (`%` becomes `%25`) cannot decode to a dot.
	if (encoded) return false;
	// The WHATWG URL parser also treats `%2e` as a dot in a path segment.
	const lowered = text.toLowerCase();
	return (
		lowered === "%2e" ||
		lowered === "%2e%2e" ||
		lowered === ".%2e" ||
		lowered === "%2e."
	);
}

/**
 * Refuse a dot segment as the value of path parameter `name`: URL
 * normalisation removes it, so the request would go to a different endpoint
 * (another operation) than the one named and previewed. Pass
 * `encoded: true` when the caller percent-encodes the value into the path:
 * then only a raw `.` or `..` is refused, since `%2e` becomes `%252e`.
 *
 * @throws {C8ctlError} `invalid-input` with `field` = `name`.
 */
export function assertNoDotSegmentPathValue(
	name: string,
	value: unknown,
	options: { readonly encoded?: boolean } = {},
): void {
	if (value === undefined || value === null) return;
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
	if (isDotSegment(text, options.encoded === true)) {
		throw new C8ctlError(
			"invalid-input",
			`Path parameter '${name}' must not be '${text}'`,
			{ field: name },
		);
	}
}

/**
 * Refuse `.` and `..` as path parameters of `path` in `input`. Pass
 * `encoded: true` when the caller percent-encodes the values into the path.
 *
 * @throws {C8ctlError} `invalid-input` for a dot-segment path parameter.
 */
export function assertNoDotSegmentPathParams(
	path: string | undefined,
	input: unknown,
	options: { readonly encoded?: boolean } = {},
): void {
	if (!path || !isRecord(input)) return;
	for (const name of pathParamNames(path)) {
		assertNoDotSegmentPathValue(name, input[name], options);
	}
}

/**
 * Refuse `.` and `..` as path parameters of the Orchestration Cluster
 * operation `operation` (looked up in the SDK's operation catalogue).
 *
 * @throws {C8ctlError} `invalid-input` for a dot-segment path parameter.
 */
export function assertNoDotSegmentOperationParams(
	operation: string,
	input: unknown,
): void {
	assertNoDotSegmentPathParams(operationPaths.get(operation), input);
}

const operationPaths: ReadonlyMap<string, string> = new Map(
	Object.entries(operations).map(([id, meta]) => [id, meta.path]),
);
