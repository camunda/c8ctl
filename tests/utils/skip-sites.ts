/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `{ skip: … }` / `{ todo: … }` options (shorthand `{ skip }` included) and
 * `.skip(` / `.todo(` calls (`test.skip(…)`, `t.skip(…)`, `describe.todo(…)`).
 * Options passed to non-runner calls are excluded unless the call is nested in
 * a test-runner argument.
 * Comments, strings, template text and regex literals are not counted. The committed allow-list is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const SKIP_SCAN_ROOTS = ["tests"];

// Property `skip:` / `todo:`, shorthand `{ skip }` / `, todo,`, and
// `.skip(` / `.todo(` calls. Matched on code with strings, template text,
// regex literals and comments blanked out (`codeOnly`).
// An option property is not counted when its object literal is passed directly
// to an unrelated call (`filter(out, { skip: fn })`), unless that call is
// nested in a test-runner argument. Objects stored in variables, spread or
// passed to `test`/`it`/`describe`/`suite` (`t.test` too) still count, so
// `const posixOnly = { skip: … }` cannot hide a skip.
const SKIP_SITE =
	/\b(?:skip|todo)\s*:|[{,]\s*(?:skip|todo)\s*(?=[,}])|\.(?:skip|todo)\s*\(/g;
const RUNNER_CALLEE = /(?:^|[^\w$.]|\.)(?:test|it|describe|suite)\s*$/;

/** Index of the `{` enclosing `at`, or -1. */
function enclosingBrace(code: string, at: number): number {
	let depth = 0;
	for (let k = at - 1; k >= 0; k--) {
		const c = code[k];
		if (c === "}" || c === ")" || c === "]") depth++;
		else if (c === "(" || c === "[") depth--;
		else if (c === "{") {
			if (depth === 0) return k;
			depth--;
		}
		if (depth < 0) return -1;
	}
	return -1;
}

/** Whether the `{` at `brace` is a direct argument of a non-test-runner call. */
function isOtherCallArgument(code: string, brace: number): boolean {
	let depth = 0;
	for (let k = brace - 1; k >= 0; k--) {
		const c = code[k];
		if (c === ")" || c === "]" || c === "}") depth++;
		else if (c === "[" || c === "{") {
			if (depth === 0) return false;
			depth--;
		} else if (c === "(") {
			if (depth === 0) {
				const before = code.slice(0, k);
				if (!/[\w$]\s*$/.test(before) || RUNNER_CALLEE.test(before)) {
					return false;
				}
				return !hasRunnerCallAncestor(code, brace);
			}
			depth--;
		} else if (depth === 0 && c === ";") return false;
	}
	return false;
}

function hasRunnerCallAncestor(code: string, at: number): boolean {
	const stack: { delimiter: string; index: number }[] = [];
	for (let i = 0; i < at; i++) {
		const c = code[i];
		if ("([{".includes(c)) stack.push({ delimiter: c, index: i });
		else if (")]}".includes(c)) stack.pop();
	}

	return stack.some(
		({ delimiter, index }) =>
			delimiter === "(" &&
			RUNNER_CALLEE.test(code.slice(0, index)) &&
			!hasCallbackInCurrentArgument(code, index, at),
	);
}

function hasCallbackInCurrentArgument(
	code: string,
	open: number,
	at: number,
): boolean {
	const stack: string[] = [];
	let callbackStarted = false;
	let functionPending = false;
	for (let i = open + 1; i < at; i++) {
		const c = code[i];
		if ("([{".includes(c)) {
			if (c === "{" && stack.length === 0 && functionPending) {
				callbackStarted = true;
				functionPending = false;
			}
			stack.push(c);
		} else if (")]}".includes(c)) stack.pop();
		else if (stack.length === 0 && c === ",") {
			callbackStarted = false;
			functionPending = false;
		} else if (stack.length === 0 && code.startsWith("function", i)) {
			functionPending = true;
			i += "function".length - 1;
		} else if (stack.length === 0 && c === "=" && code[i + 1] === ">") {
			callbackStarted = true;
			i++;
		}
	}
	return callbackStarted;
}

/**
 * Replaces the contents of comments, string and template literals (but not
 * template `${…}` expressions) and regex literals with spaces, keeping
 * newlines, so a pattern only matches real syntax.
 */
export function codeOnly(source: string): string {
	const out: string[] = [];
	// Brace depth per open template `${`; a `}` at depth 0 resumes the template.
	const templates: number[] = [];
	let i = 0;
	let last = ""; // last significant code character (for regex detection)
	const blank = (from: number, to: number) => {
		for (let k = from; k < to; k++) out.push(source[k] === "\n" ? "\n" : " ");
	};
	const template = () => {
		// i is just after the opening backtick or a closing `}` of `${`.
		const from = i;
		while (i < source.length) {
			const c = source[i];
			if (c === "\\") i += 2;
			else if (c === "`") {
				blank(from, i);
				out.push("`");
				i++;
				last = "`";
				return;
			} else if (c === "$" && source[i + 1] === "{") {
				blank(from, i);
				out.push("${");
				i += 2;
				templates.push(0);
				last = "{";
				return;
			} else i++;
		}
		blank(from, source.length);
	};
	while (i < source.length) {
		const c = source[i];
		const next = source[i + 1];
		if (c === "/" && next === "/") {
			const end = source.indexOf("\n", i);
			const to = end < 0 ? source.length : end;
			blank(i, to);
			i = to;
		} else if (c === "/" && next === "*") {
			const end = source.indexOf("*/", i + 2);
			const to = end < 0 ? source.length : end + 2;
			blank(i, to);
			i = to;
		} else if (c === "'" || c === '"') {
			const from = i++;
			while (i < source.length && source[i] !== c && source[i] !== "\n")
				i += source[i] === "\\" ? 2 : 1;
			i++;
			const to = Math.min(i, source.length);
			const body = source.slice(from + 1, to - 1);
			// Keep a quoted `"skip"` / `"todo"` property name (`{ "skip": true }`).
			if (
				source[to - 1] === c &&
				(body === "skip" || body === "todo") &&
				/^\s*:/.test(source.slice(to))
			) {
				out.push(" ", body, " ");
			} else blank(from, to);
			last = "a";
		} else if (c === "`") {
			out.push("`");
			i++;
			template();
		} else if (
			c === "/" &&
			(last === "" || "(,=:[!&|?{};+-*%<>~^".includes(last))
		) {
			const from = i++;
			let inClass = false;
			while (i < source.length && source[i] !== "\n") {
				const r = source[i];
				if (r === "\\") i++;
				else if (r === "[") inClass = true;
				else if (r === "]") inClass = false;
				else if (r === "/" && !inClass) break;
				i++;
			}
			i++;
			blank(from, Math.min(i, source.length));
			last = "a";
		} else if (
			c === "}" &&
			templates.length > 0 &&
			templates[templates.length - 1] === 0
		) {
			templates.pop();
			out.push("}");
			i++;
			template();
		} else {
			if (templates.length > 0) {
				if (c === "{") templates[templates.length - 1]++;
				else if (c === "}") templates[templates.length - 1]--;
			}
			out.push(c);
			if (!/\s/.test(c)) last = /[\w$)\]]/.test(c) ? "a" : c;
			i++;
		}
	}
	return out.join("");
}

export function countSkipSites(source: string): number {
	const code = codeOnly(source);
	let n = 0;
	for (const m of code.matchAll(SKIP_SITE)) {
		if (m[0].startsWith(".")) n++;
		else {
			const brace = m[0].startsWith("{")
				? m.index
				: enclosingBrace(code, m.index);
			if (brace < 0 || !isOtherCallArgument(code, brace)) n++;
		}
	}
	return n;
}

function listTestFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const abs = join(dir, entry);
		if (statSync(abs).isDirectory()) out.push(...listTestFiles(abs));
		else if (/\.test\.(?:ts|mjs|js)$/.test(entry)) out.push(abs);
	}
	return out;
}

/** Skip-site counts per test file (repo-relative, `/`-separated), non-zero only. */
export function scanSkipSites(root: string): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const scanRoot of SKIP_SCAN_ROOTS) {
		for (const abs of listTestFiles(join(root, scanRoot)).sort()) {
			const n = countSkipSites(readFileSync(abs, "utf8"));
			if (n > 0) counts[relative(root, abs).split(/[\\/]/).join("/")] = n;
		}
	}
	return counts;
}
