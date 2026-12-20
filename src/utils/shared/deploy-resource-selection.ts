/**
 * `deployResources` — descriptor-based selection of a project's resources.
 *
 * The optional top-level `deployResources` array in `camunda.json` selects
 * which project files are deployed (and watched with `watch --project`).
 *
 * Patterns use the same engine and syntax as `.c8ignore` (`parsePattern`
 * from `ignore.ts`, evaluated with `node:path#matchesGlob` relative to the
 * project root with `/` separators), with two deliberate differences:
 *
 * - **Inverted polarity.** Selection starts empty; a positive pattern
 *   selects, a `!` pattern deselects, and the last matching pattern wins
 *   per file.
 * - **Direct descendant selection.** There is no gitignore "excluded
 *   parent" rule: a later positive pattern restores a file below an
 *   earlier excluded directory. The directory walk therefore never prunes
 *   a directory because a negative pattern matched it — it only skips a
 *   directory when no positive pattern can match anything below it.
 *
 * Defaults: `node_modules/`, `target/`, `.git/` and the project-root
 * `camunda.json` are evaluated as implicit leading `!` patterns, so any
 * later positive pattern that matches a file inside them overrides them.
 *
 * Hidden files: the engine's wildcards (`*`, `?`, `**`, `[...]`) never
 * match a path segment that starts with `.`. A pattern selects a
 * dot-prefixed file — or anything inside a dot-prefixed directory — only
 * when it names that segment explicitly (e.g. `resources/.prompt.md`,
 * `.config/**`). The walker still descends into hidden directories so
 * such explicit patterns can reach them.
 */

import type { Dirent } from "node:fs";
import { lstatSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	isRecord,
	normalizeToError,
	throwIfCancelled,
} from "../../core/index.ts";
import {
	CAMUNDA_PROJECT_FILE,
	type CamundaProject,
	DeployResourcesError,
	decodeCamundaJson,
	parseCamundaJson,
} from "./camunda-json.ts";
import {
	classEnd,
	expandBraces,
	matchesGlob,
	matchesParsedPattern,
	matchesUnescaped,
	type ParsedPattern,
	parsePattern,
	unescapePatternClasses,
} from "./ignore.ts";
import { nativeBraceExpand } from "./native-brace-expansion.ts";

/** Name of the descriptor field. */
export const DEPLOY_RESOURCES_FIELD = "deployResources";

/**
 * Default exclusions, applied as implicit leading negations before the
 * user's patterns. The root descriptor is anchored; the directories match
 * at any depth (same as the `.c8ignore` defaults).
 */
export const DEPLOY_RESOURCES_DEFAULT_EXCLUSIONS: readonly string[] = [
	"node_modules/",
	"target/",
	".git/",
	"/camunda.json",
];

/**
 * Whether a leading backslash is a gitignore escape of a glob or
 * pattern-syntax character (`\*.bpmn`, `\!x`, `\[a]`, `\#x`, `\ x`)
 * rather than a backslash-rooted path. `\\` (UNC) and `\name` stay
 * rejected.
 */
