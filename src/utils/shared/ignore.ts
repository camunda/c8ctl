/**
 * .c8ignore support — filter files/directories using .gitignore-style patterns.
 *
 * Default ignore patterns (always active):
 *   node_modules/
 *   target/
 *   .git/
 *
 * The `.c8ignore` file is resolved from the deploy/watch target directory
 * (via `resolveIgnoreBaseDir`), falling back to `process.cwd()` when no
 * target is specified. See #258.
 *
 * Pattern matching is implemented using `node:path#matchesGlob` (Node ≥ 21)
 * and supports the subset of gitignore-style rules documented below.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import nodePath, {
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";

const DEFAULT_PATTERNS = ["node_modules/", "target/", ".git/"];

const C8IGNORE_FILENAME = ".c8ignore";
const DOT_MARK = "\uE000";
const LITERAL_MARKER_ESCAPE = "\0";

/** A compiled set of .c8ignore / default patterns. */
export interface Ignore {
	ignores(path: string): boolean;
}

/** A single gitignore-style line compiled into `path.matchesGlob` globs. */
export interface ParsedPattern {
	negate: boolean;
	globs: string[];
	/** Match only this path entry, not descendants inherited from a directory. */
	entryGlobs: string[];
}

/**
 * Translate a single gitignore-style line into one or more glob patterns
 * suitable for `path.matchesGlob`.
 *
 * Rules applied (subset of gitignore spec). These mirror the behaviour of the
 * `ignore` npm package — see the `c8ignore-parity` regression guard:
 * - Lines starting with `#` and blank lines are skipped.
 * - A leading `!` negates the pattern.
 * - A trailing `/` restricts matching to directories: the pattern matches the
 *   directory entry (a path queried *with* a trailing slash, e.g. `build/`)
 *   and its contents, but NOT a bare path of the same name (`build`), which
 *   gitignore would treat as a file. The directory walker queries directory
 *   entries with a trailing slash, so traversal pruning still works.
 * - A trailing `/**` (e.g. `foo/**`) matches everything *inside* the directory
 *   but not the directory entry itself.
 * - A leading `/` or an embedded `/` anchors the pattern to the base dir.
 * - Otherwise the pattern matches at any depth.
 */
