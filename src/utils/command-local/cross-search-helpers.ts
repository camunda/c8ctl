/**
 * Pure helpers of the cross-resource search, `c8ctl search <text>` (#1674):
 * reading the search text from the command line, telling a key from other
 * text, the "did you mean" hint for a likely typo of a resource name, and
 * the full commands the "more results" hints name.
 */

/** Matches shown per resource when `--limit` is not given. */
export const TEXT_SEARCH_DEFAULT_LIMIT = 10;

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
