import assert from "node:assert";
import { describe, test } from "node:test";
import {
	compareCoverage,
	mergeLcov,
	parseLcov,
} from "../utils/coverage-ratchet.ts";

describe("coverage ratchet helpers", () => {
	test("parseLcov reads LF/LH per file relative to the root", () => {
		const lcov = [
			"TN:",
			"SF:/repo/src/a.ts",
			"LF:3",
			"LH:2",
			"end_of_record",
			"SF:/repo/src/empty.ts",
			"LF:0",
			"LH:0",
			"end_of_record",
		].join("\n");
		assert.deepStrictEqual(parseLcov(lcov, "/repo"), {
			"src/a.ts": 66.66,
			"src/empty.ts": 100,
		});
	});

	test("mergeLcov combines line hits across coverage shards", () => {
		const merged = mergeLcov(
			[
				[
					"SF:/repo/src/a.ts",
					"DA:1,1",
					"DA:2,0",
					"LF:2",
					"LH:1",
					"end_of_record",
				].join("\n"),
				[
					"SF:/repo/src/a.ts",
					"DA:1,0",
					"DA:2,1",
					"DA:3,0",
					"LF:3",
					"LH:1",
					"end_of_record",
					"SF:/repo/src/b.ts",
					"DA:1,1",
					"LF:1",
					"LH:1",
					"end_of_record",
				].join("\n"),
			],
			"/repo",
		);
		assert.deepStrictEqual(parseLcov(merged, "/repo"), {
			"src/a.ts": 66.66,
			"src/b.ts": 100,
		});
	});

	test("compareCoverage fails drops beyond the tolerance only", () => {
		const result = compareCoverage(
			{ "src/a.ts": 80, "src/b.ts": 50, "src/gone.ts": 10, "src/up.ts": 10 },
			{ "src/a.ts": 79.6, "src/b.ts": 49, "src/new.ts": 0, "src/up.ts": 20 },
			0.5,
			() => false,
		);
		assert.deepStrictEqual(result, {
			drops: [{ file: "src/b.ts", baseline: 50, current: 49 }],
			added: ["src/new.ts"],
			raised: 1,
		});
	});

	test("compareCoverage treats an existing file missing from the report as 0%", () => {
		const result = compareCoverage(
			{ "src/kept.ts": 40, "src/deleted.ts": 40, "src/zero.ts": 0 },
			{},
			0.5,
			(file) => file !== "src/deleted.ts",
		);
		assert.deepStrictEqual(result.drops, [
			{ file: "src/kept.ts", baseline: 40, current: 0 },
		]);
	});
});
