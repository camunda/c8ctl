/**
 * Generic CLI input validators with no dependency on the command registry.
 *
 * These narrow raw CLI strings to validated values and exit with code 1 on
 * invalid input. They live in `utils/` (leaf layer, core-only deps) so that
 * non-command modules — e.g. `utils/command-local/open-helpers.ts` — can reuse
 * them without importing the `framework/` layer.
 */

import { C8ctlError, getLogger } from "../../core/index.ts";

/**
 * Validate that a positional argument is present and non-empty.
 * Unlike requireOption (for --flags), this uses a descriptive label
 * in the error message.
 * Exits with code 1 if missing.
 */
export function requirePositional(
	value: string | undefined,
	label: string,
	hint?: string,
): string {
	if (!value) {
		const logger = getLogger();
		logger.error(`${label} is required`);
		if (hint) logger.info(hint, { essential: true, stream: "stderr" });
		process.exit(1);
	}
	return value;
}

/**
 * Validate that a string value is one of an allowed set.
 * Works with readonly tuples (e.g. `OPEN_APPS as const`).
 * Uses .find() so TypeScript narrows to T with no cast.
 * Exits with code 1 if invalid, listing valid values.
 */
export function requireOneOf<T extends string>(
	value: string,
	allowed: readonly T[],
	label: string,
	hint?: string,
): T {
	const match = allowed.find((v) => v === value);
	if (match === undefined) {
		const logger = getLogger();
		logger.error(
			`Unknown ${label} '${value}'. Available: ${allowed.join(", ")}`,
		);
		if (hint) logger.info(hint, { essential: true, stream: "stderr" });
		process.exit(1);
	}
	return match;
}

/**
 * Check a parsed `--version` value. `undefined` means the flag was not
 * given. An empty or non-integer value arrives as NaN and is rejected, so it
 * can never be dropped (all versions) or sent as `null` (latest version).
 * `allowLatest` keeps `-1`, the API's latest-version selector.
 */
export function validateVersionFlag(
	version: number | undefined,
	{ allowLatest = false }: { allowLatest?: boolean } = {},
): number | undefined {
	if (version === undefined) return undefined;
	if (
		Number.isInteger(version) &&
		(version > 0 || (allowLatest && version === -1))
	) {
		return version;
	}
	throw new C8ctlError(
		"invalid-input",
		"Invalid --version: it must be a positive integer",
		{ field: "version" },
	);
}
