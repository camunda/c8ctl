/**
 * Brace expansion exactly as `path.matchesGlob` performs it.
 *
 * `matchesGlob` hands its pattern to the bundled minimatch with
 * `windowsPathsNoEscape`, so every `\` is a separator, and minimatch then
 * expands brace groups with the `brace-expansion` algorithm. That
 * algorithm knows nothing about bracket classes: a `,`, `{` or `}` inside
 * `[...]` splits or closes a group (`{x,[a,b]}` yields `x`, `[a` and
 * `b]`). `expandBraces` in `ignore.ts` treats a class as one character,
 * as git does; this module mirrors the native matcher instead, so folder
 * pruning can follow what selection matches (#1566).
 *
 * Numeric and alphabetic ranges (`{1..3}`) and `${...}` groups are kept
 * as written: they never contain a `/`, and the native matcher expands
 * them again when it matches the segment that holds them.
 */

/** Stand for a `{` or `}` the algorithm must read literally. */
const LITERAL_OPEN = "\u0000OPEN\u0000";
const LITERAL_CLOSE = "\u0000CLOSE\u0000";

interface Balanced {
	pre: string;
	body: string;
	post: string;
}

/**
 * The first `{` and the `}` that balances it, as `balanced-match` finds
 * them: when the first `{` is never closed, the outermost group that is.
 */
function balanced(str: string): Balanced | null {
	let ai = str.indexOf("{");
	let bi = str.indexOf("}", ai + 1);
	if (ai < 0 || bi <= 0) return null;
	const begs: number[] = [];
	let left = str.length;
	let right = -1;
	let result: [number, number] | null = null;
	let i = ai;
	while (i >= 0 && result === null) {
		if (i === ai) {
			begs.push(i);
			ai = str.indexOf("{", i + 1);
		} else if (begs.length === 1) {
			result = [begs.pop() ?? -1, bi];
		} else {
			const beg = begs.pop() ?? -1;
			if (beg < left) {
				left = beg;
				right = bi;
			}
			bi = str.indexOf("}", i + 1);
		}
		i = ai < bi && ai >= 0 ? ai : bi;
	}
	if (begs.length > 0 && right !== -1) {
		result = [left, right];
	}
	if (result === null) return null;
	return {
		pre: str.slice(0, result[0]),
		body: str.slice(result[0] + 1, result[1]),
		post: str.slice(result[1] + 1),
	};
}

/** Split a group body on the commas outside its nested groups. */
function commaParts(str: string): string[] {
	if (str === "") return [""];
	const m = balanced(str);
	if (m === null) return str.split(",");
	const parts = m.pre.split(",");
	parts[parts.length - 1] += `{${m.body}}`;
	const postParts = commaParts(m.post);
	if (m.post.length > 0) {
		parts[parts.length - 1] += postParts.shift() ?? "";
		parts.push(...postParts);
	}
	return parts;
}

/** The matcher stops expanding a pattern after this many alternatives. */
const EXPANSION_MAX = 100_000;

const RANGE =
	/^-?\d+\.\.-?\d+(?:\.\.-?\d+)?$|^[a-zA-Z]\.\.[a-zA-Z](?:\.\.-?\d+)?$/;

function expand(str: string, isTop: boolean): string[] {
	const m = balanced(str);
	if (m === null) return [str];
	const post = m.post.length > 0 ? expand(m.post, false) : [""];
	if (m.pre.endsWith("$") || RANGE.test(m.body)) {
		return post.map((p) => `${m.pre}{${m.body}}${p}`);
	}
	if (!m.body.includes(",")) {
		// `{a}b,c}`: the first `}` is literal, a later one may close a list.
		if (/,(?!,).*\}/.test(m.post)) {
			return expand(`${m.pre}{${m.body}${LITERAL_CLOSE}${m.post}`, true);
		}
		return [str];
	}
	let options = commaParts(m.body);
	if (options.length === 1) {
		options = expand(options[0], false).map((o) => `{${o}}`);
		if (options.length === 1) return post.map((p) => m.pre + options[0] + p);
	}
	const out: string[] = [];
	for (const option of options.flatMap((o) => expand(o, false))) {
		for (let k = 0; k < post.length && out.length < EXPANSION_MAX; k++) {
			const p = post[k];
			const expansion = m.pre + option + p;
			if (!isTop || expansion !== "") out.push(expansion);
		}
	}
	return out;
}

/**
 * The globs `path.matchesGlob(path, glob)` tries, one per brace
 * alternative: it matches when any of them matches segment by segment.
 * A `\` comes back as `/`, as the matcher reads it.
 */
export function nativeBraceExpand(glob: string): string[] {
	let str = glob.split("\\").join("/");
	if (!/\{(?:(?!\{).)*\}/.test(str)) return [str];
	// A leading `{}` is literal.
	if (str.startsWith("{}")) str = LITERAL_OPEN + LITERAL_CLOSE + str.slice(2);
	return expand(str, true).map((alt) =>
		alt.split(LITERAL_OPEN).join("{").split(LITERAL_CLOSE).join("}"),
	);
}
