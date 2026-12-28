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
import { C8ctlError } from "../../core/index.ts";

const DEFAULT_PATTERNS = ["node_modules/", "target/", ".git/"];

const C8IGNORE_FILENAME = ".c8ignore";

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
	// As git does, trim only trailing spaces: tabs and other whitespace stay
	// part of the pattern. A CRLF line ending's `\r` is dropped first. A
	// backslash escapes the next character as in gitignore (`\*.bpmn` is a
	// file named `*.bpmn`); escapes are rewritten for the matcher in
	// `unescapePatternClasses` / `markDotPatternSegment`.
	const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
	// Linear scans, not regexes: `/ +$/` backtracks quadratically on long
	// runs of spaces.
	let end = line.length;
	while (end > 0 && line[end - 1] === " ") end--;
	let trimmed = line.slice(0, end);
	// As in git, a backslash keeps the space after it (`a\ `): the escaped
	// space stays part of the pattern.
	if (end < line.length) {
		let slashes = 0;
		while (slashes < end && line[end - 1 - slashes] === "\\") slashes++;
		if (slashes % 2 === 1) trimmed += " ";
	}
	if (!trimmed || trimmed.startsWith("#")) return null;

	const negate = trimmed.startsWith("!");
	const withoutNegate = negate ? trimmed.slice(1) : trimmed;

	// A trailing slash restricts the pattern to directories.
	const dirOnly = withoutNegate.endsWith("/");
	const withoutTrailing = withoutNegate.replace(/\/$/, "");
	// A leading / anchors the pattern to the base directory — the slash is a
	// positional marker, not part of the glob itself.
	// An escaped slash (`a\/b`) is a plain separator to git.
	const pattern = unescapeSlashes(withoutTrailing.replace(/^\//, ""));
	if (!pattern) return null;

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

/** Replaces each escaped `/` (outside a bracket class) with a plain `/`. */
function unescapeSlashes(pattern: string): string {
	if (!pattern.includes("\\/")) return pattern;
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "\\" && i + 1 < pattern.length) {
			const next = pattern[++i];
			out += next === "/" ? "/" : c + next;
		} else if (c === "[") {
			const close = classEnd(pattern, i);
			if (close === -1) {
				out += c;
				continue;
			}
			out += pattern.slice(i, close + 1);
			i = close;
		} else {
			out += c;
		}
	}
	return out;
}

/** Whether a project-relative, `/`-separated path matches a parsed pattern. */
export function matchesParsedPattern(
	path: string,
	parsed: ParsedPattern,
): boolean {
	// Brace groups are expanded before classes are rewritten: a rewritten
	// class can hold a `,` (`[:punct:]`), which the matcher would otherwise
	// read as a brace separator.
	return matchersOf(parsed).some((alt) => matchesGlob(path, alt));
}

/**
 * The rewritten brace alternatives of a pattern's globs, built once per
 * pattern and reused for every path checked against it. Alternatives git
 * never matches (an unknown `[:name:]` class) are dropped.
 */
const MATCHERS = new WeakMap<ParsedPattern, string[]>();

function matchersOf(parsed: ParsedPattern): string[] {
	let matchers = MATCHERS.get(parsed);
	if (matchers === undefined) {
		matchers = parsed.globs.flatMap((g) =>
			expandBraces(g).flatMap((alt) => {
				const rewritten = unescapePatternClasses(alt);
				return rewritten === null ? [] : [rewritten];
			}),
		);
		MATCHERS.set(parsed, matchers);
	}
	return matchers;
}

/**
 * `matchesGlob` on a glob whose classes are rewritten for the matcher (see
 * `unescapePatternClasses`). A glob git never matches (an unknown
 * `[:name:]` class) matches nothing, whatever the path.
 */
export function matchesUnescaped(path: string, glob: string): boolean {
	const rewritten = unescapePatternClasses(glob);
	return rewritten !== null && matchesGlob(path, rewritten);
}

/**
 * Expand comma brace groups (`{a,b}`, nesting allowed) into alternative
 * globs. Braces without a top-level comma (`{1..3}`, a literal `{x}`) and braces
 * inside a bracket class (`[{a,b}]`) are left to the matcher, so numeric
 * ranges never count toward MAX_BRACE_ALTERNATIVES. The bound is checked before
 * every split, a single group with too many options included.
 */