export function parsePattern(raw: string): ParsedPattern | null {
	// Trim trailing whitespace, except a space escaped with a backslash
	// (`foo\ `), which gitignore keeps.
	const trimmed = trimUnescapedTrailing(raw);
	if (!trimmed || trimmed.startsWith("#")) return null;

	const negate = trimmed.startsWith("!");
	const withoutNegate = negate ? trimmed.slice(1) : trimmed;

	// A trailing slash restricts the pattern to directories.
	const dirOnly = withoutNegate.endsWith("/");
	const withoutTrailing = withoutNegate.replace(/\/$/, "");
	// A leading / anchors the pattern to the base directory — the slash is a
	// positional marker, not part of the glob itself.
	const rawPattern = withoutTrailing.replace(/^\//, "");
	if (!rawPattern) return null;
	// `path.matchesGlob` reads a backslash as a path separator, not as an
	// escape, so gitignore escapes are rewritten into equivalent globs.
	const pattern = translateEscapes(rawPattern);
	if (pattern === null) return null;

	// Anchored: a leading slash, or any embedded slash, pins the pattern to the
	// base directory. Otherwise it matches at any depth.
	const anchored = withoutNegate.startsWith("/") || pattern.includes("/");

	let globs: string[];
	let entryGlobs: string[];
	if (dirOnly && pattern.endsWith("/**")) {
		// Directory-only with a trailing globstar (`dir/**/`): match the
		// subfolders of `dir/` (at any depth) and their contents, but NOT the
		// `dir/` entry itself — `**` would otherwise match zero segments, so
		// `dir/` (and files directly inside it) would match. Mirrors git.
		const core = pattern.slice(0, -3);
		globs = [`${core}/*/`, `${core}/*/**/`, `${core}/*/*`, `${core}/*/*/**`];
		entryGlobs = [`${core}/*/`, `${core}/*/**/`];
	} else if (dirOnly) {
		// Directory-only (`dir/`): match the directory entry (queried with a
		// trailing slash) and everything under it, but NOT a bare path of the
		// same name. `dir/**` matches `dir/` and `dir/child`, never bare `dir`.
		globs = anchored
			? [`${pattern}/**`]
			: [`${pattern}/**`, `**/${pattern}/**`];
		entryGlobs = anchored ? [`${pattern}/`] : [`${pattern}/`, `**/${pattern}/`];
	} else if (pattern.endsWith("/**")) {
		// Contents-only (`dir/**`): match everything inside the directory but
		// not the directory entry itself.
		const core = pattern.slice(0, -3);
		globs = [`${core}/*`, `${core}/*/**`];
		entryGlobs = [`${core}/*`, `${core}/*/`, `${core}/*/**`];
	} else if (anchored) {
		// Anchored entry: match the entry itself (file or directory) and its
		// contents. e.g. `/src`, `src/build`.
		globs = [pattern, `${pattern}/**`];
		entryGlobs = [pattern, `${pattern}/`];
	} else {
		// Unanchored entry: match as a file or directory at any depth.
		// e.g. `*.log` or `target` → the entry and its contents at any depth.
		globs = [pattern, `**/${pattern}`, `${pattern}/**`, `**/${pattern}/**`];
		entryGlobs = [pattern, `${pattern}/`, `**/${pattern}`, `**/${pattern}/`];
	}

	return { negate, globs, entryGlobs };
}

/** Trailing whitespace is dropped unless escaped with a backslash. */
function trimUnescapedTrailing(raw: string): string {
	let end = raw.trimEnd().length;
	if (end < raw.length) {
		let backslashes = 0;
		for (let k = end - 1; k >= 0 && raw[k] === "\\"; k--) backslashes++;
		if (backslashes % 2 === 1) end++;
	}
	return raw.slice(0, end);
}

/**
 * Rewrites gitignore backslash escapes into `path.matchesGlob` syntax, where a
 * backslash is a path separator. Outside a bracket class, an escaped special
 * character becomes a one-character class (`\*` → `[*]`); inside a class, the
 * escapes are resolved and the members reordered so that `]` stands first and
 * `-` last, where they are literal. Returns `null` for a pattern ending in a
 * lone backslash, which gitignore treats as matching nothing.
 */
export function translateEscapes(pattern: string): string | null {
	let out = "";
	// Open unescaped braces: `true` for a brace expansion (`{a,b}`,
	// `{1..3}`), kept for the matcher; `false` for a literal brace.
	const braces: boolean[] = [];
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		let piece: string;
		if (c === "\\") {
			if (i + 1 >= pattern.length) return null;
			piece = literalChar(pattern[++i]);
		} else if (c === "[") {
			const close = classEnd(pattern, i);
			if (close === -1) {
				piece = "[[]";
			} else {
				piece = translateClass(pattern.slice(i + 1, close));
				i = close;
			}
		} else if (c === "{") {
			const expansion = pattern[i - 1] !== "$" && isBraceExpansion(pattern, i);
			braces.push(expansion);
			piece = expansion ? "{" : LITERAL_MARKS["{"];
		} else if (c === "}") {
			piece = braces.pop() ? "}" : LITERAL_MARKS["}"];
		} else if (c === ",") {
			// Only a comma directly inside a brace expansion separates
			// alternatives; any other comma is literal.
			piece = braces.at(-1) ? "," : LITERAL_MARKS[","];
		} else {
			piece = c === "!" && pattern[i + 1] === "(" ? c : literalPatternChar(c);
		}
		out += piece;
	}
	return out;
}

/**
 * Whether the unescaped `{` at `start` opens a brace expansion: it has a
 * matching `}` and its body holds a top-level comma or is a `x..y`
 * sequence. Any other brace is literal, as in gitignore.
 */
function isBraceExpansion(pattern: string, start: number): boolean {
	let depth = 0;
	let comma = false;
	for (let j = start + 1; j < pattern.length; j++) {
		const c = pattern[j];
		if (c === "\\") {
			j++;
		} else if (c === "[") {
			const close = classEnd(pattern, j);
			if (close !== -1) j = close;
		} else if (c === "{") {
			depth++;
		} else if (c === "}") {
			if (depth === 0) {
				return (
					comma ||
					/^(-?\d+\.\.-?\d+|[A-Za-z]\.\.[A-Za-z])(\.\.-?\d+)?$/.test(
						pattern.slice(start + 1, j),
					)
				);
			}
			depth--;
		} else if (c === "," && depth === 0) {
			comma = true;
		}
	}
	return false;
}

