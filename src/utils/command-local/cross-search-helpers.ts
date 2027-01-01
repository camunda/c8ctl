/**
 * Pure helpers of the cross-resource search, `c8ctl search <text>` (#1674):
 * reading the search text from the command line, telling a key from other
 * text, the "did you mean" hint for a likely typo of a resource name, and
 * the full commands the "more results" hints name.
 */

/** Matches shown per resource when `--limit` is not given. */
export const TEXT_SEARCH_DEFAULT_LIMIT = 10;

/**
 * The largest `--limit`: each search asks for `limit + 1` items, and the
 * API returns at most 10,000 in one page.
 */
export const TEXT_SEARCH_MAX_LIMIT = 9999;

/**
 * Read the search text of `search <text>` / `search --text=<text>`.
 * `positional` is the token in the resource slot (empty when absent),
 * `extra` the positionals after it.
 */
export function resolveSearchText({
	positional,
	extra,
	text,
}: {
	positional: string;
	extra: readonly string[];
	text: string | undefined;
}): { text: string } | { error: string } {
	if (text !== undefined && positional) {
		return {
			error: `Give the search text once: either 'c8ctl search ${positional}' or 'c8ctl search --text=<text>'.`,
		};
	}
	if (extra.length > 0) {
		return {
			error: `Search for one text at a time. Quote a text with spaces: c8ctl search ${shellQuote([positional, ...extra].join(" "))}`,
		};
	}
	const value = text ?? positional;
	if (value.trim() === "") {
		return { error: "The search text must not be empty." };
	}
	return { text: value };
}

/**
 * Whether `text` can be an entity key: 1 to 19 digits (keys are positive
 * 64-bit integers). Only such a text is searched by key.
 */
export function isKeyText(text: string): boolean {
	return /^[0-9]{1,19}$/.test(text);
}

/** Levenshtein distance between `a` and `b`. */
function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				previous[j] + 1,
				current[j - 1] + 1,
				previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[b.length];
}

/**
 * The resource name `text` most likely misspells, or `undefined`. A name
 * counts when it differs by at most one edit (two for names longer than
 * five characters), ignoring case.
 */
export function suggestResourceName(
	text: string,
	names: readonly string[],
): string | undefined {
	const lower = text.toLowerCase();
	if (lower.length < 2) return undefined;
	let best: { name: string; distance: number } | undefined;
	for (const name of names) {
		const distance = editDistance(lower, name.toLowerCase());
		const allowed = name.length > 5 ? 2 : 1;
		if (distance > allowed) continue;
		if (!best || distance < best.distance) best = { name, distance };
	}
	return best?.name;
}

/** Quote `value` for a POSIX shell when it needs quoting. */
export function shellQuote(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The commands that list every match of a resource whose page was full.
 * Only the business ID and value searches can match more than one item;
 * a key-like text also matches a process instance by key and a variable
 * stored as a number, so those get a command of their own. The list and
 * search filters read `*` and `?` as wildcards, so a text holding them gets
 * no such command: it would match more than the exact text.
 */
export function moreResultsCommands(
	resource: string,
	text: string,
	profile?: string,
): string[] {
	const suffix =
		profile === undefined ? "" : ` --profile=${shellQuote(profile)}`;
	return baseMoreResultsCommands(resource, text).map((c) => c + suffix);
}

function baseMoreResultsCommands(resource: string, text: string): string[] {
	const isKey = isKeyText(text);
	if (/[*?]/.test(text)) return [];
	switch (resource) {
		case "processInstances":
			return [
				`c8ctl list pi --state=any --businessId=${shellQuote(text)}`,
				...(isKey ? [`c8ctl get pi ${text}`] : []),
			];
		case "variables":
			return [
				`c8ctl search vars --value=${shellQuote(JSON.stringify(text))}`,
				...(isKey ? [`c8ctl search vars --value=${text}`] : []),
			];
		default:
			return [];
	}
}