function isLeadingEscape(body: string): boolean {
	return /^\\[*?[\]!#{} ]/.test(body);
}

/** Describe why a single pattern is invalid, or `null` when it is valid. */
function patternProblem(pattern: string): string | null {
	// Validate what the matcher sees: `parsePattern` trims trailing
	// whitespace, so `resources/.. ` must be checked as `resources/..`.
	const trimmed = pattern.trimEnd();
	const body = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
	if (body.trim() === "") {
		return "patterns must not be empty";
	}
	if (trimmed.startsWith("#")) {
		return "comments are not supported in deployResources";
	}
	// A single leading `/` is the gitignore root anchor (same as .c8ignore),
	// not an absolute path. Absolute paths that cannot be anchors are
	// invalid: a Windows drive letter, a UNC root (`//server`, `\\server`)
	// or any leading backslash.
	if (
		/^[A-Za-z]:/.test(body) ||
		body.startsWith("//") ||
		(body.startsWith("\\") && !isLeadingEscape(body))
	) {
		return "patterns are relative to the project root; drive-letter, UNC and backslash-rooted paths are not allowed (a leading / anchors the pattern to the project root)";
	}
	if (body.split(/[/\\]/).includes("..")) {
		return "patterns must stay inside the project; '..' is not allowed";
	}
	if (parsePattern(pattern) === null) {
		return "pattern does not select anything";
	}
	return null;
}

/**
 * Validate the raw `deployResources` value read from `camunda.json`.
 *
 * @param value - The raw field value (`CamundaProject.deployResources`).
 * @param source - Descriptor path used in error messages.
 * @returns The validated pattern list (possibly empty).
 * @throws {DeployResourcesError} `invalid-config` when the value is not an
 *   array of valid pattern strings.
 */
export function parseDeployResources(
	value: unknown,
	source = "camunda.json",
): string[] {
	if (!Array.isArray(value)) {
		throw new DeployResourcesError(
			"invalid-config",
			`Invalid "${DEPLOY_RESOURCES_FIELD}" in ${source}: expected an array of glob strings, ` +
				`got ${value === null ? "null" : typeof value}. ` +
				`Example: "${DEPLOY_RESOURCES_FIELD}": ["resources/**"]`,
		);
	}
	return value.map((entry, index) => {
		if (typeof entry !== "string") {
			throw new DeployResourcesError(
				"invalid-config",
				`Invalid "${DEPLOY_RESOURCES_FIELD}" in ${source}: entry ${index} must be a string, ` +
					`got ${entry === null ? "null" : typeof entry}`,
			);
		}
		const problem = patternProblem(entry);
		if (problem) {
			throw new DeployResourcesError(
				"invalid-config",
				`Invalid "${DEPLOY_RESOURCES_FIELD}" pattern ${JSON.stringify(entry)} in ${source}: ${problem}`,
			);
		}
		return entry;
	});
}

/**
 * Strictly read the `camunda.json` descriptor of a directory that is being
 * resolved for deployment or watching.
 *
 * Unlike `readCamundaProject` (lenient marker detection), a descriptor
 * that exists but cannot be read — a directory named `camunda.json`, no
 * permission, an I/O error — is an `invalid-config` error. Degrading to
 * "no descriptor" would silently fall back to the default scan and
 * bypass a `deployResources` allowlist.
 *
 * @returns The parsed descriptor, or `null` only when no `camunda.json`
 *   exists.
 * @throws {DeployResourcesError} `invalid-config` when the file exists but
 *   cannot be read.
 * @throws {DeployResourcesError} `invalid-config` when `camunda.json` is
 *   not valid JSON or not a JSON object.
 */
export function readProjectDescriptor(dirPath: string): CamundaProject | null {
	const file = join(dirPath, CAMUNDA_PROJECT_FILE);
	let buffer: Buffer;
	try {
		buffer = readFileSync(file);
	} catch (error) {
		const code = isRecord(error) ? error.code : undefined;
		if (code === "ENOENT" || code === "ENOTDIR") {
			// No entry at all: not a project. An entry that exists but can't
			// be followed (a dangling symlink) is a broken descriptor.
			let dangling = false;
			try {
				dangling = lstatSync(file).isSymbolicLink();
			} catch {
				// Genuinely absent.
			}
			if (!dangling) return null;
			throw new DeployResourcesError(
				"invalid-config",
				`Failed to read ${file}: it is a dangling symlink (its target does not exist)`,
			);
		}
		throw new DeployResourcesError(
			"invalid-config",
			`Failed to read ${file}: ${normalizeToError(error).message}`,
		);
	}
	return parseCamundaJson(decodeCamundaJson(buffer), file);
}

/** Outcome of reading a project's `deployResources` configuration. */
export type DeployResourcesState =
	| { kind: "no-descriptor" }
	| { kind: "no-field" }
	| { kind: "patterns"; patterns: string[] };

/**
 * Read a project's `deployResources` state, distinguishing a missing
 * descriptor from a descriptor without the field.
 *
 * @throws {DeployResourcesError} `invalid-config` when the descriptor
 *   cannot be read or the field is invalid.
 * @throws {DeployResourcesError} `invalid-config` when `camunda.json` is
 *   not valid JSON or not a JSON object.
 */
export function readDeployResourcesState(
	projectRoot: string,
): DeployResourcesState {
	return deployResourcesStateOf(
		readProjectDescriptor(projectRoot),
		projectRoot,
	);
}

/**
 * The `deployResources` state of an already-read descriptor (`null` when
 * there is none), so a caller can decide from a single read.
 *
 * @throws {DeployResourcesError} `invalid-config` when the field is invalid.
 */
export function deployResourcesStateOf(
	project: CamundaProject | null,
	projectRoot: string,
): DeployResourcesState {
	if (!project) return { kind: "no-descriptor" };
	if (!Object.hasOwn(project, DEPLOY_RESOURCES_FIELD)) {
		return { kind: "no-field" };
	}
	return {
		kind: "patterns",
		patterns: parseDeployResources(
			project.deployResources,
			join(projectRoot, CAMUNDA_PROJECT_FILE),
		),
	};
}

/**
 * Read the validated `deployResources` patterns of the project rooted at
 * `projectRoot`.
 *
 * @returns The patterns, or `null` when there is no descriptor or the
 *   descriptor has no `deployResources` key (default scan applies).
 * @throws {DeployResourcesError} `invalid-config` when `camunda.json` is
 *   not valid JSON or not a JSON object.
 * @throws {DeployResourcesError} `invalid-config` when the descriptor
 *   cannot be read or the field is invalid.
 */
export function readDeployResources(projectRoot: string): string[] | null {
	const state = readDeployResourcesState(projectRoot);
	return state.kind === "patterns" ? state.patterns : null;
}

/** A compiled `deployResources` pattern list. */
export interface ResourceSelector {
	/** The user's patterns, in order. */
	readonly patterns: readonly string[];
	/** Whether the project-relative file path is selected. */
	selects(relPath: string): boolean;
	/**
	 * Whether any file below the project-relative directory could be
	 * selected. Conservative: `true` whenever a positive pattern might
	 * match below `relDir`. Used only to skip walking directories that can
	 * never contribute (e.g. `.git/` under `["**\/*"]`).
	 */
	couldSelectUnder(relDir: string): boolean;
	/**
	 * Whether the folder is excluded: a `!` pattern matches it (e.g.
	 * `!vendor/`, or a default exclusion) and no later positive pattern
	 * matches it or can reach below it. Used to skip a folder that can't be
	 * read only when nothing inside it can be selected.
	 */
	excludesFolder(relDir: string): boolean;
	/**
	 * Whether a positive pattern provably could select a file below the
	 * folder. Unlike {@link couldSelectUnder}, a pattern whose reach can't
	 * be checked segment by segment (a group spanning a `/`, such as
	 * `@(a/b|c)`), an ambiguous brace group widened to any folders
	 * (`{x,[a,b\\-]}`) or the widening for a brace inside a class
	 * (`[{]x`) does not count: pruning only assumed it could reach.
	 * Used to skip, with a warning, a folder that can't be read when
	 * pruning could not rule it out but no pattern provably reaches it.
	 */
	provablySelectsUnder(relDir: string): boolean;
}

/**
 * Whether glob `segments` could match some path strictly below the
 * directory `dirSegments`. Mirrors the engine's segment semantics: `**`
 * spans zero or more segments but never a dot-prefixed one.
 */
function globCouldMatchBelow(
	dirSegments: readonly string[],
	globSegments: readonly string[],
	matchSegment: (name: string, seg: string) => boolean = globSegmentMatches,
	dotDescendants = false,
): boolean {
	const step = (d: number, g: number): boolean => {
		if (d === dirSegments.length) return g < globSegments.length;
		if (g === globSegments.length) return false;
		const seg = globSegments[g];
		if (seg === "**") {
			return (
				step(d, g + 1) ||
				((dotDescendants || !dirSegments[d].startsWith(".")) && step(d + 1, g))
			);
		}
		return matchSegment(dirSegments[d], seg) && step(d + 1, g + 1);
	};
	return step(0, 0);
}

/**
 * Whether a folder name matches one glob segment: as a glob, or literally
 * once escapes are removed. Split out of its pattern, an escaped segment
 * (`\@(a` from `\@(a/b)`) no longer matches the name the whole pattern
 * selects, so the literal reading keeps reachability as wide as the
 * native matcher.
 */
function segmentMatches(name: string, seg: string): boolean {
	if (globSegmentMatches(name, seg)) return true;
	// Only a segment cut out of a split group (an escape or an unbalanced
	// group) is read literally: an intact class (`[a]`) or extglob keeps its
	// native meaning, so `[a]` never reaches a folder named `[a]`.
	if (!isPartialSegment(seg)) return false;
	return matchesUnescaped(name, literalGroupGlob(seg));
}

/**
 * Whether a segment has an escape or an unbalanced `(`/`{` group, counted
 * outside `[...]` classes and escapes (`@(a|b)[(]` is balanced).
 */
function isPartialSegment(seg: string): boolean {
	let parens = 0;
	let braces = 0;
	for (let i = 0; i < seg.length; i++) {
		const ch = seg[i];
		if (ch === "\\") return true;
		if (ch === "[") {
			const end = classEnd(seg, i);
			if (end !== -1) i = end;
			continue;
		}
		if (ch === "(") parens++;
		else if (ch === ")") parens--;
		else if (ch === "{") braces++;
		else if (ch === "}") braces--;
	}
	return parens !== 0 || braces !== 0;
}

/**
 * Whether a folder name matches one glob segment as the native matcher
 * reads it within its pattern. A segment with an escape or an unbalanced
 * group (`\@(a*`, cut from a group that spans a `/`) is also read with its group
 * characters literal, since the whole pattern matches them literally.
 */
function globSegmentMatches(name: string, seg: string): boolean {
	if (matchesUnescaped(name, seg)) return true;
	return isPartialSegment(seg) && matchesUnescaped(name, literalGroupGlob(seg));
}

/**
 * Rewrite a segment cut out of a split group so its escaped characters and
 * group delimiters are literal while its wildcards and classes stay glob
 * syntax: `\@(a*` becomes `[@][(]a*`, which matches `@(ax`. A character
 * that can't sit alone in a class (`]`, `!`, `^`, `\`) is left escaped.
 */
function literalGroupGlob(seg: string): string {
	const single = (ch: string) => (/[\]\\!^]/.test(ch) ? `\\${ch}` : `[${ch}]`);
	// Pair the group delimiters outside escapes and classes: a balanced
	// group (`@(a|b)`) keeps its glob meaning, only unmatched delimiters
	// and the `|` outside any balanced group become literal.
	const keep = new Set<number>();
	const stack: { ch: string; i: number }[] = [];
	for (let i = 0; i < seg.length; i++) {
		const ch = seg[i];
		if (ch === "\\") i++;
		else if (ch === "[") {
			const end = classEnd(seg, i);
			if (end !== -1) i = end;
		} else if (ch === "(" || ch === "{") stack.push({ ch, i });
		else if (ch === ")" || ch === "}") {
			const open = ch === ")" ? "(" : "{";
			const at = stack.findLastIndex((o) => o.ch === open);
			if (at !== -1) {
				const start = stack[at].i;
				stack.length = at;
				for (let k = start; k <= i; k++) keep.add(k);
			}
		}
	}
	let out = "";
	for (let i = 0; i < seg.length; i++) {
		const ch = seg[i];
		if (ch === "\\" && i + 1 < seg.length) out += single(seg[++i]);
		else if ("(){}|".includes(ch) && !keep.has(i)) out += single(ch);
		else if (ch === "[") {
			const end = classEnd(seg, i);
			if (end === -1) out += "[[]";
			else {
				out += seg.slice(i, end + 1);
				i = end;
			}
		} else out += ch;
	}
	return out;
}