/** A single character as a glob that matches exactly that character. */
function literalChar(c: string): string {
	const marker = LITERAL_MARKS[c];
	if (marker) return marker;
	if (LITERAL_MARKER_VALUES.has(c)) return encodeLiteralMarker(c);
	if (/[A-Za-z0-9/!^]/.test(c)) return c;
	return c === "]" ? "[]]" : `[${c}]`;
}

/**
 * Characters `path.matchesGlob` cannot match literally: a backslash is a
 * separator, braces trigger brace expansion even inside a class, and a comma
 * inside a brace group splits it even inside a class. The pattern spells them
 * as private-use markers, which are remapped per path before matching so a
 * filename containing the same private-use character stays distinct.
 */
const LITERAL_MARKS: Record<string, string> = {
	"\\": "\uE001",
	"{": "\uE002",
	"}": "\uE003",
	",": "\uE004",
	"!": "\uE005",
};

const LITERAL_MARKER_VALUES = new Set([
	DOT_MARK,
	...Object.values(LITERAL_MARKS),
]);
type CharacterClassRange = {
	from: number;
	to: number;
	markers: ReadonlySet<string>;
};
type PosixCharacterClass = {
	pattern: string;
	markers: ReadonlySet<string>;
};

function encodeLiteralMarker(c: string): string {
	return `${LITERAL_MARKER_ESCAPE}${c}`;
}

function literalPatternChar(c: string): string {
	return (
		LITERAL_MARKS[c] ??
		(LITERAL_MARKER_VALUES.has(c) ? encodeLiteralMarker(c) : c)
	);
}

export function markLiteralChars(path: string): string {
	return path.replace(/[\\{},!]/g, (c) => LITERAL_MARKS[c]);
}

/** Replace the escape tokens for literal marker characters in a translated glob. */
export function decodeLiteralMarkerEscapes(glob: string): string {
	let decoded = "";
	for (let i = 0; i < glob.length; i++) {
		if (
			glob[i] === LITERAL_MARKER_ESCAPE &&
			LITERAL_MARKER_VALUES.has(glob[i + 1] ?? "")
		) {
			decoded += glob[++i];
		} else {
			decoded += glob[i];
		}
	}
	return decoded;
}

/**
 * Splits the range `start-end` into members safe inside a class: subranges
 * without `,`, `-`, `[`, `\\`, `]`, `{` or `}`, plus those characters on
 * their own (as `-`, `[`, `]` or markers). No subrange starts or ends with
 * `-`, which next to another member would read as a different range. An
 * inverted range matches only its start, as in git.
 */
function splitRange(start: string, end: string): string[] {
	const from = start.codePointAt(0) ?? 0;
	const to = end.codePointAt(0) ?? 0;
	if (from > to) return [literalPatternChar(start)];
	const parts: string[] = [];
	let runStart = from;
	const flush = (upTo: number) => {
		if (upTo < runStart) return;
		const a = String.fromCodePoint(runStart);
		const b = String.fromCodePoint(upTo);
		parts.push(upTo === runStart ? a : `${a}-${b}`);
	};
	for (const special of [
		"!",
		",",
		"-",
		"[",
		"\\",
		"]",
		"{",
		"}",
		DOT_MARK,
		...Object.values(LITERAL_MARKS),
	]) {
		const code = special.codePointAt(0) ?? 0;
		if (code < from || code > to) continue;
		flush(code - 1);
		parts.push(literalPatternChar(special));
		runStart = code + 1;
	}
	flush(to);
	return parts;
}

/**
 * A `[:name:]`, `[.x.]` or `[=x=]` class member, plus the markers of the
 * characters `markLiteralChars` rewrites that it matches: a marker is not
 * punctuation (or ASCII), so `[:punct:]` alone would stop matching `{`.
 * Adding the markers also keeps a negated class rejecting them.
 */
function namedClassMembers(member: string): string[] {
	const inner = member.slice(2, -2);
	if (member[1] !== ":") {
		const marker = LITERAL_MARKS[inner];
		return marker
			? [marker]
			: LITERAL_MARKER_VALUES.has(inner)
				? [encodeLiteralMarker(inner)]
				: [member];
	}
	return /^(punct|graph|print|ascii)$/.test(inner)
		? [member, ...Object.values(LITERAL_MARKS)]
		: [member];
}

