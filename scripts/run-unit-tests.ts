/**
 * Runs the unit tests, optionally one duration-balanced shard of them (#1008).
 *
 * Usage:
 *   node --experimental-strip-types scripts/run-unit-tests.ts [node --test flags] [test files]
 *   C8CTL_TEST_SHARD=2/6 node --experimental-strip-types scripts/run-unit-tests.ts
 *   node --experimental-strip-types scripts/run-unit-tests.ts --update-durations <junit.xml>
 *
 * Without `C8CTL_TEST_SHARD` it runs every file in `tests/unit/`. With it, it
 * runs the files `tests/utils/shard-plan.ts` assigns to that shard, using the
 * per-file durations in `tests/unit/test-durations.json`.
 *
 * `--update-durations` rewrites that file from a JUnit report of a full run:
 *   node --experimental-strip-types --import ./tests/utils/isolate-user-data-dir.ts \
 *     --test --test-reporter=junit --test-reporter-destination=unit.xml tests/unit/*.test.ts
 */

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	type Durations,
	durationsFromJunit,
	parseShard,
	shardFiles,
	splitRunnerArgs,
} from "../tests/utils/shard-plan.ts";

const ROOT = resolve(import.meta.dirname, "..");
const UNIT_DIR = join("tests", "unit");
const DURATIONS_FILE = join(ROOT, UNIT_DIR, "test-durations.json");

const args = process.argv.slice(2);

if (args[0] === "--update-durations") {
	const report = args[1];
	if (report === undefined) {
		console.error("Usage: run-unit-tests.ts --update-durations <junit.xml>");
		process.exit(2);
	}
	const durations = durationsFromJunit(readFileSync(report, "utf8"));
	writeFileSync(DURATIONS_FILE, `${JSON.stringify(durations, null, "\t")}\n`);
	console.log(
		`Wrote ${Object.keys(durations).length} file durations to ${DURATIONS_FILE}`,
	);
	process.exit(0);
}

const { namedFiles, flags } = splitRunnerArgs(args);

const allFiles = readdirSync(join(ROOT, UNIT_DIR))
	.filter((name) => name.endsWith(".test.ts"))
	.sort()
	.map((name) => join(UNIT_DIR, name));

const shardSpec = process.env.C8CTL_TEST_SHARD;
let files = namedFiles.length > 0 ? namedFiles : allFiles;
if (shardSpec && namedFiles.length === 0) {
	const { index, total } = parseShard(shardSpec);
	const parsed: unknown = JSON.parse(readFileSync(DURATIONS_FILE, "utf8"));
	const durations: Durations =
		typeof parsed === "object" && parsed !== null
			? Object.fromEntries(
					Object.entries(parsed).filter(
						(entry): entry is [string, number] => typeof entry[1] === "number",
					),
				)
			: {};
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

const result = spawnSync(
	process.execPath,
	[
		"--experimental-strip-types",
		"--import",
		"./tests/utils/isolate-user-data-dir.ts",
		"--test",
		...flags,
		...files,
	],
	{ cwd: ROOT, stdio: "inherit" },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