export const MAX_BRACE_ALTERNATIVES = 1024;

export function expandBraces(glob: string): string[] {
	// A worklist, not recursion: a long chain of groups must not exhaust the
	// call stack, and the limit is checked before every split.
	const tooMany = () =>
		new C8ctlError(
			"invalid-config",
			`Pattern "${glob}" expands to more than ${MAX_BRACE_ALTERNATIVES} brace alternatives; split it into several patterns.`,
			{ field: "deployResources" },
		);
	const out: string[] = [];
	const pending: string[] = [glob];
	for (
		let current = pending.pop();
		current !== undefined;
		current = pending.pop()
	) {
		const split = splitFirstGroup(current);
		if (split === null) {
			if (out.length >= MAX_BRACE_ALTERNATIVES) throw tooMany();
			out.push(current);
			continue;
		}
		if (out.length + pending.length + split.length > MAX_BRACE_ALTERNATIVES) {
			throw tooMany();
		}
		// Push in reverse so alternatives come out in source order.
		for (let k = split.length - 1; k >= 0; k--) pending.push(split[k]);
	}
	return out;
}

/** The globs the first expandable brace group yields, or null if none. */
function splitFirstGroup(glob: string): string[] | null {
	let depth = 0;
	let start = -1;
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "\\") {
			i++;
		} else if (ch === "[") {
			// A bracket class is one character to the matcher: braces inside
			// it (`[{a,b}]`) are members, not alternatives. Classes never span
			// a `/`, so look for the end within this segment only.
			const segEnd = glob.indexOf("/", i);
			const segment = glob.slice(i, segEnd === -1 ? glob.length : segEnd);
			const close = classEnd(segment, 0);
			if (close !== -1) i += close;
		} else if (ch === "{") {
			if (depth === 0) {
				// A `${...}` group is literal to the native matcher: skip it.
				if (glob[i - 1] === "$") {
					const close = groupEnd(glob, i);
					if (close !== -1) {
						i = close;
						continue;
					}
				}
				start = i;
			}
			depth++;
		} else if (ch === "}" && depth > 0) {
			depth--;
			if (depth === 0) {
				const options = splitTopLevel(glob.slice(start + 1, i));
				if (options.length > 1) {
					const prefix = glob.slice(0, start);
					const suffix = glob.slice(i + 1);
					return options.map((o) => `${prefix}${o}${suffix}`);
				}
			}
		}
	}
	return null;
}

/** Index of the `}` closing the brace group that opens at `open`, or -1. */
export function groupEnd(glob: string, open: number): number {
	let depth = 0;
	for (let i = open; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "\\") i++;
		else if (ch === "[") {
			// A class is one character: its braces (`[{}]`) are members.
			const segEnd = glob.indexOf("/", i);
			const segment = glob.slice(i, segEnd === -1 ? glob.length : segEnd);
			const close = classEnd(segment, 0);
			if (close !== -1) i += close;
		} else if (ch === "{") depth++;
		else if (ch === "}" && --depth === 0) return i;
	}
	return -1;
}

/** Split a brace body on its top-level commas. */
function splitTopLevel(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = "";
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "\\") {
			current += ch + (body[i + 1] ?? "");
			i++;
			continue;
		}
		if (ch === "[") {
			// A class is one character: a `,` in it (`[a,b]`) is a member.
			const segEnd = body.indexOf("/", i);
			const segment = body.slice(i, segEnd === -1 ? body.length : segEnd);
			const close = classEnd(segment, 0);
			if (close !== -1) {
				current += segment.slice(0, close + 1);
				i += close;
				continue;
			}
		}
		if (ch === "{" || ch === "(") depth++;
		if ((ch === "}" || ch === ")") && depth > 0) depth--;
		if (ch === "," && depth === 0) {
			parts.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	parts.push(current);
	return parts;
}

/**
 * Rewrites every bracket class with escaped members (`[a\\-z]`) in a glob
 * into the form `matchesGlob` reads as intended (see `unescapeClass`), so
 * `deployResources` reads classes as `.c8ignore` and git do. Escapes outside
 * a class are kept as written. Returns null for a glob git never matches:
 * one naming an unknown `[:name:]` class.
 */