/**
 * Rewrite a glob as the native matcher reads its separators: an escaped
 * `/` (`a\/b`) is a separator, so reachability splits there too.
 */
function normalizeSeparators(glob: string): string {
	return glob.replace(/\\(.)/gs, (escaped, ch: string) =>
		ch === "/" ? "/" : escaped,
	);
}

/**
 * A brace alternative checked for reachability, and how its segments
 * match folder names: `native` alternatives come from
 * {@link nativeBraceExpand} and are matched by the native matcher as is.
 */
interface ReachGlob {
	glob: string;
	native: boolean;
}

/**
 * Brace-expand a glob for reachability checks: the same alternatives
 * selection matches (see `matchesParsedPattern`). One git never matches
 * (an unknown `[:name:]` class) reaches nothing.
 *
 * Selection hands each alternative, classes rewritten, to the native
 * matcher, which expands brace groups again without regard to classes: a
 * class holding a `,`, `{` or `}` splits or closes a group
 * (`{x,[a,b]}` selects `[a` and `b]`, `[{a,b}-~]` reads as `[a-~]` and
 * `[b-~]`). Such an alternative is expanded exactly as the matcher does,
 * so pruning stays precise: `resources/{x,[a,b]}/main.bpmn`
 * reaches `resources/x`, `resources/[a` and `resources/b]` only. Other
 * alternatives keep their escapes, so a split group can be read
 * literally (see {@link provablyReachesBelow}).
 */
