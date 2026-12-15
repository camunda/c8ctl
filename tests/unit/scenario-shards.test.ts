/**
 * The acceptance scenarios split across the integration shards (#1296):
 * deterministic, balanced by the recorded durations, and every selected file
 * runs on exactly one shard.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
	durationsFromTap,
	SCENARIO_DURATIONS_FILE,
	shardScenarios,
} from "../../scripts/select-scenarios.ts";
import { allScenarioFiles } from "../utils/scenarios.ts";

const durations: Record<string, number> = JSON.parse(
	readFileSync(SCENARIO_DURATIONS_FILE, "utf8"),
);

function shards(files: readonly string[], total = 3): string[][] {
	return Array.from({ length: total }, (_, i) =>
		shardScenarios(files, durations, i + 1, total),
	);
}

describe("acceptance scenario shards", () => {
	test("every scenario file runs on exactly one of the three shards", () => {
		const all = allScenarioFiles();
		const parts = shards(all);
		for (const part of parts) assert.ok(part.length > 0, "a shard is empty");
		assert.deepStrictEqual(parts.flat().sort(), [...all].sort());
	});

	test("the split is deterministic", () => {
		const all = allScenarioFiles();
		assert.deepStrictEqual(shards(all), shards([...all].reverse()));
	});

	test("the shards are balanced by the recorded durations", () => {
		const all = allScenarioFiles();
		const loads = shards(all).map((part) =>
			part.reduce((sum, file) => sum + (durations[file] ?? 0), 0),
		);
		const longest = Math.max(...all.map((f) => durations[f] ?? 0));
		assert.ok(
			Math.max(...loads) - Math.min(...loads) <= longest,
			`shard loads ${loads.join(", ")} differ by more than the longest file`,
		);
	});

	test("files with the same base name keep their own durations", () => {
		const files = ["tests/scenarios/a/x.md", "tests/scenarios/b/x.md"];
		const d = { "tests/scenarios/a/x.md": 100, "tests/scenarios/b/x.md": 1 };
		const one = shardScenarios(
			[...files, "tests/scenarios/c/y.md", "tests/scenarios/d/z.md"],
			{ ...d, "tests/scenarios/c/y.md": 1, "tests/scenarios/d/z.md": 1 },
			1,
			2,
		);
		assert.deepStrictEqual(one, ["tests/scenarios/a/x.md"]);
	});

	test("a selection smaller than the shard count leaves shards empty", () => {
		const parts = shards(["tests/scenarios/process/instances.md"]);
		assert.deepStrictEqual(parts.flat(), [
			"tests/scenarios/process/instances.md",
		]);
		assert.strictEqual(parts.filter((p) => p.length === 0).length, 2);
	});

	test("every scenario file has a recorded duration", () => {
		const missing = allScenarioFiles().filter((f) => !(f in durations));
		assert.deepStrictEqual(
			missing,
			[],
			"refresh tests/scenarios/scenario-durations.json (see scripts/select-scenarios.ts --update-durations)",
		);
	});

	test("reads the per-file durations from a CI log of node --test output", () => {
		const log = [
			"2026-12-14T23:20:00.0000000Z     ok 1 - 1. step (tests/scenarios/a/x.md:3)",
			"2026-12-14T23:20:00.0000000Z       duration_ms: 999",
			"2026-12-14T23:20:01.0000000Z     1..1",
			"2026-12-14T23:20:01.0000000Z ok 1 - tests/scenarios/a/x.md",
			"2026-12-14T23:20:01.0000000Z   ---",
			"2026-12-14T23:20:01.0000000Z   duration_ms: 12345.6789",
			"2026-12-14T23:20:01.0000000Z   type: 'suite'",
			"not ok 2 - tests/scenarios/b/y.md",
			"  ---",
			"  duration_ms: 500",
		].join("\n");
		assert.deepStrictEqual(durationsFromTap(log), {
			"tests/scenarios/a/x.md": 12.3,
			"tests/scenarios/b/y.md": 0.5,
		});
	});
});
