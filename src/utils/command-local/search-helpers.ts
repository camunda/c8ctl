/**
 * Pure search helpers extracted from `src/commands/search.ts` so tests
 * can import them without violating the test→commands import boundary
 * (#291). Search command handlers in `src/commands/search.ts` re-import
 * these.
 */

import { isRecord, type Logger } from "../../core/index.ts";

/** Default page size the Camunda REST API uses when no explicit limit is set */
export const API_DEFAULT_PAGE_SIZE = 100;

/**
 * Detect wildcard characters (* or ?) in a string value and return
 * a $like filter object for the API. Returns the plain string for exact match.
 *
 * Supported wildcards (per Camunda REST API LikeFilter):
 *   * — matches zero, one, or multiple characters
 *   ? — matches exactly one character
 *   Escape with backslash: \* or \?
 */
export const hasUnescapedWildcard = (value: string): boolean =>
	/(?<!\\)[*?]/.test(value);

export const toStringFilter = (value: string): string | { $like: string } =>
	hasUnescapedWildcard(value) ? { $like: value } : value;

/**
 * The state filter of a `list` command: the state given, no filter for `any`
 * (in any case), else the default.
 */
export function stateOrDefault<T>(
	state: string | undefined,
	defaultState: T,
): string | T | undefined {
	if (!state) return defaultState;
	return state.toLowerCase() === "any" ? undefined : state;
}

/**
 * The criteria line of a `list` command whose default state filter applies;
 * undefined when the user named a state.
 */
export function defaultStateCriteria(
	resourceName: string,
	state: string | undefined,
	defaultState: string | readonly string[],
): string | undefined {
	if (state) return undefined;
	const states = [defaultState].flat().map((s) => `"${s}"`);
	return `Listing ${resourceName} where 'state' = ${states.join(" or ")} (default, use --state=any for every state)`;
}

/**
 * Convert a wildcard pattern (* and ?) to a case-insensitive RegExp.
 * Handles escaped wildcards (\* and \?).
 */
export const wildcardToRegex = (
	pattern: string,
	caseInsensitive = true,
): RegExp => {
	let regex = "";
	for (let i = 0; i < pattern.length; i++) {
		if (
			pattern[i] === "\\" &&
			i + 1 < pattern.length &&
			(pattern[i + 1] === "*" || pattern[i + 1] === "?")
		) {
			regex += pattern[i + 1] === "*" ? "\\*" : "\\?";
			i++;
		} else if (pattern[i] === "*") {
			regex += ".*";
		} else if (pattern[i] === "?") {
			regex += ".";
		} else {
			regex += pattern[i].replace(/[[\]{}()+.,\\^$|#]/g, "\\$&");
		}
	}
	return new RegExp(`^${regex}$`, caseInsensitive ? "i" : "");
};

/**
 * Test if a value matches a wildcard pattern case-insensitively.
 * Without wildcards, performs exact case-insensitive match.
 */
export const matchesCaseInsensitive = (
	value: unknown,
	pattern: string,
): boolean => {
	if (value == null || typeof value !== "string") return false;
	return wildcardToRegex(pattern).test(value);
};

/**
 * Test if a value matches a wildcard pattern case-sensitively.
 * Without wildcards, performs exact case-sensitive match.
 */
export const matchesCaseSensitive = (
	value: unknown,
	pattern: string,
): boolean => {
	if (value == null || typeof value !== "string") return false;
	return wildcardToRegex(pattern, false).test(value);
};

/**
 * Log a "no results" message with 🕳️ emoji and contextual hint.
 */
export function logNoResults(
	logger: Logger,
	resourceName: string,
	hasFilters: boolean,
	unknownFlags?: string[],
): void {
	if (unknownFlags && unknownFlags.length > 0) {
		const flagList = unknownFlags.map((f) => `--${f}`).join(", ");
		logger.info(
			`🕳️ No ${resourceName} found matching the criteria (ignored unknown flag(s): ${flagList})`,
			{ essential: true },
		);
	} else {
		logger.info(`🕳️ No ${resourceName} found matching the criteria`, {
			essential: true,
		});
	}
	if (!hasFilters) {
		logger.info(
			'No filters were applied. Use "c8ctl help search" to see available filter flags.',
		);
	}
}

/**
 * Log the result count with a truncation warning when the count matches the API default page size.
 */
export function logResultCount(
	logger: Logger,
	count: number,
	resourceName: string,
	hasFilters: boolean,
): void {
	logger.info(`Found ${count} ${resourceName}`);
	if (count === API_DEFAULT_PAGE_SIZE && !hasFilters) {
		logger.warn(
			`Showing first ${API_DEFAULT_PAGE_SIZE} results (API default page size). More results may exist — add filters to narrow down.`,
		);
	} else if (count === API_DEFAULT_PAGE_SIZE) {
		logger.warn(
			`Result count equals the API default page size (${API_DEFAULT_PAGE_SIZE}). There may be more results.`,
		);
	}
}

/**
 * Render a human-readable summary of a wait-state's type-specific details.
 *
 * Each wait-state type carries a different payload in the `details` object.
 * This function extracts the most useful field for display in the CLI table.
 */
export function renderWaitStateDetails(details: unknown): string {
	if (!isRecord(details)) return "-";
	switch (details.waitStateType) {
		case "JOB":
			return typeof details.jobType === "string" ? details.jobType : "-";
		case "MESSAGE":
			return typeof details.messageName === "string"
				? details.messageName
				: "-";
		case "TIMER": {
			if (typeof details.dueDate !== "number") return "-";
			const due = new Date(details.dueDate).toISOString();
			if (
				typeof details.repetitions === "number" &&
				details.repetitions !== 0
			) {
				const reps =
					details.repetitions === -1
						? "\u221E"
						: `\u00D7${details.repetitions}`;
				return `${due} (${reps})`;
			}
			return due;
		}
		case "USER_TASK":
			return details.taskKey !== undefined ? String(details.taskKey) : "-";
		case "SIGNAL":
			return typeof details.signalName === "string" ? details.signalName : "-";
		case "CONDITION": {
			if (typeof details.expression !== "string") return "-";
			return details.expression.length > 40
				? `${details.expression.slice(0, 40)}\u2026`
				: details.expression;
		}
		default:
			return "-";
	}
}