function expandForReach(glob: string): ReachGlob[] {
	return expandBraces(glob).flatMap((alt): ReachGlob[] => {
		const rewritten = unescapePatternClasses(alt);
		if (rewritten === null) return [];
		if (!hasBraceSyntaxInClass(rewritten)) {
			return [{ glob: normalizeSeparators(alt), native: false }];
		}
		return nativeBraceExpand(rewritten).map((g) => ({ glob: g, native: true }));
	});
}

/**
 * Whether some bracket class in the glob holds a `,`, `{` or `}`, which
 * the native brace expansion reads as group syntax.
 */
function hasBraceSyntaxInClass(glob: string): boolean {
	for (const segment of glob.split("/")) {
		for (let i = 0; i < segment.length; i++) {
			if (segment[i] === "\\") {
				i++;
			} else if (segment[i] === "[") {
				const close = classEnd(segment, i);
				if (close === -1) continue;
				if (/[,{}]/.test(segment.slice(i + 1, close))) return true;
				i = close;
			}
		}
	}
	return false;
}

/**
 * How the native matcher matches one segment of a native alternative.
 * The matcher expands braces once, but `matchesGlob` on the segment would
 * expand them again: that is the same only when the segment expands to
 * itself. A segment that would expand further (`-{}a,b}`, left over from
 * an unbalanced group) is assumed to match, so pruning never skips a
 * folder selection could use.
 */