/** Rewrites the body of a bracket class (between `[` and `]`). */
function translateClass(body: string): string {
	let negate = "";
	let k = 0;
	if (body[0] === "!" || body[0] === "^") {
		negate = "!";
		k = 1;
	}
	const items: string[] = [];
	let closeBracket = false;
	let openBracket = false;
	let hyphen = false;
	const readChar = (): string => {
		if (body[k] === "\\" && k + 1 < body.length) {
			k += 2;
			return body[k - 1];
		}
		return body[k++];
	};
	while (k < body.length) {
		if (body[k] === "[" && /[:.=]/.test(body[k + 1] ?? "")) {
			const end = body.indexOf(`${body[k + 1]}]`, k + 2);
			if (end !== -1) {
				items.push(...namedClassMembers(body.slice(k, end + 2)));
				k = end + 2;
				continue;
			}
		}
		const start = readChar();
		// Any member, a leading `-` included, starts a range when a `-` and
		// another member follow, as in git: `[--0]` is the range `-` to `0`.
		const isRange = body[k] === "-" && k + 1 < body.length;
		if (isRange) {
			k++;
			const end = readChar();
			for (const part of splitRange(start, end)) {
				if (part === "]") closeBracket = true;
				else if (part === "[") openBracket = true;
				else if (part === "-") hyphen = true;
				else items.push(part);
			}
		} else if (start === "]") {
			closeBracket = true;
		} else if (start === "[") {
			openBracket = true;
		} else if (start === "-") {
			hyphen = true;
		} else {
			items.push(literalPatternChar(start));
		}
	}
	// A literal `[` goes last, where it cannot open a `[:name:]` class with
	// the member after it.
	if (openBracket) items.push("[");
	// A leading `!` or `^` (alone or as a range start) would negate the
	// class; move it after another member.
	if (!negate && !closeBracket && /^[!^]/.test(items[0] ?? "")) {
		const rest = items.findIndex((it) => !/^[!^]/.test(it));
		if (rest !== -1) {
			items.unshift(...items.splice(rest, 1));
		} else if (items[0].length === 1 && items.length === 1) {
			return hyphen ? `[-${items[0]}]` : items[0];
		} else {
			// Only `!`/`^` members. Lead with a char inside one of the ranges
			// (the one after its `!`/`^` start); with no range there is no safe
			// leader, so match the literal members by alternation instead.
			const range = items.find((it) => it.length > 1);
			if (!range) {
				const alts = [...new Set(items)];
				if (hyphen) alts.push("-");
				return `@(${alts.join("|")})`;
			}
			items.unshift(String.fromCharCode(range.charCodeAt(0) + 1));
		}
	}
	if (!negate && !closeBracket && !hyphen && items.length === 0)
		return "\uE00F"; // matches no path
	return `[${negate}${closeBracket ? "]" : ""}${items.join("")}${hyphen ? "-" : ""}]`;
}

/** Whether a project-relative, `/`-separated path matches a parsed pattern. */
export function matchesParsedPattern(
	path: string,
	{ globs }: ParsedPattern,
): boolean {
	const match = prepareLiteralMatch(path, globs);
	return match.globs.some((glob) => matchesGlob(match.path, glob));
}

function matchesPatternEntry(
	path: string,
	{ entryGlobs }: ParsedPattern,
): boolean {
	const match = prepareLiteralMatch(path, entryGlobs);
	return match.globs.some((glob) => matchesGlobDot(match.path, glob));
}