export function unescapePatternClasses(pattern: string): string | null {
	if (!pattern.includes("\\") && !pattern.includes("[")) return pattern;
	let never = false;
	const out = pattern
		.split("/")
		.map((segment) => {
			let out = "";
			for (let i = 0; i < segment.length; i++) {
				const c = segment[i];
				if (c === "\\") {
					// `matchesGlob` reads a backslash as a separator, so a
					// gitignore escape becomes a glob matching that literal
					// character. A trailing backslash never matches in git.
					if (i + 1 >= segment.length) {
						never = true;
						return segment;
					}
					out += literalGlob(segment[++i]);
				} else if (c === "[") {
					const close = classEnd(segment, i);
					if (close === -1) {
						out += c;
						continue;
					}
					const cls = segment.slice(i, close + 1);
					// git never matches a pattern naming an unknown class.
					if (hasUnknownPosixClass(cls)) {
						never = true;
						return segment;
					}
					out += unescapeClass(cls);
					i = close;
				} else {
					out += c;
				}
			}
			return out;
		})
		.join("/");
	return never ? null : out;
}

function matchesPatternEntry(
	path: string,
	{ entryGlobs }: ParsedPattern,
): boolean {
	return entryGlobs.some((g) => matchesGlobDot(path, g));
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
const DOT_MARK = "\uE000";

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
		if (c === "\\") {
			// A gitignore escape: the next byte is literal. `matchesGlob`
			// reads a backslash as a separator, so the byte is written as a
			// glob matching only itself. A trailing backslash never matches.
			if (i + 1 >= segment.length) return NEVER;
			const next = segment[++i];
			out +=
				next === "."
					? `[.${DOT_MARK}]`
					: /[A-Za-z0-9$]/.test(next)
						? next
						: next === "{" || next === "}"
							? literalGlob(next)
							: byteSetClass(new Set([next.charCodeAt(0)]));
		} else if (c === ".") {
			out += `[.${DOT_MARK}]`;
		} else if (c === "[") {
			// git reads the class itself (see `scanGitClass`); it is rebuilt as
			// the positive set of bytes it accepts, so the dot marker matches
			// only where the class accepts a dot.
			const scan = scanGitClass(segment, i);
			if (scan === "abort") return NEVER;
			const negatedCls = scan.negated ? negatedByteSetClass(scan.set) : null;
			if (negatedCls !== null) {
				out += negatedCls;
			} else {
				// A negated class rebuilt as its positive set: under case
				// folding, keep a letter only when both its cases are accepted.
				if (scan.negated && matcherFoldsCase()) {
					for (const x of [...scan.set]) {
						const other = otherCase(x);
						if (other !== x && !scan.set.has(other)) scan.set.delete(x);
					}
				}
				const cls = byteSetClass(scan.set);
				out += scan.set.has(0x2e) ? `@(${cls}|${DOT_MARK})` : cls;
			}
			i = scan.end;
		} else {
			out += caseNeutral(c);
		}
	}
	return out;
}

/**
 * Rewrites a bracket class with escaped members (`[a\\-z]`) into a form
 * `matchesGlob` reads as intended: it treats a backslash as a path separator,
 * not an escape, so `\\-` would never match. The class is parsed into terms
 * (single characters, ranges, `[:name:]` classes) and rebuilt from the set
 * they accept, so moving a member can never change a range or negate the
 * class: the characters that are only literal in one position (`]`, `-`,
 * `!`, `^`) are cut out of every range and placed where they are literal
 * (`]` first, `!`/`^` after another member, `-` last). A non-negated class
 * whose only members are `!`/`^` becomes an alternation of literals. A
 * class without a backslash, or one escaping a backslash, is returned
 * unchanged.
 */