function nativeSegmentMatches(name: string, seg: string): boolean {
	const again = nativeBraceExpand(seg);
	if (again.length !== 1 || again[0] !== seg) return true;
	return matchesGlob(name, seg);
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
		if (ch === "{") depth++;
		if (ch === "}" && depth > 0) depth--;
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

/** Whether some `/`-separated segment has an unbalanced group. */
function hasSplitGroup(glob: string): boolean {
	return splitGroupStart(glob) !== -1;
}

/**
 * Index where the first group spanning a `/` opens (its outermost
 * enclosing group, which spans that `/` too), or -1 when there is none.
 */
function splitGroupStart(glob: string): number {
	// Only a real group can span a `/`: an extglob `@(`/`!(`/`?(`/`*(`/`+(`,
	// or a brace that still expands (a comma list or a `..` range), outside
	// a `[...]` class and not escaped, that has a matching closer. A lone or
	// literal `(` or `{x}` is an ordinary character. An escaped extglob
	// operator (`\\@(`) is literal too. A brace range (`{1..3}`) can't
	// contain `/`, so only a comma list can span one.
	const stack: { close: string; start: number; spansSlash: boolean }[] = [];
	// Index of the last unescaped character, so `\\@(` isn't an extglob.
	let lastOperator = -1;
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		const operatorBefore = lastOperator === i - 1;
		lastOperator = i;
		if (ch === "[") {
			const end = classEnd(glob, i);
			if (end !== -1) i = end;
			continue;
		}
		if (
			ch === "{" ||
			(ch === "(" && i > 0 && operatorBefore && "@!?*+".includes(glob[i - 1]))
		) {
			stack.push({
				close: ch === "{" ? "}" : ")",
				start: i,
				spansSlash: false,
			});
		} else if (stack.length > 0 && ch === stack[stack.length - 1].close) {
			const group = stack.pop();
			if (!group?.spansSlash) continue;
			const start = stack.length > 0 ? stack[0].start : group.start;
			if (ch === ")") return start;
			const body = glob.slice(group.start + 1, i);
			if (splitTopLevel(body).length > 1) return start;
		} else if (ch === "/") {
			for (const group of stack) group.spansSlash = true;
		}
	}
	return -1;
}

const RANGE_GROUP =
	/\{(?:-?\d+\.\.-?\d+(?:\.\.-?\d+)?|[^{}]\.\.[^{}](?:\.\.-?\d+)?)\}/;

/** Whether a glob still holds a numeric or alphabetic range group. */
function hasRangeGroup(glob: string): boolean {
	return RANGE_GROUP.test(glob);
}

