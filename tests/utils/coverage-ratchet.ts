/**
 * Pure helpers of the coverage ratchet (`scripts/coverage-ratchet.ts`).
 */

import { isAbsolute, relative } from "node:path";

/** Line coverage in percent per repo-relative, `/`-separated file path. */
export type LineCoverage = Record<string, number>;

/**
 * Reads per-file line coverage from an lcov report. Node's test runner can
 * emit several records for one file (one per test process that loaded it), so
 * records of the same file are merged: a line counts as covered when any
 * record hit it. A record without `DA:` lines falls back to its `LF`/`LH`.
 */
export function parseLcov(lcov: string, root: string): LineCoverage {
	const lines = new Map<string, Map<number, boolean>>();
	const totals = new Map<string, { found: number; hit: number }>();
	let file: string | undefined;
	let found = 0;
	let hit = 0;
	let sawDa = false;
	for (const raw of lcov.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith("SF:")) {
			const path = line.slice(3);
			file = (isAbsolute(path) ? relative(root, path) : path)
				.split(/[\\/]/)
				.join("/");
			found = 0;
			hit = 0;
			sawDa = false;
		} else if (line.startsWith("DA:") && file !== undefined) {
			const [lineNo, count] = line.slice(3).split(",");
			const perLine = lines.get(file) ?? new Map<number, boolean>();
			lines.set(file, perLine);
			const covered = Number(count) > 0;
			perLine.set(
				Number(lineNo),
				(perLine.get(Number(lineNo)) ?? false) || covered,
			);
			sawDa = true;
		} else if (line.startsWith("LF:")) {
			found = Number(line.slice(3));
		} else if (line.startsWith("LH:")) {
			hit = Number(line.slice(3));
		} else if (line === "end_of_record" && file !== undefined) {
			if (!sawDa) {
				const prev = totals.get(file);
				if (!prev || hit / (found || 1) > prev.hit / (prev.found || 1))
					totals.set(file, { found, hit });
			}
			file = undefined;
		}
	}
	const coverage: LineCoverage = {};
	const pct = (h: number, f: number) =>
		f === 0 ? 100 : Math.floor((h / f) * 10000) / 100;
	for (const [name, total] of totals)
		coverage[name] = pct(total.hit, total.found);
	for (const [name, perLine] of lines) {
		let covered = 0;
		for (const isHit of perLine.values()) if (isHit) covered++;
		coverage[name] = pct(covered, perLine.size);
	}
	return coverage;
}

export interface CoverageDrop {
	file: string;
	baseline: number;
	current: number;
}

/**
 * Files whose coverage fell more than `tolerance` points below the baseline,
 * files missing from the baseline, and how many rose more than `tolerance`.
 * A baseline file absent from the report counts as 0% (its last in-process
 * import went away) unless `exists(file)` says it was deleted.
 */
export function compareCoverage(
	baseline: LineCoverage,
	current: LineCoverage,
	tolerance: number,
	exists: (file: string) => boolean,
): { drops: CoverageDrop[]; added: string[]; raised: number } {
	const drops: CoverageDrop[] = [];
	const added: string[] = [];
	let raised = 0;
	for (const [file, pct] of Object.entries(current).sort()) {
		const floor = baseline[file];
		if (floor === undefined) added.push(file);
		else if (pct < floor - tolerance)
			drops.push({ file, baseline: floor, current: pct });
		else if (pct > floor + tolerance) raised++;
	}
	for (const [file, floor] of Object.entries(baseline).sort()) {
		if (file in current || !exists(file)) continue;
		if (0 < floor - tolerance)
			drops.push({ file, baseline: floor, current: 0 });
	}
	drops.sort((a, b) => a.file.localeCompare(b.file));
	return { drops, added, raised };
}
