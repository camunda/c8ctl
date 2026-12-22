/**
 * Runs the unit tests, optionally one duration-balanced shard of them (#1008).
 *
 * Usage:
 *   node --experimental-strip-types scripts/run-unit-tests.ts [node --test flags] [test files]
 *   C8CTL_TEST_SHARD=2/6 node --experimental-strip-types scripts/run-unit-tests.ts
 *   node --experimental-strip-types scripts/run-unit-tests.ts --update-durations <junit.xml>
 *
 * Without `C8CTL_TEST_SHARD` it runs every file in `tests/unit/`, or only the
 * named ones; a positional argument that is not an existing unit test file is
 * an error, so `node --test` never falls back to repository-wide discovery. With it, it
 * runs the files `tests/utils/shard-plan.ts` assigns to that shard, using the
 * per-file durations in `tests/unit/test-durations.json`.
 *
 * It runs `os.availableParallelism()` files at once unless `--test-concurrency`
 * is passed, and stops a file that runs longer than
 * `C8CTL_TEST_FILE_TIMEOUT_MS` (default 20 min, `0` = off) with its name
 * (`tests/utils/file-timeout.ts`).
 * In GitHub Actions (`GITHUB_STEP_SUMMARY` set) it also writes the run's
 * test, skipped and todo totals to the job summary.
 *
 * `--update-durations` rewrites that file from a JUnit report of a full run:
 *   node --experimental-strip-types --import ./tests/utils/isolate-user-data-dir.ts \
 *     --test --test-reporter=junit --test-reporter-destination=unit.xml tests/unit/*.test.ts
 */

import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
	type Durations,
	durationsFromJunit,
	effectiveConcurrency,
	parseShard,
	shardFiles,
	slowRunWarning,
	splitRunnerArgs,
	testConcurrencyArgs,
} from "../tests/utils/shard-plan.ts";

const ROOT = resolve(import.meta.dirname, "..");
const UNIT_DIR = join("tests", "unit");
const DURATIONS_FILE = join(ROOT, UNIT_DIR, "test-durations.json");

const args = process.argv.slice(2);

const allFiles = readdirSync(join(ROOT, UNIT_DIR))
	.filter((name) => name.endsWith(".test.ts"))
	.sort()
	.map((name) => join(UNIT_DIR, name));
if (args[0] === "--update-durations") {
	const report = args[1];
	if (report === undefined) {
		console.error("Usage: run-unit-tests.ts --update-durations <junit.xml>");
		process.exit(2);
	}
	const durations = durationsFromJunit(readFileSync(report, "utf8"));
	if (Object.keys(durations).length === 0) {
		console.error(
			`No per-file durations in ${report} (is it a JUnit report of a full run?); ${DURATIONS_FILE} left unchanged.`,
		);
		process.exit(1);
	}
	// A report of a partial run (named files, one shard) would replace the
	// timings of every file it omits, so it must cover the whole suite.
	const missing = allFiles
		.map((file) => file.split(/[\\/]/).at(-1) ?? file)
		.filter((name) => !(name in durations));
	if (missing.length > 0) {
		console.error(
			`${report} has no durations for ${missing.length} unit test file(s): ${missing.join(", ")}\n` +
				`Record durations from a full run; ${DURATIONS_FILE} left unchanged.`,
		);
		process.exit(1);
	}
	writeFileSync(DURATIONS_FILE, `${JSON.stringify(durations, null, "\t")}\n`);
	console.log(
		`Wrote ${Object.keys(durations).length} file durations to ${DURATIONS_FILE}`,
	);
	process.exit(0);
}

const unitFiles = new Set(allFiles);

// A positional argument is a test file only if it names an existing file in
// tests/unit/ (relative to the current directory or the repository root).
const { namedFiles, flags, unknown, missingValues } = splitRunnerArgs(
	args,
	(arg) => {
		for (const base of [process.cwd(), ROOT]) {
			const file = relative(ROOT, resolve(base, arg));
			if (unitFiles.has(file)) return file;
		}
		return undefined;
	},
);
if (missingValues.length > 0) {
	console.error(`Missing value for option: ${missingValues.join(", ")}`);
	process.exit(2);
}
if (unknown.length > 0) {
	console.error(
		`Not a unit test file in ${UNIT_DIR}: ${unknown.join(", ")}\n` +
			"Pass options that take a value as --option=value if the runner does not know them.",
	);
	process.exit(2);
}