/**
 * The fixed leading segments of a native alternative holding a range
 * group, which every path it selects must still start with: the segments
 * before the one the first range opens in. Null when that can't be
 * guaranteed: a range that can yield `.`, `/` or `,` (a character range
 * spanning them), or a `..` anywhere (literal, or spelled by a group),
 * either of which could climb out of the prefix.
 */
function rangeFixedPrefix(glob: string): string[] | null {
	const ranges = glob.match(new RegExp(RANGE_GROUP.source, "g")) ?? [];
	for (const range of ranges) {
		const chars = /^\{([^{}])\.\.([^{}])(?:\.\.-?\d+)?\}$/.exec(range);
		if (!chars) continue;
		if (/^-?\d$/.test(chars[1]) && /^-?\d$/.test(chars[2])) continue;
		const lo = Math.min(chars[1].charCodeAt(0), chars[2].charCodeAt(0));
		const hi = Math.max(chars[1].charCodeAt(0), chars[2].charCodeAt(0));
		if (lo <= 47 && hi >= 44) return null;
	}
	const stripped = glob.replace(new RegExp(RANGE_GROUP.source, "g"), "0");
	if (stripped.includes("..")) return null;
	const first = glob.search(RANGE_GROUP);
	const prefix = glob.slice(0, Math.max(0, glob.lastIndexOf("/", first)));
	if (/[{}()]/.test(prefix)) return null;
	return prefix.split("/").filter((seg) => seg !== "" && seg !== ".");
}

/**
 * The segments of a reach glob as the native matcher walks them: empty
 * (`a//b`) and `.` (`a/./b`) segments are dropped and a `..` segment
 * removes the one before it, as the matcher collapses them (a brace
 * alternative can spell `..`: `{.,}.` yields `..`). Returns null when a
 * `..` can't be collapsed exactly (first, or after `**` or another `..`),
 * so callers fall back to their conservative answer.
 */
function reachSegments(glob: string): string[] | null {
	const out: string[] = [];
	for (const seg of glob.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			const prev = out[out.length - 1];
			if (prev === undefined || prev === "**") return null;
			out.pop();
			continue;
		}
		out.push(seg);
	}
	return out;
}

/**
 * How the native matcher matches one segment of a native alternative,
 * counting only certain matches: a segment that would expand further
 * matches nothing, so it never proves a folder holds a selected file.
 */
function nativeSegmentProvablyMatches(name: string, seg: string): boolean {
	const again = nativeBraceExpand(seg);
	if (again.length !== 1 || again[0] !== seg) return false;
	return matchesGlob(name, seg);
}

/**
 * Whether a brace-expanded glob could match a path strictly below the
 * folder `dirSegments`. With `proof` (for {@link provablyReachesBelow}),
 * a segment the matcher would expand again proves nothing, and a split
 * group or an uncollapsible `..` answers false instead of true.
 */
function globReachesBelow(
	dirSegments: readonly string[],
	{ glob, native }: ReachGlob,
	proof = false,
): boolean {
	// A group that still spans a `/` (an extglob such as `@(a/b|c)`)
	// can't be checked segment by segment: assume it can reach.
	if (hasSplitGroup(glob)) return !proof;
	// A native alternative keeps range groups (`{1..3}`) as written;
	// the matcher expands them over the whole pattern, where a range
	// can yield an empty or separator alternative and a literal range
	// text can select a folder. Segment checks can't follow that, so
	// assume it can reach (fail open toward traversal, never prune). A
	// range may select the folder, so it counts as proof too: an unreadable
	// folder selection may use fails rather than being skipped.
	if (native && hasRangeGroup(glob)) {
		const prefix = rangeFixedPrefix(glob);
		if (prefix === null) return true;
		const match = proof ? nativeSegmentProvablyMatches : nativeSegmentMatches;
		// The trailing `**` stands for whatever the range's segments hold,
		// which may name a dot-prefixed folder explicitly (`{1..3}/.hidden`),
		// so it spans hidden folders too.
		return globCouldMatchBelow(dirSegments, [...prefix, "**"], match, true);
	}
	const segments = reachSegments(glob);
	if (segments === null) return !proof;
	const match = native
		? proof
			? nativeSegmentProvablyMatches
			: nativeSegmentMatches
		: globSegmentMatches;
	return globCouldMatchBelow(dirSegments, segments, match);
}

