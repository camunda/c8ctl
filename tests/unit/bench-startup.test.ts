/**
 * The start-up benchmark's regression gate (#1494).
 */
import assert from "node:assert";
import { describe, test } from "node:test";
import { median, regressions, SUITE } from "../../scripts/bench-startup.ts";

describe("bench-startup", () => {
	test("median of odd and even samples", () => {
		assert.strictEqual(median([3, 1, 2]), 2);
		assert.strictEqual(median([4, 1, 3, 2]), 2.5);
		assert.ok(Number.isNaN(median([])));
	});

	test("flags a command slower than baseline plus margin", () => {
		const baseline = { ratios: { a: 10, b: 10 } };
		assert.deepStrictEqual(regressions(baseline, { a: 12.9, b: 10 }, 0.3), []);
		const failures = regressions(baseline, { a: 13.1, c: 1 }, 0.3);
		assert.strictEqual(failures.length, 2);
		assert.match(failures[0], /^a: 13\.1× node, baseline 10\.0×/);
		assert.match(failures[1], /^c: no baseline/);
	});

	test("the committed baseline covers every suite command", async () => {
		const { default: baseline } = await import(
			"../../scripts/bench-startup-baseline.json",
			{ with: { type: "json" } }
		);
		for (const { name } of SUITE) assert.ok(name in baseline.ratios, name);
	});
});