export function prepareLiteralMatch(
	path: string,
	globs: string[],
): { path: string; globs: string[] } {
	const markerValues = [...LITERAL_MARKER_VALUES];
	const needsRemapping = new Set(
		markerValues.filter(
			(marker) =>
				path.includes(marker) ||
				Object.entries(LITERAL_MARKS).some(([character, value]) => {
					return value === marker && path.includes(character);
				}) ||
				globs.some((glob) => glob.includes(encodeLiteralMarker(marker))),
		),
	);
	const unavailable = new Set(
		[...path, ...globs].flatMap((value) => [...value]),
	);
	for (const marker of markerValues) unavailable.add(marker);
	const ranges = globs.flatMap(characterClassRanges);
	const classes = globs.flatMap(posixCharacterClasses);
	const remapped = new Map<string, string>();
	let nextCandidate = 0xe100;
	for (const marker of needsRemapping) {
		const candidate = findLiteralMatchCandidate({
			unavailable,
			ranges,
			classes,
			start: nextCandidate,
			marker,
		});
		if (!candidate) {
			throw new Error(
				"Unable to safely match path: no unused marker is available",
			);
		}
		nextCandidate = candidate.codePoint + 1;
		unavailable.add(candidate.candidate);
		remapped.set(marker, candidate.candidate);
	}

	const markedPath = [...path]
		.map((character) => {
			const literalMark = LITERAL_MARKS[character];
			if (literalMark) return remapped.get(literalMark) ?? literalMark;
			return character === DOT_MARK
				? (remapped.get(DOT_MARK) ?? character)
				: character;
		})
		.join("");
	const markedGlobs = globs.map((glob) => {
		let marked = "";
		for (let i = 0; i < glob.length; i++) {
			if (
				glob[i] === LITERAL_MARKER_ESCAPE &&
				LITERAL_MARKER_VALUES.has(glob[i + 1] ?? "")
			) {
				const sourceMarker = glob[++i];
				marked +=
					sourceMarker === DOT_MARK
						? (remapped.get(sourceMarker) ?? sourceMarker)
						: sourceMarker;
			} else {
				marked += remapped.get(glob[i]) ?? glob[i];
			}
		}
		return marked;
	});

	return { path: markedPath, globs: markedGlobs };
}

function findLiteralMatchCandidate({
	unavailable,
	ranges,
	classes,
	start,
	marker,
}: {
	unavailable: Set<string>;
	ranges: readonly CharacterClassRange[];
	classes: readonly PosixCharacterClass[];
	start: number;
	marker: string;
}): { codePoint: number; candidate: string } | null {
	for (const [first, last] of [
		[start, 0xf8ff],
		[1, 0xffff],
	]) {
		for (let codePoint = first; codePoint <= last; codePoint++) {
			if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
			const candidate = String.fromCodePoint(codePoint);
			if (
				!unavailable.has(candidate) &&
				!/[\\/{},!()[\]*?]/.test(candidate) &&
				!ranges.some(
					({ from, to, markers }) =>
						codePoint >= from && codePoint <= to && !markers.has(marker),
				) &&
				!classes.some(
					({ pattern, markers }) =>
						matchesGlob(`x${candidate}`, pattern) !== markers.has(marker),
				)
			) {
				return { codePoint, candidate };
			}
		}
	}
	return null;
}

function posixCharacterClasses(glob: string): PosixCharacterClass[] {
	const classes: PosixCharacterClass[] = [];
	for (let i = 0; i < glob.length; i++) {
		if (glob[i] !== "[") continue;
		const close = classEnd(glob, i);
		if (close === -1) continue;
		const body = glob.slice(i + 1, close);
		for (const match of body.matchAll(/\[:[a-z]+:\]/g)) {
			const name = match[0];
			if (/^\[:(punct|graph|print|ascii):\]$/.test(name)) continue;
			const pattern = `x[${name}]`;
			const markers = new Set(
				[...LITERAL_MARKER_VALUES].filter((marker) => {
					const source = literalMarkerSource(marker);
					return source !== undefined && matchesGlob(`x${source}`, pattern);
				}),
			);
			classes.push({ pattern, markers });
		}
		i = close;
	}
	return classes;
}

function literalMarkerSource(marker: string): string | undefined {
	if (marker === DOT_MARK) return ".";
	return Object.entries(LITERAL_MARKS).find(
		([, value]) => value === marker,
	)?.[0];
}

function characterClassRanges(glob: string): CharacterClassRange[] {
	const ranges: CharacterClassRange[] = [];
	for (let i = 0; i < glob.length; i++) {
		if (glob[i] !== "[") continue;
		const close = classEnd(glob, i);
		if (close === -1) continue;
		const body = glob.slice(i + 1, close);
		const markers = new Set(
			[...LITERAL_MARKER_VALUES].filter((marker) => {
				const encoded = encodeLiteralMarker(marker);
				return marker === DOT_MARK
					? body.includes(encoded)
					: body.replaceAll(encoded, "").includes(marker);
			}),
		);
		let k = body[0] === "!" || body[0] === "^" ? 1 : 0;
		if (body[k] === "]") k++;
		const readChar = (): string => {
			if (body[k] === "\\" && k + 1 < body.length) {
				k++;
			}
			return body[k++] ?? "";
		};
		while (k < body.length) {
			if (body[k] === "[" && /[:.=]/.test(body[k + 1] ?? "")) {
				const end = body.indexOf(`${body[k + 1]}]`, k + 2);
				if (end !== -1) {
					k = end + 2;
					continue;
				}
			}
			const start = readChar();
			if (body[k] !== "-" || k + 1 >= body.length) continue;
			k++;
			const end = readChar();
			const from = start.codePointAt(0);
			const to = end.codePointAt(0);
			if (from !== undefined && to !== undefined && from <= to) {
				ranges.push({ from, to, markers });
			}
		}
		i = close;
	}
	return ranges;
}

