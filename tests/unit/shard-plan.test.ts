/**
 * Duration-balanced unit test shards (#1008): every file runs in exactly one
 * shard, and the recorded durations keep the shards within 2x of each other.
 */

import assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	durationsFromJunit,
	parseShard,
	planShards,
	shardFiles,
	splitRunnerArgs,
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

	test("keeps the unit file list when option values are separate arguments", () => {
		for (const opt of [
			"--experimental-test-isolation",
			"--test-isolation",
			"--test-name-pattern",
		]) {
			assert.deepStrictEqual(splitRunnerArgs([opt, "none"]), {
				namedFiles: [],
				flags: [opt, "none"],
			});
		}
		assert.deepStrictEqual(
			splitRunnerArgs(["--test-isolation=none", "--some-new-flag", "v"]),
			{
				namedFiles: [],
				flags: ["--test-isolation=none", "--some-new-flag", "v"],
			},
		);
		assert.deepStrictEqual(
			splitRunnerArgs(["--test-timeout", "5", "tests/unit/a.test.ts"]),
			{ namedFiles: ["tests/unit/a.test.ts"], flags: ["--test-timeout", "5"] },
		);
	});
});
