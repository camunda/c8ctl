/**
 * Counts skip sites in test files for the skip-count ratchet (#668):
 * `{ skip: … }` / `{ todo: … }` options and `.skip(` / `.todo(` calls
 * (`test.skip(…)`, `t.skip(…)`, `describe.todo(…)`). Comment lines are not
 * counted. The committed allow-list is `tests/unit/skip-sites.json`.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const SKIP_SCAN_ROOTS = ["tests"];

const SKIP_SITE = /\b(?:skip|todo)\s*:|\.(?:skip|todo)\s*\(/g;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

export function countSkipSites(source: string): number {
	let n = 0;
	for (const line of source.split("\n")) {
		if (COMMENT_LINE.test(line)) continue;
		n += line.match(SKIP_SITE)?.length ?? 0;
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