const POSIX_RANGES: Record<string, Array<[number, number]>> = {
	"[:alpha:]": [
		[0x41, 0x5a],
		[0x61, 0x7a],
	],
	"[:digit:]": [[0x30, 0x39]],
	"[:alnum:]": [
		[0x30, 0x39],
		[0x41, 0x5a],
		[0x61, 0x7a],
	],
	"[:upper:]": [[0x41, 0x5a]],
	"[:lower:]": [[0x61, 0x7a]],
	"[:xdigit:]": [
		[0x30, 0x39],
		[0x41, 0x46],
		[0x61, 0x66],
	],
	// git's `isspace`: tab, newline, carriage return and space only.
	"[:space:]": [
		[0x09, 0x0a],
		[0x0d, 0x0d],
		[0x20, 0x20],
	],
	"[:blank:]": [
		[0x09, 0x09],
		[0x20, 0x20],
	],
	"[:cntrl:]": [
		[0x00, 0x1f],
		[0x7f, 0x7f],
	],
	"[:punct:]": [
		[0x21, 0x2f],
		[0x3a, 0x40],
		[0x5b, 0x60],
		[0x7b, 0x7e],
	],
	"[:graph:]": [[0x21, 0x7e]],
	"[:print:]": [[0x20, 0x7e]],
};

// `/` is cut out too, without becoming a member: a class never matches a
// path separator, and a range written across it would split the pattern.
const SPECIAL_CODES = ["!", "-", "/", "\\", "]", "^"]
	.map((ch) => ch.codePointAt(0) ?? 0)
	.sort((a, b) => a - b);

/** Whether a bracket class names a `[:name:]` class git does not know. */
function hasUnknownPosixClass(cls: string): boolean {
	let k = cls[1] === "!" || cls[1] === "^" ? 2 : 1;
	// As in `classEnd`: a `-` after a single member makes a range whose end
	// (even a `[`) is never read as a `[:name:]` class.
	let member = false;
	if (cls[k] === "]") {
		k++;
		member = true;
	}
	for (; k < cls.length - 1; k++) {
		if (cls[k] === "\\") {
			k++;
			member = true;
			continue;
		}
		if (cls[k] === "-" && member && k + 1 < cls.length - 1) {
			k++;
			if (cls[k] === "\\") k++;
			member = false;
			continue;
		}
		const posix = posixClassAt(cls, k);
		if (posix === null) {
			member = true;
			continue;
		}
		if (!isKnownPosixClass(posix.name)) return true;
		k = posix.end;
		member = false;
	}
	return false;
}

/** Whether a plain bracket class (no escapes) holds a reversed range. */
function hasReversedRange(cls: string): boolean {
	let k = cls[1] === "!" || cls[1] === "^" ? 2 : 1;
	if (cls[k] === "]") k++;
	for (; k < cls.length - 1; k++) {
		if (cls[k + 1] === "-" && k + 2 < cls.length - 1) {
			if (cls[k] > cls[k + 2]) return true;
			k += 2;
		}
	}
	return false;
}