/**
 * Like {@link globReachesBelow}, but a glob with a group spanning a `/`
 * counts only for folders its segments before that group reach: for
 * `locked/@(a/b)/x.bpmn`, `locked` is reached (the group may be a literal
 * path), while `locked/other` is only possibly reached.
 */
function provablyReachesBelow(
	dirSegments: readonly string[],
	reach: ReachGlob,
): boolean {
	const { glob } = reach;
	const start = splitGroupStart(glob);
	if (start === -1) return globReachesBelow(dirSegments, reach, true);
	// The native matcher also takes a group it can't parse (a literal or
	// unclosed brace, `@(a` split by a `/`) as literal text, so a folder
	// whose names spell the glob's segments literally is reached too:
	// `{locked/@(a/b)}/x.bpmn` reaches `{locked`, `locked/@(a/b)/x.bpmn`
	// reaches `locked/@(a`.
	if (literallyReachesBelow(dirSegments, glob)) return true;
	// The segments before the one the group opens in, found by the same
	// escape- and class-aware scan, so a `(` or `{` in a class (`[l(]`) or
	// a literal one (`?(l)` without a `/`) doesn't end the prefix early.
	const prefix = glob
		.slice(0, Math.max(0, glob.lastIndexOf("/", start)))
		.split("/")
		.filter((seg) => seg !== "" && seg !== ".");
	// The empty sentinel segment stands for the group: it matches no name,
	// so only folders within the prefix count as reached.
	return globCouldMatchBelow(dirSegments, [...prefix, ""]);
}

/**
 * Whether `dirSegments` reach below the leading `/`-separated segments of
 * `glob` taken one by one, as the matcher reads a group it splits: each
 * segment matches a name it spells literally (escapes removed) or matches
 * as a glob (`l*`, `@(a*`), and `**` spans folders.
 */
function literallyReachesBelow(
	dirSegments: readonly string[],
	glob: string,
): boolean {
	const segments = glob.split("/").filter((seg) => seg !== "" && seg !== ".");
	return globCouldMatchBelow(dirSegments, segments, segmentMatches);
}

/**
 * Compile validated `deployResources` patterns into a selector.
 * Call {@link parseDeployResources} first to validate raw input.
 */
export function compileDeployResources(
	patterns: readonly string[],
): ResourceSelector {
	const defaults = DEPLOY_RESOURCES_DEFAULT_EXCLUSIONS.map((p) =>
		parsePattern(`!${p}`),
	).filter((p): p is ParsedPattern => p !== null);
	const user = patterns
		.map(parsePattern)
		.filter((p): p is ParsedPattern => p !== null);
	const ordered = [...defaults, ...user];
	// Brace groups are expanded so reachability is checked per alternative.
	const positiveAlternatives = user
		.filter((p) => !p.negate)
		.flatMap((p) => p.globs)
		.flatMap(expandForReach);

	return {
		patterns: [...patterns],
		excludesFolder: (relDir) => {
			// In pattern order: a `!` pattern matching the folder excludes it;
			// a later positive pattern that matches the folder or can reach
			// below it cancels that, since it may select files inside.
			const dirSegments = relDir.split("/").filter(Boolean);
			return ordered.reduce<boolean>((excluded, p) => {
				if (p.negate) {
					return matchesParsedPattern(`${relDir}/`, p) ? true : excluded;
				}
				const reaches =
					matchesParsedPattern(`${relDir}/`, p) ||
					p.globs
						.flatMap(expandForReach)
						.some((reach) => globReachesBelow(dirSegments, reach));
				return reaches ? false : excluded;
			}, false);
		},
		selects: (relPath) =>
			ordered.reduce<boolean>(
				(selected, p) =>
					matchesParsedPattern(relPath, p) ? !p.negate : selected,
				false,
			),
		provablySelectsUnder: (relDir) => {
			const dirSegments = relDir.split("/").filter(Boolean);
			return positiveAlternatives.some((glob) =>
				provablyReachesBelow(dirSegments, glob),
			);
		},
		couldSelectUnder: (relDir) => {
			const dirSegments = relDir.split("/").filter(Boolean);
			return positiveAlternatives.some((glob) =>
				globReachesBelow(dirSegments, glob),
			);
		},
	};
}

