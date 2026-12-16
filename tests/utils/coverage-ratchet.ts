/**
 * Pure helpers of the coverage ratchet (`scripts/coverage-ratchet.ts`, #668).
 */

import { isAbsolute, relative } from "node:path";

/** Line coverage in percent per repo-relative, `/`-separated file path. */
export type LineCoverage = Record<string, number>;

function coveragePath(path: string, root: string): string {
	return (isAbsolute(path) ? relative(root, path) : path)
		.split(/[\\/]/)
		.join("/");
}

/** Reads per-file line coverage (`LF`/`LH`) from an lcov report. */
export function parseLcov(lcov: string, root: string): LineCoverage {
	const coverage: LineCoverage = {};
	let file: string | undefined;
	let found = 0;
	let hit = 0;
	for (const raw of lcov.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith("SF:")) {
			file = coveragePath(line.slice(3), root);
			found = 0;
			hit = 0;
		} else if (line.startsWith("LF:")) {
			found = Number(line.slice(3));
		} else if (line.startsWith("LH:")) {
			hit = Number(line.slice(3));
		} else if (line === "end_of_record" && file !== undefined) {
			coverage[file] =
				found === 0 ? 100 : Math.floor((hit / found) * 10000) / 100;
			file = undefined;
		}
	}
	return coverage;
}

/** Merges line hits from separate test shards into one LCOV report. */
export function mergeLcov(reports: Iterable<string>, root: string): string {
	const coverage = new Map<string, Map<number, number>>();
	for (const report of reports) {
		let file: string | undefined;
		for (const raw of report.split(/\r?\n/)) {
			const line = raw.trim();
			if (line.startsWith("SF:")) {
				file = coveragePath(line.slice(3), root);
				if (!coverage.has(file)) coverage.set(file, new Map());
			} else if (line.startsWith("DA:") && file !== undefined) {
				const [number, count] = line.slice(3).split(",");
				const lineNumber = Number(number);
				const hits = Number(count);
				if (
					Number.isInteger(lineNumber) &&
					lineNumber > 0 &&
					Number.isFinite(hits) &&
					hits >= 0
				) {
					const sourceLines = coverage.get(file);
					if (sourceLines) {
						sourceLines.set(
							lineNumber,
							Math.max(sourceLines.get(lineNumber) ?? 0, hits),
						);
					}
				}
			} else if (line === "end_of_record") {
				file = undefined;
			}
		}
	}

	const merged: string[] = [];
	for (const [file, sourceLines] of [...coverage].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const lines = [...sourceLines].sort(([a], [b]) => a - b);
		merged.push(
			"TN:",
			`SF:${file}`,
			...lines.map(([number, hits]) => `DA:${number},${hits}`),
			`LF:${lines.length}`,
			`LH:${lines.filter(([, hits]) => hits > 0).length}`,
			"end_of_record",
		);
	}
	return `${merged.join("\n")}\n`;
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