function unescapeClass(cls: string): string {
	// `matchesGlob` reads `[.x.]` and `[=x=]` as collating elements, git as
	// plain members, and `[:name:]` by its own definition: rebuild such a
	// class from git's members as well.
	// A reversed range (`[z-a]`) matches nothing natively, but git keeps its
	// first endpoint: rebuild those too.
	if (!cls.includes("\\") && !/\[[.=:]/.test(cls) && !hasReversedRange(cls))
		return cls;
	const neg = cls[1] === "!" || cls[1] === "^" ? cls[1] : "";
	const body = cls.slice(1 + neg.length, -1);
	const named: string[] = [];
	const ranges: Array<[number, number]> = [];
	const singles = new Set<string>();
	let k = 0;
	// Reads one character (escaped or not) at k; undefined for a trailing
	// backslash, which this rewrite cannot represent.
	const readChar = (): string | undefined => {
		if (body[k] === "\\") {
			const next = body[k + 1];
			k += 2;
			return next;
		}
		return body[k++];
	};
	while (k < body.length) {
		const posix = posixClassAt(body, k);
		if (posix !== null) {
			// Expanded to git's (ASCII) ranges: `matchesGlob` reads some
			// classes by Unicode category (`[:punct:]` misses `=`, `+`, ...).
			const rs = POSIX_RANGES[`[:${posix.name}:]`];
			if (rs === undefined) named.push(body.slice(k, posix.end + 1));
			else for (const [f, t] of rs) ranges.push([Math.max(f, 1), t]);
			k = posix.end + 1;
			continue;
		}
		const lo = readChar();
		if (lo === undefined) return cls;
		// An unescaped `-` with a character after it makes a range.
		if (body[k] === "-" && k + 1 < body.length) {
			k++;
			const hi = readChar();
			if (hi === undefined) return cls;
			const from = lo.codePointAt(0) ?? 0;
			const to = hi.codePointAt(0) ?? 0;
			// git matches the start as a member before reading the range,
			// so a reversed range (`z-a`) still accepts its first endpoint.
			if (from <= to) ranges.push([from, to]);
			else singles.add(lo);
			continue;
		}
		singles.add(lo);
	}
	// A backslash cannot be a member and `[-_` is the only range that can
	// carry it; a range spanning it without reaching from `[` to `_` needs
	// another form. A negated class is turned into its complement first.
	const gap = (rs: Array<[number, number]>): boolean =>
		rs.some(([f, t]) => f <= 0x5c && t >= 0x5c && !(f <= 0x5b && t >= 0x5f));
	// An escaped backslash member (`[\\\\a]`) is matched separately too.
	const hasBackslash = singles.delete("\\");
	if (hasBackslash && neg) {
		ranges.push([0x5c, 0x5c]);
	}
	if (gap(ranges) || hasBackslash) {
		if (neg) {
			// Complementing needs every member as a range: expand the POSIX
			// classes (all ASCII); an unknown one keeps the class as written.
			const points = [...ranges];
			for (const n of named) {
				const rs = POSIX_RANGES[n];
				if (rs === undefined) return cls;
				points.push(...rs);
			}
			for (const ch of singles) {
				const c = ch.codePointAt(0) ?? 0;
				points.push([c, c]);
			}
			// Under case folding the complement must not list the other case
			// of a rejected letter (`[!a\\\\]` would otherwise accept `A`).
			if (matcherFoldsCase()) points.push(...otherCaseRanges(points));
			points.sort((x, y) => x[0] - y[0]);
			const comp: Array<[number, number]> = [];
			let next = 1;
			for (const [f, t] of points) {
				if (f > next) comp.push([next, f - 1]);
				next = Math.max(next, t + 1);
			}
			if (next <= 0x10ffff) comp.push([next, 0x10ffff]);
			if (comp.length === 0) return cls;
			const hasBs = comp.some(([f, t]) => f <= 0x5c && t >= 0x5c);
			const rest = build("", comp, new Set(), []);
			return hasBs && gap(comp) ? `@(${rest}|${BACKSLASH_ONLY})` : rest;
		}
		if (ranges.length === 0 && singles.size === 0 && named.length === 0) {
			return BACKSLASH_ONLY;
		}
		return `@(${build("", ranges, singles, named)}|${BACKSLASH_ONLY})`;
	}
	return build(neg, ranges, singles, named);
}

function build(
	neg: string,
	ranges: Array<[number, number]>,
	singles: Set<string>,
	named: string[],
): string {
	const special = new Set(["]", "-", "!", "^", "\\"]);
	// Cut the position-sensitive characters out of every range.
	const safe: string[] = [];
	const emit = (from: number, to: number): void => {
		if (from > to) return;
		const a = String.fromCodePoint(from);
		safe.push(from === to ? a : `${a}-${String.fromCodePoint(to)}`);
	};
	for (const [from, to] of ranges) {
		let start = from;
		// Visit only the special characters inside the range, never every
		// code point: a wide range such as `一-龥` stays a constant-time cut.
		// A backslash cannot be written as a member, only spanned by a range.
		// When the range reaches from `[` to `_`, keep `[-_` whole (its `]`
		// and `^` are inner points, so literal) and cut only outside it.
		const bridge = from <= 0x5b && to >= 0x5f;
		for (const c of SPECIAL_CODES) {
			if (c < from || c > to) continue;
			if (bridge && c >= 0x5c && c <= 0x5e) {
				if (c === 0x5c) singles.add("]").add("^");
				continue;
			}
			const ch = String.fromCodePoint(c);
			emit(start, c - 1);
			if (ch !== "\\" && ch !== "/") singles.add(ch);
			start = c + 1;
		}
		emit(start, to);
	}
	for (const ch of singles) if (!special.has(ch)) safe.push(ch);
	const bracket = singles.has("]") ? "]" : "";
	const marks = `${singles.has("!") ? "!" : ""}${singles.has("^") ? "^" : ""}`;
	const hyphen = singles.has("-") ? "-" : "";
	const members = `${safe.join("")}${named.join("")}`;
	if (!neg && !bracket && members === "" && marks !== "") {
		// Nothing may lead the marks except a literal `-`; without one, list
		// the marks as literals so none of them negates the class.
		if (hyphen) return `[-${marks}]`;
		return `@(${[...marks].join("|")})`;
	}
	if (!neg && !bracket && members === "" && hyphen) return "[-]";
	return `[${neg}${bracket}${members}${marks}${hyphen}]`;
}

/**
 * Whether `matchesGlob` folds case on this host (Node.js matches globs
 * case-insensitively on Windows and macOS). Asked of the matcher itself.
 */
export function matcherFoldsCase(): boolean {
	// A pattern without magic is compared literally, without folding, so the
	// probe needs a wildcard (`matchesGlob("A", "a")` is false even where
	// `matchesGlob("A", "a*")` is true).
	return matchesGlob("A", "a*");
}

/** The other case of an ASCII letter code, or the code itself. */
function otherCase(x: number): number {
	if (x >= 0x41 && x <= 0x5a) return x + 0x20;
	if (x >= 0x61 && x <= 0x7a) return x - 0x20;
	return x;
}

/** The other-case counterparts of the ASCII letters in `ranges`. */
function otherCaseRanges(
	ranges: Array<[number, number]>,
): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	for (const [f, t] of ranges) {
		for (const [lo, hi, shift] of [
			[0x41, 0x5a, 0x20],
			[0x61, 0x7a, -0x20],
		]) {
			const a = Math.max(f, lo);
			const b = Math.min(t, hi);
			if (a <= b) out.push([a + shift, b + shift]);
		}
	}
	return out;
}