/**
 * Walk `projectRoot` and return the project-relative (`/`-separated)
 * paths of every file the selector selects, sorted.
 *
 * - Symlinks are skipped, files and folders alike: a walk takes only what
 *   is in the project. A symlink can point outside the project, e.g. to a
 *   private file, and a cloned repository decides where it points.
 * - Hidden files and directories are not skipped by the walker — the
 *   pattern engine decides (see module docs).
 * - Nested `camunda.json` folders are ordinary folders here: nested
 *   projects are unsupported and are not excluded from the selection.
 * - Reads the file system asynchronously; `signal` cancels the walk
 *   between directories (`cancelled`).
 */
export async function selectProjectFiles(
	projectRoot: string,
	selector: ResourceSelector,
	{
		signal,
		onWarning,
	}: { signal?: AbortSignal; onWarning?: (message: string) => void } = {},
): Promise<string[]> {
	const selected: string[] = [];

	const visit = async (dirAbs: string, relDir: string): Promise<void> => {
		throwIfCancelled({ signal });
		let entries: Dirent[];
		try {
			entries = await readdir(dirAbs, { withFileTypes: true });
		} catch (error) {
			// A folder the user excluded explicitly (`!folder/`) is skipped
			// even if a broad pattern could reach into it.
			if (relDir !== "" && selector.excludesFolder(relDir)) return;
			// Pruning walked in only because a pattern's reach couldn't be
			// checked precisely; no pattern provably selects anything here,
			// so skip the folder rather than fail the whole selection.
			if (relDir !== "" && !selector.provablySelectsUnder(relDir)) {
				onWarning?.(
					`Skipping ${dirAbs}: it cannot be read (${normalizeToError(error).message}), ` +
						`and no "${DEPLOY_RESOURCES_FIELD}" pattern is known to select a file inside it.`,
				);
				return;
			}
			throw unreadablePath(dirAbs, error, relDir);
		}

		for (const dirent of entries) {
			// Symlinks are skipped: a walk takes only what is in the project.
			if (dirent.isSymbolicLink()) continue;
			const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
			if (dirent.isDirectory()) {
				if (selector.couldSelectUnder(rel)) {
					await visit(join(dirAbs, dirent.name), rel);
				}
			} else if (dirent.isFile() && selector.selects(rel)) {
				selected.push(rel);
			}
		}
	};
	await visit(projectRoot, "");

	return selected.sort();
}

/**
 * The `read-error` raised when a path a `deployResources` pattern can
 * select cannot be read. Names the path and, for a dangling symlink,
 * says so.
 */
export function unreadablePath(
	path: string,
	error: unknown,
	/** Project-relative path, used to suggest an exclusion pattern. */
	rel?: string,
): DeployResourcesError {
	const code = isRecord(error) ? error.code : undefined;
	let reason = normalizeToError(error).message;
	if (code === "ENOENT") {
		let dangling = false;
		try {
			dangling = lstatSync(path).isSymbolicLink();
		} catch {
			// The path itself is gone (removed while deploying).
		}
		reason = dangling
			? "it is a dangling symlink (its target does not exist)"
			: "it was removed while the selection was being read";
	}
	return new DeployResourcesError(
		"read-error",
		`Cannot read ${path}, which a "${DEPLOY_RESOURCES_FIELD}" pattern can select: ${reason}. ` +
			"Nothing was deployed. Fix the file permissions or the path, or exclude it " +
			(rel
				? `with a ! pattern placed after the patterns that reach it, such as "!${rel}/" for a folder or "!${rel}" for a file.`
				: "with a ! pattern."),
	);
}

/**
 * Resolve the deployed resource set of a project from its validated
 * `deployResources` patterns.
 *
 * @throws {DeployResourcesError} `empty-selection` when nothing is
 *   selected (an unmatched pattern alone is silently ignored).
 */
export async function resolveDeployResources(
	projectRoot: string,
	patterns: readonly string[],
	options: {
		signal?: AbortSignal;
		/** Told about unreadable folders skipped during the walk. */
		onWarning?: (message: string) => void;
	} = {},
): Promise<string[]> {
	const files = await selectProjectFiles(
		projectRoot,
		compileDeployResources(patterns),
		options,
	);
	if (files.length === 0) {
		throw new DeployResourcesError(
			"empty-selection",
			`No deployable files found: "${DEPLOY_RESOURCES_FIELD}" in ${join(projectRoot, CAMUNDA_PROJECT_FILE)} ` +
				"selects no files. Adjust the patterns so they match at least one project file.",
		);
	}
	return files;
}