/**
 * Replaces the leading dot of a path segment. `path.matchesGlob` never lets
 * `*`, `?` or `**` match a dot-prefixed segment, but gitignore does.
 * Replacing that dot, in the path and in the pattern, with one character that
 * is not a dot lets the wildcards match it while keeping character counts
 * (`?` still stands for exactly one character). A dot in the pattern
 * (`.git/`, `*.log`, `[.]x`) also accepts the marker, so a literal dot still
 * requires a dot in the path.
 */
function markDotSegments(path: string): string {
	return path
		.split("/")
		.map((s) => (s.startsWith(".") ? `${DOT_MARK}${s.slice(1)}` : s))
		.join("/");
}

/**
 * Lets every dot of a pattern segment match the marker: a literal dot
 * (`.`, `\\.`) outside a class becomes `[.<marker>]`, and a bracket class that
 * accepts a dot also accepts the marker. The marker only ever stands at the
 * start of a path segment, so this matters only where the dot can line up
 * with it (`.git`, `*.log`, `[.]archive`).
 */
function markDotPatternSegment(segment: string): string {
	let out = "";
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i];
		if (c === "\\" && i + 1 < segment.length) {
			const next = segment[++i];
			out += next === "." ? `[.${DOT_MARK}]` : `\\${next}`;
		} else if (c === ".") {
			out += `[.${DOT_MARK}]`;
		} else if (c === "[") {
			const close = classEnd(segment, i);
			if (close === -1) {
				out += c;
				continue;
			}
			const cls = segment.slice(i, close + 1);
			// Ask the matcher itself whether the class accepts a dot (ranges
			// such as `[+-0]`, negations, POSIX classes), then let the class
			// or the marker match, without editing the class.
			// A negated class that rejects the dot must reject the marker too.
			if (matchesGlob("x.", `x${cls}`)) {
				out += `@(${cls}|${DOT_MARK})`;
			} else if (cls[1] === "!" || cls[1] === "^") {
				// Add the marker last, so a leading `-` or `]` stays literal:
				// `matchesGlob` reads a backslash as a separator, not an escape.
				// A trailing `-` stays last to remain literal too.
				// A trailing `-` that closes a range (`+--`) is an endpoint, not a
				// literal, so it must keep its place.
				const content = cls.slice(2, -1);
				const marked = endsWithLiteralHyphen(content)
					? `${content.slice(0, -1)}${DOT_MARK}-`
					: `${content}${DOT_MARK}`;
				out += `[${cls[1]}${marked}]`;
			} else {
				out += cls;
			}
			i = close;
		} else {
			out += c;
		}
	}
	return out;
}

/**
 * Whether a bracket class body (without `[`, `[!` and `]`) ends in a `-` that
 * is a literal rather than the end of a range such as `+--`. Walks the body
 * as terms: `[:name:]`-style classes, escaped characters, ranges `a-b` and
 * single characters; a first `]` or `-` is literal, and a `[:name:]` class
 * cannot start a range.
 */
function endsWithLiteralHyphen(content: string): boolean {
	if (content.length < 2 || !content.endsWith("-")) return false;
	const term = (k: number): number => {
		if (content[k] === "\\") return k + 2;
		if (content[k] === "[" && /[:.=]/.test(content[k + 1] ?? "")) {
			const end = content.indexOf(`${content[k + 1]}]`, k + 2);
			if (end !== -1) return end + 2;
		}
		return k + 1;
	};
	let k = 0;
	while (k < content.length) {
		if (k === content.length - 1) return true;
		const next = term(k);
		// A `[:name:]` class cannot start a range, so a `-` after it is literal.
		const isNamedClass = content[k] === "[" && content[k + 1] === ":";
		if (!isNamedClass && content[next] === "-" && next + 1 < content.length) {
			// A range ends in a single character, never a `[:name:]` class.
			k = content[next + 1] === "\\" ? next + 3 : next + 2;
		} else {
			k = next;
		}
	}
	return false;
}