/**
 * A glob matching only the literal character `ch` (a gitignore `\\x`
 * escape outside a class), for `matchesGlob`, which has no escapes.
 */
function literalGlob(ch: string): string {
	// `$` stays itself: written as a class it would no longer mark a
	// following `{...}` as the literal `${...}` group, so brace expansion
	// would split it.
	if (/[A-Za-z0-9$]/.test(ch)) return ch;
	if (ch === "\\") return BACKSLASH_ONLY;
	const code = ch.codePointAt(0) ?? 0;
	// `matchesGlob` expands braces before it reads classes, so a `{` or `}`
	// written in a class could still pair up as a brace group: list every
	// other character instead, in a negated class. The dot marker is listed
	// as well, so the class rejects a leading dot like a literal would.
	if (ch === "{" || ch === "}") {
		return build(
			"!",
			[
				[1, code - 1],
				[code + 1, 0xffff],
			],
			new Set(),
			[],
		);
	}
	return build("", [[code, code]], new Set(), []);
}

/** A class matching only a backslash: everything else, negated. */
const BACKSLASH_ONLY = build(
	"!",
	[
		[1, 0x5b],
		// Capped at U+FFFF: `matchesGlob` reads a class by UTF-16 code unit,
		// so a range up to U+10FFFF would end at a surrogate and leave the
		// rest of the BMP (the dot marker included) matching.
		[0x5d, 0xffff],
	],
	new Set(),
	[],
);

/**
 * Index of the `]` closing the bracket expression that opens at `start`, or -1.
 * A `]` right after `[`, `[!` or `[^` is literal, a backslash escapes the next
 * character, and `[:name:]` (also `[.x.]`, `[=x=]`) is skipped as a whole.
 */
export function classEnd(segment: string, start: number): number {
	let j = start + 1;
	if (segment[j] === "!" || segment[j] === "^") j++;
	// Whether the previous term was a single member, which a `-` turns
	// into a range start; git then reads the next character (even a `[`)
	// as the range end, never as the start of a `[:name:]` class.
	let member = false;
	if (segment[j] === "]") {
		j++;
		member = true;
	}
	for (; j < segment.length; j++) {
		const c = segment[j];
		if (c === "\\") {
			j++;
			member = true;
		} else if (
			c === "-" &&
			member &&
			j + 1 < segment.length &&
			segment[j + 1] !== "]"
		) {
			j++;
			if (segment[j] === "\\") j++;
			member = false;
		} else if (c === "[") {
			const named = posixClassAt(segment, j);
			if (named !== null) {
				j = named.end;
				member = false;
			} else {
				member = true;
			}
		} else if (c === "]") {
			return j;
		} else {
			member = true;
		}
	}
	return -1;
}

