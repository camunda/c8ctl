/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `{ skip: … }` / `{ todo: … }` options (shorthand `{ skip }` included) and
 * `.skip(` / `.todo(` calls (`test.skip(…)`, `t.skip(…)`, `describe.todo(…)`).
 * Comments, strings, template text and regex literals are not counted. The committed allow-list is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const SKIP_SCAN_ROOTS = ["tests"];

// Property `skip:` / `todo:`, shorthand `{ skip }` / `, todo,`, and
// `.skip(` / `.todo(` calls. Matched on code with strings, template text,
// regex literals and comments blanked out (`codeOnly`).
const SKIP_SITE =
	/\b(?:skip|todo)\s*:|[{,]\s*(?:skip|todo)\s*(?=[,}])|\.(?:skip|todo)\s*\(/g;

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
			blank(from, Math.min(i, source.length));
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
	return codeOnly(source).match(SKIP_SITE)?.length ?? 0;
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
