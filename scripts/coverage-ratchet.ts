/**
 * Coverage ratchet (#668): runs the unit tests with Node's built-in coverage
 * and fails if any source file's line coverage drops below the committed
 * baseline in `tests/unit/coverage-baseline.json`.
 *
 * Usage:
 *   node --experimental-strip-types scripts/coverage-ratchet.ts            # check
 *   node --experimental-strip-types scripts/coverage-ratchet.ts --update   # rewrite the baseline
 *   node --experimental-strip-types scripts/coverage-ratchet.ts --from <lcov.info> [--update]
 *   node --experimental-strip-types scripts/coverage-ratchet.ts --lcov-out <file>  # keep the report
 *
 * Only files under `src/` and `default-plugins/` count. Coverage is what the
 * test processes load in-process (tests that spawn the CLI add nothing), so
 * the baseline records today's measurable floor, not total coverage. A file
 * may fall up to `TOLERANCE` percentage points below its baseline before the
 * check fails, to absorb timing-dependent lines; a file new to the baseline is
 * reported but does not fail. Raise the baseline with `--update` when coverage
 * grows, so the floor follows it.
 */

import { spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
	compareCoverage,
	type LineCoverage,
	mergeLcov,
	parseLcov,
} from "../tests/utils/coverage-ratchet.ts";

const ROOT = resolve(import.meta.dirname, "..");
const BASELINE_FILE = join(ROOT, "tests", "unit", "coverage-baseline.json");
const TOLERANCE = 0.5;
const COVERAGE_CONCURRENCY = 4;

function runCoverageFile({
	file,
	report,
}: {
	file: string;
	report: string;
}): Promise<number> {
	return new Promise((resolveStatus, reject) => {
		const child = spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				"./tests/utils/isolate-user-data-dir.ts",
				"--test",
				"--experimental-test-coverage",
				"--test-coverage-include=src/**",
				"--test-coverage-include=default-plugins/**",
				"--test-reporter=dot",
				"--test-reporter-destination=stdout",
				"--test-reporter=lcov",
				`--test-reporter-destination=${report}`,
				file,
			],
			{ cwd: ROOT, stdio: "inherit" },
		);
		child.once("error", reject);
		child.once("close", (status) => resolveStatus(status ?? 1));
	});
}

function* readReports(files: readonly string[]): Generator<string> {
	for (const file of files) {
		const report = readFileSync(file, "utf8");
		rmSync(file, { force: true });
		yield report;
	}
}

const args = process.argv.slice(2);
const update = args.includes("--update");
const fromIndex = args.indexOf("--from");

let lcovFile: string;
let tempDir: string | undefined;
if (fromIndex >= 0) {
	const from = args[fromIndex + 1];
	if (from === undefined) {
		console.error("Usage: coverage-ratchet.ts --from <lcov.info> [--update]");
		process.exit(2);
	}
	lcovFile = resolve(from);
} else {
	const outIndex = args.indexOf("--lcov-out");
	const out = outIndex >= 0 ? args[outIndex + 1] : undefined;
	const reportDir = mkdtempSync(join(tmpdir(), "c8ctl-coverage-"));
	tempDir = reportDir;
	lcovFile = out ? resolve(out) : join(reportDir, "lcov.info");
	const files = readdirSync(join(ROOT, "tests", "unit"))
		.filter((name) => name.endsWith(".test.ts"))
		.sort()
		.map((name) => join("tests", "unit", name));
	const reports: string[] = [];
	for (let start = 0; start < files.length; start += COVERAGE_CONCURRENCY) {
		const batch = files.slice(start, start + COVERAGE_CONCURRENCY);
		const results = await Promise.allSettled(
			batch.map((file, offset) => {
				const report = join(reportDir, `test-${start + offset}.lcov`);
				reports.push(report);
				return runCoverageFile({ file, report });
			}),
		);
		const failure = results.find(
			(result) => result.status === "rejected" || result.value !== 0,
		);
		if (failure) {
			rmSync(reportDir, { recursive: true, force: true });
			if (failure.status === "rejected") throw failure.reason;
			console.error("Unit tests failed; coverage not checked.");
			process.exit(1);
		}
	}
	writeFileSync(lcovFile, mergeLcov(readReports(reports), ROOT));
}

const current: LineCoverage = Object.fromEntries(
	Object.entries(parseLcov(readFileSync(lcovFile, "utf8"), ROOT)).filter(
		([file]) => file.startsWith("src/") || file.startsWith("default-plugins/"),
	),
);
if (tempDir) rmSync(tempDir, { recursive: true, force: true });

if (update) {
	const sorted = Object.fromEntries(
		Object.entries(current).sort(([a], [b]) => a.localeCompare(b)),
	);
	writeFileSync(BASELINE_FILE, `${JSON.stringify(sorted, null, "\t")}\n`);
	console.log(
		`Wrote line coverage of ${Object.keys(sorted).length} files to ${relative(ROOT, BASELINE_FILE)}`,
	);
	process.exit(0);
}

const baseline: LineCoverage = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
if (Object.keys(baseline).length === 0) {
	console.error(
		`${relative(ROOT, BASELINE_FILE)} is empty, so no regression could be detected. Record it with --update.`,
	);
	process.exit(1);
}
const { drops, added, raised } = compareCoverage(
	baseline,
	current,
	TOLERANCE,
	(file) => existsSync(join(ROOT, file)),
);

const lines: string[] = [];
if (drops.length > 0) {
	lines.push(
		`Line coverage dropped below the baseline (tolerance ${TOLERANCE} points):`,
		...drops.map(
			(d) =>
				`  ${d.file}: ${d.current.toFixed(2)}% < ${d.baseline.toFixed(2)}%`,
		),
		"Add tests for the uncovered lines. If the drop is intended (e.g. code moved to a",
		"subprocess-only path), run `node --experimental-strip-types scripts/coverage-ratchet.ts --update`",
		"and explain it in the PR.",
	);
}
if (added.length > 0) {
	lines.push(
		`Files not in the baseline (run with --update to record them): ${added.join(", ")}`,
	);
}
if (raised > 0) {
	lines.push(
		`${raised} file(s) gained more than ${TOLERANCE} points; run with --update to raise the floor.`,
	);
}
if (lines.length > 0) console.log(lines.join("\n"));

const summaryFile = process.env.GITHUB_STEP_SUMMARY;
if (summaryFile) {
	appendFileSync(
		summaryFile,
		`### Coverage ratchet\n\n${drops.length === 0 ? "No file dropped below its baseline." : `${drops.length} file(s) dropped below their baseline:`}\n\n` +
			drops
				.map(
					(d) =>
						`- \`${d.file}\`: ${d.current.toFixed(2)}% < ${d.baseline.toFixed(2)}%\n`,
				)
				.join("") +
			"\n",
	);
}

if (drops.length > 0) process.exit(1);
console.log(
	`Coverage ratchet: ${Object.keys(current).length} files at or above the baseline.`,
);
