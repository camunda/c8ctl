/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `skip` / `todo` keys of object literals (`skip: …`, shorthand `skip`, quoted
 * `"skip": …`) and `.skip(` / `.todo(` calls (`test.skip(…)`, `t.skip(…)`,
 * `describe.todo(…)`). Options may reach a test through a variable, a spread
 * or a table of cases, so every object literal counts (fail closed), except
 * one passed straight to a call that is not a test runner (`test`, `it`,
 * `describe`, `suite`, their `.only`, `t.test`): there `skip` is that
 * function's own option (e.g. an output filter's). Comments, strings,
 * template text and regex literals are not counted. The committed allow-list
 * is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const SKIP_SCAN_ROOTS = ["tests"];

// Matched on code with strings, template text, regex literals and comments
// blanked out (`codeOnly`).
const SKIP_CALL = /\.(?:skip|todo)\s*\(/y;
const OPTION_KEY = /\s*(?:skip|todo)\s*(?=[:,}])/y;
const CALLEE = /(?:[\w$]+\s*\.\s*)*[\w$]+\s*$/;
const RUNNERS = new Set(["test", "it", "describe", "suite"]);
const KEYWORDS = new Set([
	"if",
	"for",
	"while",
	"switch",
	"catch",
	"return",
	"typeof",
	"await",
	"yield",
	"in",
	"of",
	"void",
	"delete",
	"case",
]);

type Paren = "runner" | "call" | "group";

/** What the `(` at `open` is: a test-runner call, another call, or grouping. */
function parenKind(code: string, open: number): Paren {
	const before = code.slice(Math.max(0, open - 200), open);
	const prev = before.trimEnd().at(-1) ?? "";
	if (prev === ")" || prev === "]" || prev === ">") return "call";
	const callee = before.match(CALLEE)?.[0];
	if (!callee) return "group";
	const names = callee.split(".").map((name) => name.trim());
	const last = names.at(-1) ?? "";
	if (names.length === 1 && KEYWORDS.has(last)) return "group";
	const runner =
		RUNNERS.has(names.length === 1 || last === "test" ? last : "") ||
		(last === "only" && RUNNERS.has(names.at(-2) ?? ""));
	return runner ? "runner" : "call";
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
			// Keep a quoted `"skip"` / `'todo'` so a quoted option key counts.
			const text = source.slice(from + 1, to - 1);
			if (
				to - from >= 2 &&
				source[to - 1] === c &&
				/^(?:skip|todo)$/.test(text)
			)
				out.push(" ", text, " ");
			else blank(from, to);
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
	// Open brackets: `(` with its kind, `[`, or `{`.
	const stack: (Paren | "[" | "{")[] = [];
	let n = 0;
	for (let k = 0; k < code.length; k++) {
		const c = code[k];
		SKIP_CALL.lastIndex = k;
		if (c === "." && SKIP_CALL.test(code)) n++;
		if (c === "(") stack.push(parenKind(code, k));
		else if (c === "[" || c === "{") stack.push(c);
		else if (c === ")" || c === "]" || c === "}") stack.pop();
		if (
			(c === "{" || c === ",") &&
			stack.at(-1) === "{" &&
			stack.at(-2) !== "call"
		) {
			OPTION_KEY.lastIndex = k + 1;
			if (OPTION_KEY.test(code)) n++;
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