/**
 * The `[:name:]` class opening at `i` of a bracket expression, read as git's
 * `wildmatch` does: from `[:` up to the first `]`, a class only when a `:`
 * stands right before that `]` (`[:alpha:]`). Otherwise (`[:alpha]`, `[:]`)
 * the `[` is an ordinary member, and null is returned. git has no collating
 * symbols or equivalence classes: `[.x.]` and `[=x=]` are plain members.
 * `name` is the class name, `end` the index of its closing `]`.
 */
function posixClassAt(
	p: string,
	i: number,
): { name: string; end: number } | null {
	if (p[i] !== "[" || p[i + 1] !== ":") return null;
	const close = p.indexOf("]", i + 2);
	if (close === -1 || close - (i + 2) < 1 || p[close - 1] !== ":") return null;
	return { name: p.slice(i + 2, close - 1), end: close };
}

/** Whether `[:name:]` is one of git's character classes. */
function isKnownPosixClass(name: string): boolean {
	return Object.hasOwn(POSIX_RANGES, `[:${name}:]`);
}

function markDotPatternSegments(pattern: string): string {
	return splitSegments(pattern).map(markDotPatternSegment).join("/");
}

/** A class no path can match: git never matches a pattern it cannot read. */
const NEVER = "[\uFFFF]";

/**
 * Reads the bracket class opening at `start` of a byte string (see
 * `toBytes`) the way git's `wildmatch` does, and returns the bytes it
 * accepts and the index of its closing `]`. Like git:
 * - `!` or `^` right after `[` negates the class; a `]` right after that is
 *   a member.
 * - A backslash escapes the next byte, which can also be a range endpoint.
 * - `a-b` is a range; the low end is a member even when the range is
 *   reversed. A `-` first, last, or right after a range or a `[:name:]`
 *   class is a member.
 * - `[:name:]` is one of git's ASCII classes; an unknown name, or a class
 *   without its closing `]`, makes the whole pattern match nothing.
 * - A class never matches `/`.
 */
function scanGitClass(
	p: string,
	start: number,
): { end: number; set: Set<number>; negated: boolean } | "abort" {
	let i = start + 1;
	const negated = p[i] === "!" || p[i] === "^";
	if (negated) i++;
	const set = new Set<number>();
	const addRange = (from: number, to: number): void => {
		for (let x = from; x <= to; x++) set.add(x);
	};
	let prev = 0;
	for (let first = true; ; first = false, i++) {
		if (i >= p.length) return "abort";
		let c = p.charCodeAt(i);
		if (c === 0x5d && !first) break;
		if (c === 0x5c) {
			if (++i >= p.length) return "abort";
			c = p.charCodeAt(i);
			set.add(c);
		} else if (
			c === 0x2d &&
			prev !== 0 &&
			i + 1 < p.length &&
			p[i + 1] !== "]"
		) {
			let hi = p.charCodeAt(++i);
			if (hi === 0x5c) {
				if (++i >= p.length) return "abort";
				hi = p.charCodeAt(i);
			}
			addRange(prev, hi);
			c = 0;
		} else if (c === 0x5b && p[i + 1] === ":") {
			const close = p.indexOf("]", i + 2);
			if (close === -1) return "abort";
			if (close - (i + 2) >= 1 && p[close - 1] === ":") {
				const ranges = POSIX_RANGES[`[:${p.slice(i + 2, close - 1)}:]`];
				if (ranges === undefined) return "abort";
				for (const [from, to] of ranges) addRange(from, to);
				i = close;
				c = 0;
			} else {
				set.add(c);
			}
		} else {
			set.add(c);
		}
		prev = c;
	}
	const accepted = new Set<number>();
	for (let x = 1; x <= 0xff; x++) {
		if (x !== 0x2f && set.has(x) !== negated) accepted.add(x);
	}
	return { end: i, set: accepted, negated };
}

