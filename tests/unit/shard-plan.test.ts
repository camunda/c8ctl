/**
 * Duration-balanced unit test shards (#1008): every file runs in exactly one
 * shard, and the recorded durations keep the shards within 2x of each other.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	durationsFromJunit,
	effectiveConcurrency,
	parseShard,
	planShards,
	shardFiles,
	slowRunWarning,
	splitRunnerArgs,
	testConcurrencyArgs,
} from "../utils/shard-plan.ts";

const UNIT_DIR = join(import.meta.dirname);

describe("unit test shard plan", () => {
	test("parses i/n and rejects anything else", () => {
		assert.deepStrictEqual(parseShard("2/6"), { index: 2, total: 6 });
		for (const bad of ["0/6", "7/6", "1/0", "x", "1/", "/6", "1/6/2"]) {
			assert.throws(() => parseShard(bad), /Invalid shard/);
		}
	});

	test("every file lands in exactly one shard", () => {
		const files = [
			"a.test.ts",
			"b.test.ts",
			"c.test.ts",
			"d.test.ts",
			"e.test.ts",
		];
		const shards = planShards(files, { "a.test.ts": 10, "b.test.ts": 1 }, 3);
		assert.strictEqual(shards.length, 3);
		assert.deepStrictEqual(shards.flat().sort(), files);
		for (const [i, shard] of shards.entries()) {
			assert.deepStrictEqual(
				shardFiles(files, { "a.test.ts": 10, "b.test.ts": 1 }, i + 1, 3),
				shard,
			);
		}
	});

	test("puts long files apart instead of counting files", () => {
		const shards = planShards(
			[
				"big1.test.ts",
				"big2.test.ts",
				"s1.test.ts",
				"s2.test.ts",
				"s3.test.ts",
				"s4.test.ts",
			],
			{
				"big1.test.ts": 100,
				"big2.test.ts": 100,
				"s1.test.ts": 1,
				"s2.test.ts": 1,
				"s3.test.ts": 1,
				"s4.test.ts": 1,
			},
			2,
		);
		assert.ok(shards[0]?.includes("big1.test.ts"));
		assert.ok(shards[1]?.includes("big2.test.ts"));
	});

	test("matches durations by base name, whatever the path", () => {
		const files = [
			join("tests", "unit", "long.test.ts"),
			"tests/unit/short.test.ts",
			"tests\\unit\\other.test.ts",
		];
		const shards = planShards(
			files,
			{ "long.test.ts": 50, "short.test.ts": 1, "other.test.ts": 1 },
			2,
		);
		assert.deepStrictEqual(shards[0], [files[0]]);
	});

	test("reads per-file durations from a JUnit report", () => {
		const xml = `<testsuites>
<testcase name="x" time="1.25" classname="s" file="/r/tests/unit/a.test.ts"/>
<testcase name="y" time="0.5" classname="s" file="C:\\r\\tests\\unit\\a.test.ts"/>
<testcase name="z" time="2" classname="s" file="/r/tests/unit/b.test.ts"/>
<testcase name="no-file" time="9"/>
</testsuites>`;
		assert.deepStrictEqual(durationsFromJunit(xml), {
			"a.test.ts": 1.8,
			"b.test.ts": 2,
		});
	});

	test("reads attributes after a greater-than sign in a JUnit testcase name", () => {
		const xml =
			'<testcase name="name includes >" time="0.5" file="/r/tests/unit/greater-than.test.ts"/>';
		assert.deepStrictEqual(durationsFromJunit(xml), {
			"greater-than.test.ts": 0.5,
		});
	});

	test("the recorded durations split the real suite within 2x", () => {
		const parsed: unknown = JSON.parse(
			readFileSync(join(UNIT_DIR, "test-durations.json"), "utf8"),
		);
		assert.ok(typeof parsed === "object" && parsed !== null);
		const durations = Object.fromEntries(
			Object.entries(parsed).filter(
				(entry): entry is [string, number] => typeof entry[1] === "number",
			),
		);
		const files = readdirSync(UNIT_DIR).filter((f) => f.endsWith(".test.ts"));
		const shards = planShards(files, durations, 6);
		const loads = shards.map((shard) =>
			shard.reduce((sum, file) => sum + (durations[file] ?? 0), 0),
		);
		const max = Math.max(...loads);
		const min = Math.min(...loads);
		assert.ok(max <= 2 * min, `shard loads ${loads.join(", ")}`);
	});

	const UNIT_FILES = new Set(["tests/unit/a.test.ts", "tests/unit/b.test.ts"]);
	const toUnitFile = (arg: string) => (UNIT_FILES.has(arg) ? arg : undefined);

	test("an option with a separate value consumes it, even when it looks like a path", () => {
		for (const opt of [
			"--import",
			"--require",
			"-r",
			"--test-name-pattern",
			"--test-reporter-destination",
			"--experimental-test-isolation",
			"--test-isolation",
		]) {
			for (const value of ["tests/unit/a.test.ts", "./setup.ts", "none"]) {
				assert.deepStrictEqual(splitRunnerArgs([opt, value], toUnitFile), {
					namedFiles: [],
					flags: [opt, value],
					unknown: [],
					missingValues: [],
				});
			}
		}
		assert.deepStrictEqual(
			splitRunnerArgs(
				["--test-timeout", "5", "tests/unit/b.test.ts", "--import=x.ts"],
				toUnitFile,
			),
			{
				namedFiles: ["tests/unit/b.test.ts"],
				flags: ["--test-timeout", "5", "--import=x.ts"],
				unknown: [],
				missingValues: [],
			},
		);
	});

	test("only positionals that are existing unit test files count as files", () => {
		assert.deepStrictEqual(
			splitRunnerArgs(
				[
					"tests/unit/a.test.ts",
					"tests/integration/x.test.ts",
					"tests/unit/missing.test.ts",
					"v",
				],
				toUnitFile,
			),
			{
				namedFiles: ["tests/unit/a.test.ts"],
				flags: [],
				unknown: [
					"tests/integration/x.test.ts",
					"tests/unit/missing.test.ts",
					"v",
				],
				missingValues: [],
			},
		);
	});

	test("an empty argument list names no files, so the runner uses the unit glob", () => {
		assert.deepStrictEqual(splitRunnerArgs([], toUnitFile), {
			namedFiles: [],
			flags: [],
			unknown: [],
			missingValues: [],
		});
		assert.deepStrictEqual(
			splitRunnerArgs(["--test-name-pattern", "x"], toUnitFile),
			{
				namedFiles: [],
				flags: ["--test-name-pattern", "x"],
				unknown: [],
				missingValues: [],
			},
		);
	});

	test("a value-taking option with no value is reported as missing its value", () => {
		for (const args of [
			["tests/unit/a.test.ts", "--test-name-pattern"],
			["--import"],
		]) {
			const { missingValues, flags } = splitRunnerArgs(args, toUnitFile);
			assert.deepStrictEqual(missingValues, [args[args.length - 1]]);
			assert.deepStrictEqual(flags, [args[args.length - 1]]);
		}
	});

	test("the runner refuses an option missing its value", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				join(UNIT_DIR, "..", "..", "scripts", "run-unit-tests.ts"),
				"tests/unit/shard-plan.test.ts",
				"--test-name-pattern",
			],
			{ encoding: "utf8" },
		);
		assert.strictEqual(result.status, 2, result.stderr);
		assert.match(
			result.stderr,
			/Missing value for option: --test-name-pattern/,
		);
	});

	test("--update-durations refuses a report with no per-file durations", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-junit-"));
		try {
			const report = join(dir, "empty.xml");
			writeFileSync(report, '<?xml version="1.0"?><testsuites></testsuites>');
			const before = readFileSync(
				join(UNIT_DIR, "test-durations.json"),
				"utf8",
			);
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					join(UNIT_DIR, "..", "..", "scripts", "run-unit-tests.ts"),
					"--update-durations",
					report,
				],
				{ encoding: "utf8" },
			);
			assert.strictEqual(result.status, 1, result.stderr);
			assert.match(result.stderr, /No per-file durations/);
			assert.strictEqual(
				readFileSync(join(UNIT_DIR, "test-durations.json"), "utf8"),
				before,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("--update-durations refuses a report that misses unit test files", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-junit-"));
		try {
			const report = join(dir, "partial.xml");
			writeFileSync(
				report,
				'<?xml version="1.0"?><testsuites><testcase name="x" time="0.01" file="tests/unit/shard-plan.test.ts"/></testsuites>',
			);
			const before = readFileSync(
				join(UNIT_DIR, "test-durations.json"),
				"utf8",
			);
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					join(UNIT_DIR, "..", "..", "scripts", "run-unit-tests.ts"),
					"--update-durations",
					report,
				],
				{ encoding: "utf8" },
			);
			assert.strictEqual(result.status, 1, result.stderr);
			assert.match(result.stderr, /has no durations for \d+ unit test file/);
			assert.strictEqual(
				readFileSync(join(UNIT_DIR, "test-durations.json"), "utf8"),
				before,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the runner appends each run's totals to the CI job summary", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-summary-"));
		try {
			const summary = join(dir, "summary.md");
			const run = (shard: string | undefined) => {
				// Inside a test, NODE_TEST_CONTEXT would make the runner's own
				// `node --test` report to this process instead of its reporters.
				const env: NodeJS.ProcessEnv = {
					...process.env,
					NODE_TEST_CONTEXT: undefined,
					C8CTL_TEST_SHARD: undefined,
					GITHUB_STEP_SUMMARY: summary,
				};
				const result = spawnSync(
					process.execPath,
					[
						"--experimental-strip-types",
						join(UNIT_DIR, "..", "..", "scripts", "run-unit-tests.ts"),
						"tests/unit/shard-plan.test.ts",
						"--test-name-pattern",
						"^parses i/n and rejects anything else$",
					],
					{
						encoding: "utf8",
						env: shard ? { ...env, C8CTL_TEST_SHARD: shard } : env,
					},
				);
				assert.strictEqual(result.status, 0, result.stdout + result.stderr);
			};
			run(undefined);
			run("2/6");
			const row =
				"| tests | pass | fail | skipped | todo |\n| --- | --- | --- | --- | --- |\n| 1 | 1 | 0 | 0 | 0 |\n\n";
			assert.strictEqual(
				readFileSync(summary, "utf8"),
				`### Unit tests\n\n${row}### Unit tests (shard 2/6)\n\n${row}`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the runner leaves the job summary alone under a custom reporter", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-summary-"));
		try {
			const summary = join(dir, "summary.md");
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					join(UNIT_DIR, "..", "..", "scripts", "run-unit-tests.ts"),
					"tests/unit/shard-plan.test.ts",
					"--test-name-pattern",
					"^parses i/n and rejects anything else$",
					"--test-reporter=dot",
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						NODE_TEST_CONTEXT: undefined,
						GITHUB_STEP_SUMMARY: summary,
					},
				},
			);
			assert.strictEqual(result.status, 0, result.stdout + result.stderr);
			assert.strictEqual(existsSync(summary), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the runner refuses a positional that is not a unit test file", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				join(UNIT_DIR, "..", "..", "scripts", "run-unit-tests.ts"),
				"--test-name-pattern",
				"tests/unit/shard-plan.test.ts",
				"tests/integration/never-run.test.ts",
			],
			{ encoding: "utf8" },
		);
		assert.strictEqual(result.status, 2, result.stdout + result.stderr);
		assert.match(result.stderr, /Not a unit test file.*never-run/);
	});
});

describe("runner test concurrency", () => {
	test("defaults to every available CPU", () => {
		assert.deepStrictEqual(testConcurrencyArgs([], 8), [
			"--test-concurrency=8",
		]);
		assert.deepStrictEqual(testConcurrencyArgs(["--test-only"], 2), [
			"--test-concurrency=2",
		]);
		assert.deepStrictEqual(testConcurrencyArgs([], 0), [
			"--test-concurrency=1",
		]);
	});

	test("keeps an explicit --test-concurrency in either form", () => {
		assert.deepStrictEqual(
			testConcurrencyArgs(["--test-concurrency=3"], 8),
			[],
		);
		assert.deepStrictEqual(
			testConcurrencyArgs(["--test-concurrency", "3"], 8),
			[],
		);
	});
});

describe("slowRunWarning (#1666)", () => {
	const durations = { "a.test.ts": 600, "b.test.ts": 1200 };
	const files = ["tests/unit/a.test.ts", "tests/unit/b.test.ts"];
	const base = {
		namedFiles: 0,
		ci: false,
		sharded: false,
		durations,
		files,
	};

	test("warns with the estimated wall time at low concurrency", () => {
		const one = slowRunWarning({ ...base, concurrency: 1 });
		assert.ok(one?.includes("about 30 min"), one);
		assert.ok(one?.includes("scripts/run-unit-tests.ts tests/unit/"), one);
		const two = slowRunWarning({ ...base, concurrency: 2 });
		assert.ok(two?.includes("about 15 min"), two);
	});

	test("does not warn at high concurrency", () => {
		assert.strictEqual(slowRunWarning({ ...base, concurrency: 3 }), undefined);
		assert.strictEqual(slowRunWarning({ ...base, concurrency: 16 }), undefined);
	});

	test("does not warn for named files", () => {
		assert.strictEqual(
			slowRunWarning({ ...base, concurrency: 1, namedFiles: 1 }),
			undefined,
		);
	});

	test("does not warn in CI or on a shard", () => {
		assert.strictEqual(
			slowRunWarning({ ...base, concurrency: 1, ci: true }),
			undefined,
		);
		assert.strictEqual(
			slowRunWarning({ ...base, concurrency: 1, sharded: true }),
			undefined,
		);
	});

	test("effectiveConcurrency reads the flag or the CPUs", () => {
		assert.strictEqual(effectiveConcurrency([], 1), 1);
		assert.strictEqual(effectiveConcurrency([], 8), 8);
		assert.strictEqual(effectiveConcurrency(["--test-concurrency=2"], 8), 2);
		assert.strictEqual(effectiveConcurrency(["--test-concurrency", "1"], 8), 1);
	});
});