const shardSpec = process.env.C8CTL_TEST_SHARD;
let files = namedFiles.length > 0 ? namedFiles : allFiles;
function readDurations(): Durations {
	const parsed: unknown = JSON.parse(readFileSync(DURATIONS_FILE, "utf8"));
	return typeof parsed === "object" && parsed !== null
		? Object.fromEntries(
				Object.entries(parsed).filter(
					(entry): entry is [string, number] => typeof entry[1] === "number",
				),
			)
		: {};
}
if (shardSpec && namedFiles.length === 0) {
	const { index, total } = parseShard(shardSpec);
	const durations = readDurations();
	files = shardFiles(allFiles, durations, index, total);
	console.log(
		`Unit test shard ${index}/${total}: ${files.length} of ${allFiles.length} files`,
	);
}

// `node --test` with no files falls back to discovering every test in the
// repository (integration tests included), so an empty shard runs nothing.
if (files.length === 0) {
	console.log("No unit test files to run.");
	process.exit(0);
}

// `node --test` runs `availableParallelism() - 1` files at once by default,
// which is one file at a time on a 2-core host; the files mostly wait on CLI
// subprocesses, so use every available CPU unless the caller chose.
const concurrencyFlags = testConcurrencyArgs(flags, availableParallelism());
// A whole-suite run one or two files at a time takes hours; say so (#1666).
const warning = slowRunWarning({
	concurrency: effectiveConcurrency(flags, availableParallelism()),
	namedFiles: namedFiles.length,
	ci: Boolean(process.env.CI),
	sharded: Boolean(shardSpec),
	durations: namedFiles.length === 0 && !shardSpec ? readDurations() : {},
	files,
});
if (warning) console.warn(warning);
// In CI, a TAP copy of the results feeds the job summary's skip totals.
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
const ownReporter = flags.some((flag) => flag.startsWith("--test-reporter"));
const tapFile =
	summaryFile && !ownReporter
		? join(mkdtempSync(join(tmpdir(), "c8ctl-unit-")), "results.tap")
		: undefined;
const reporterFlags = tapFile
	? [
			"--test-reporter=spec",
			"--test-reporter-destination=stdout",
			"--test-reporter=tap",
			`--test-reporter-destination=${tapFile}`,
		]
	: [];

const result = spawnSync(
	process.execPath,
	[
		"--experimental-strip-types",
		"--import",
		"./tests/utils/isolate-user-data-dir.ts",
		"--import",
		"./tests/utils/file-timeout.ts",
		"--test",
		...concurrencyFlags,
		...reporterFlags,
		...flags,
		...files,
	],
	{ cwd: ROOT, stdio: "inherit" },
);
if (result.error) throw result.error;
if (summaryFile && tapFile && existsSync(tapFile)) {
	const totals = tapTotals(readFileSync(tapFile, "utf8"));
	const label = shardSpec ? `Unit tests (shard ${shardSpec})` : "Unit tests";
	appendFileSync(
		summaryFile,
		`### ${label}\n\n| tests | pass | fail | skipped | todo |\n| --- | --- | --- | --- | --- |\n` +
			`| ${totals.tests} | ${totals.pass} | ${totals.fail} | ${totals.skipped} | ${totals.todo} |\n\n`,
	);
}
if (tapFile) rmSync(dirname(tapFile), { recursive: true, force: true });
process.exit(result.status ?? 1);

/** The `# tests N` … `# todo N` totals at the end of a TAP report. */
function tapTotals(tap: string): Record<string, number> {
	const totals: Record<string, number> = {
		tests: 0,
		pass: 0,
		fail: 0,
		skipped: 0,
		todo: 0,
	};
	for (const match of tap.matchAll(
		/^# (tests|pass|fail|skipped|todo) (\d+)$/gm,
	)) {
		totals[match[1]] = Number(match[2]);
	}
	return totals;
}