/**
 * Index of the `]` closing the bracket expression that opens at `start`, or -1.
 * A `]` right after `[`, `[!` or `[^` is literal, a backslash escapes the next
 * character, and `[:name:]` (also `[.x.]`, `[=x=]`) is skipped as a whole.
 * The end of a range is a single character, as in git: in `[a-[:digit:]]`
 * the `[` ends the range `a-[` and the first `]` closes the class.
 */
function classEnd(segment: string, start: number): number {
	let j = start + 1;
	if (segment[j] === "!" || segment[j] === "^") j++;
	// Whether the previous term was a single character, which a `-` turns
	// into a range start.
	let afterChar = false;
	if (segment[j] === "]") {
		j++;
		afterChar = true;
	}
	for (; j < segment.length; j++) {
		const c = segment[j];
		if (
			c === "-" &&
			afterChar &&
			j + 1 < segment.length &&
			segment[j + 1] !== "]"
		) {
			j++;
			if (segment[j] === "\\") j++;
			afterChar = false;
		} else if (c === "\\") {
			j++;
			afterChar = true;
		} else if (c === "[" && /[:.=]/.test(segment[j + 1] ?? "")) {
			const end = segment.indexOf(`${segment[j + 1]}]`, j + 2);
			if (end !== -1) {
				j = end + 1;
				afterChar = false;
			} else {
				afterChar = true;
			}
		} else if (c === "]") {
			return j;
		} else {
			afterChar = true;
		}
	}
	return -1;
}

function markDotPatternSegments(pattern: string): string {
	return pattern.split("/").map(markDotPatternSegment).join("/");
}

/**
 * `matchesGlob` with gitignore's dot rule: wildcards also match names that
 * start with a dot. Used for `.c8ignore` only; `deployResources` keeps the
 * documented rule that wildcards skip dot names.
 */
export function matchesGlobDot(path: string, pattern: string): boolean {
	return matchesGlob(markDotSegments(path), markDotPatternSegments(pattern));
}

/**
 * `path.matchesGlob`, looked up at call time. A named import would make Node.js
 * releases without it (<20.17, 22.0–22.4) fail to load the whole CLI, before
 * the unsupported-Node.js warning can print.
 */
export function matchesGlob(path: string, pattern: string): boolean {
	return nodePath.matchesGlob(path, pattern);
}

function buildIgnoreChecker(
	patterns: ParsedPattern[],
): (path: string) => boolean {
	const matchesEntry = matchesPatternEntry;

	// gitignore rule: you cannot re-include a file if a parent directory of
	// that file is excluded. Returns true when any parent directory of `rel` is
	// ignored by the first `upTo` patterns (last-match-wins for ancestors).
	// Ancestors are directories, so they are queried with a trailing slash —
	// otherwise directory-only patterns (`dir/`) would not match them.
	const ancestorIgnored = (rel: string, upTo: number): boolean => {
		const pathSegments = rel.split("/");
		const directorySegments =
			pathSegments.at(-1) === "" ? pathSegments.slice(0, -1) : pathSegments;

		return directorySegments.slice(0, -1).some((_, depth) => {
			const ancestor = `${directorySegments.slice(0, depth + 1).join("/")}/`;
			return patterns
				.slice(0, upTo)
				.reduce(
					(ignored, p) => (matchesEntry(ancestor, p) ? !p.negate : ignored),
					false,
				);
		});
	};

	return (rel: string): boolean => {
		const entryIgnored = patterns.reduce<boolean>((ignored, p) => {
			if (!matchesEntry(rel, p)) return ignored;
			return !p.negate;
		}, false);

		return entryIgnored || ancestorIgnored(rel, patterns.length);
	};
}

/**
 * Load ignore rules from the `.c8ignore` file in `baseDir` (if present)
 * merged with built-in default patterns.
 */
export function loadIgnoreRules(baseDir: string): Ignore {
	const lines = [...DEFAULT_PATTERNS];

	const ignoreFilePath = join(baseDir, C8IGNORE_FILENAME);
	if (existsSync(ignoreFilePath)) {
		const content = readFileSync(ignoreFilePath, "utf-8");
		lines.push(...content.split("\n"));
	}

	const patterns = lines
		.map(parsePattern)
		.filter((p): p is ParsedPattern => p !== null);

	return { ignores: buildIgnoreChecker(patterns) };
}