/**
 * A negated glob class for a negated git class: `[!` + the bytes `set`
 * rejects + `]`. Rebuilding a negated class as its positive complement
 * would list letters the pattern never named (`[!a-z]` would hold `A-Z`),
 * and `matchesGlob` folds case on Windows and macOS, so `[A-Z]` would
 * then match `a` too. Kept negated, the class excludes exactly what was
 * written, under folding as well. The dot marker is rejected with the dot.
 * Returns null when the class rejects a backslash, which a glob class
 * cannot list; the caller then uses the positive set.
 */
function negatedByteSetClass(set: Set<number>): string | null {
	if (!set.has(0x5c)) return null;
	const ranges: Array<[number, number]> = [];
	for (let x = 1; x <= 0xff; x++) {
		if (x === 0x2f || set.has(x)) continue;
		const code = byteCode(x);
		const last = ranges.at(-1);
		if (last && last[1] === code - 1) last[1] = code;
		else ranges.push([code, code]);
	}
	if (!set.has(0x2e)) ranges.push([0xe000, 0xe000]);
	if (ranges.length === 0) return null;
	return build("!", ranges, new Set(), []);
}

/** A glob matching one byte (see `toBytes`) of `set`. */
function byteSetClass(set: Set<number>): string {
	const ranges: Array<[number, number]> = [];
	for (let x = 1; x <= 0xff; x++) {
		if (x === 0x5c || !set.has(x)) continue;
		const code = byteCode(x);
		const last = ranges.at(-1);
		if (last && last[1] === code - 1) last[1] = code;
		else ranges.push([code, code]);
	}
	const rest = ranges.length > 0 ? build("", ranges, new Set(), []) : null;
	if (!set.has(0x5c)) return rest ?? NEVER;
	return rest === null ? BACKSLASH_ONLY : `@(${rest}|${BACKSLASH_ONLY})`;
}

/**
 * Splits a pattern at each `/` outside a bracket class. git reads a class
 * that holds a `/` (`[*-/]`) as one class, which never matches the `/`
 * itself.
 */
function splitSegments(pattern: string): string[] {
	const segments: string[] = [];
	let start = 0;
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === "\\") {
			i++;
		} else if (c === "[") {
			const scan = scanGitClass(pattern, i);
			if (scan === "abort") return [NEVER];
			i = scan.end;
		} else if (c === "/") {
			segments.push(pattern.slice(start, i));
			start = i + 1;
		}
	}
	segments.push(pattern.slice(start));
	return segments;
}

/**
 * The UTF-8 bytes of `s`, one character (U+0000–U+00FF) per byte. git
 * matches patterns byte by byte: `?` and a class stand for one byte, so
 * `?x` does not match `éx` and `[é]` is a class of the two bytes of `é`.
 */
function toBytes(s: string): string {
	return Buffer.from(s, "utf8").toString("latin1");
}

/**
 * The character `matchesGlob` sees for byte `x`. Bytes from 0x80 are moved
 * to U+E080–U+E0FF (private use, which has no case): as Latin-1 letters,
 * case folding on Windows and macOS would turn the lead byte of `é` (0xC3)
 * into that of `あ` (0xE3), so `[é]??x` would match `あx`.
 */
function byteCode(x: number): number {
	return x >= 0x80 ? 0xe000 + x : x;
}

function caseNeutral(s: string): string {
	let out = "";
	for (const ch of s) out += String.fromCharCode(byteCode(ch.charCodeAt(0)));
	return out;
}

const dotPatternCache = new Map<string, string>();

/**
 * `matchesGlob` with gitignore's dot rule: wildcards also match names that
 * start with a dot. Used for `.c8ignore` only; `deployResources` keeps the
 * documented rule that wildcards skip dot names.
 */
export function matchesGlobDot(path: string, pattern: string): boolean {
	let glob = dotPatternCache.get(pattern);
	if (glob === undefined) {
		glob = markDotPatternSegments(toBytes(pattern));
		dotPatternCache.set(pattern, glob);
	}
	return matchesGlob(markDotSegments(caseNeutral(toBytes(path))), glob);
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
		// Parse the raw line: `parsePattern` trims unescaped trailing
		// whitespace itself and keeps an escaped trailing space. Parse the full line so `parsePattern` handles comment detection,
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