/**
 * Check whether a path should be ignored.
 *
 * `filePath` must be an absolute path.
 * Directory entries must include a trailing path separator.
 * `baseDir` is the root directory the ignore rules are relative to.
 *
 * Returns `true` when the path matches an ignore rule.
 */
export function isIgnored(
	ig: Ignore,
	filePath: string,
	baseDir: string,
): boolean {
	const directoryEntry = filePath.endsWith("/") || filePath.endsWith(sep);
	let rel = relative(baseDir, filePath);
	// `ignore` expects forward-slash separators
	if (sep !== "/") {
		rel = rel.split(sep).join("/");
	}
	if (directoryEntry && rel !== "" && !rel.endsWith("/")) {
		rel += "/";
	}
	// Paths outside baseDir can't be ignored.
	// On Windows, when filePath is on a different drive than baseDir,
	// `relative()` returns the absolute path unchanged. `isAbsolute` catches
	// that case alongside the regular "../" guard.
	if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
		return false;
	}
	return ig.ignores(rel);
}

/**
 * Determine the base directory for `.c8ignore` lookup from the paths the
 * user passed to `deploy` or `watch`.
 *
 * - Single directory path → use that directory.
 * - Single file path → use its parent directory.
 * - Multiple paths → deepest common ancestor directory.
 * - No paths → fall back to `process.cwd()`.
 *
 * When no target is specified the CLI defaults to `["."]`, so
 * `resolve(".")` === `process.cwd()` — backward-compatible.
 */
export function resolveIgnoreBaseDir(paths: string[]): string {
	if (paths.length === 0) return resolve(process.cwd());

	const toDir = (p: string): string => {
		const abs = resolve(p);
		try {
			return statSync(abs).isDirectory() ? abs : dirname(abs);
		} catch {
			// Path may not exist yet; use parent directory
			return dirname(abs);
		}
	};

	const dirs = paths.map(toDir);
	if (dirs.length === 1) return dirs[0];

	// Multiple paths: find deepest common ancestor.
	// On Windows, drive letters are case-insensitive (c:\ === C:\),
	// so we compare segments case-insensitively on win32.
	const caseFold =
		process.platform === "win32"
			? (s: string) => s.toLowerCase()
			: (s: string) => s;
	const segments = dirs.map((d) => d.split(sep));

	const common: string[] = [];
	const maxCommonLength = Math.min(...segments.map((s) => s.length));
	for (let i = 0; i < maxCommonLength; i++) {
		const seg = segments[0][i];
		if (!segments.every((s) => caseFold(s[i]) === caseFold(seg))) {
			break;
		}
		common.push(seg);
	}

	if (common.length === 0) return resolve(process.cwd());

	// Normalize filesystem root: on POSIX [''] → '/', on Windows ['C:'] → 'C:\'
	const joined = common.join(sep);
	return joined === "" || joined.endsWith(":") ? resolve(joined + sep) : joined;
}

/**
 * Load "deploy-always" rules from a `.c8ignore` file.
 *
 * Reads only the negation patterns (`!pattern`) and builds a positive
 * matcher from them — stripping the `!` prefix. The resulting `Ignore`
 * matches files that should always be deployed (regardless of the
 * extension allow-list) because the user negated them in `.c8ignore`.
 *
 * Returns `null` when no `.c8ignore` exists or it contains no negation
 * patterns.
 */
export function loadDeployAlwaysRules(baseDir: string): Ignore | null {
	const ignoreFilePath = join(baseDir, C8IGNORE_FILENAME);
	if (!existsSync(ignoreFilePath)) return null;

	const content = readFileSync(ignoreFilePath, "utf-8");
	const positivePatterns: ParsedPattern[] = [];

	for (const raw of content.split("\n")) {
		// Parse the full line so `parsePattern` handles comment detection,
		// negation stripping, and anchoring correctly. A manual `!` strip
		// before parsing would mis-classify patterns like `!#file` (the `#`
		// would be treated as a comment after the `!` is removed).
		const parsed = parsePattern(raw);
		if (parsed?.negate) {
			positivePatterns.push({ ...parsed, negate: false });
		}
	}

	if (positivePatterns.length === 0) return null;
	return { ignores: buildIgnoreChecker(positivePatterns) };
}
