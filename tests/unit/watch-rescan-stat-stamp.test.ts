/**
 * A named watch event (an ordinary save) must not run the stat-only pass
 * over the project's files: only rescans (events without a filename) use
 * that stamp for the quiet-rescan cache.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { rescanStatStamp } from "../../src/utils/index.ts";

describe("rescanStatStamp", () => {
	const files = ["a.bpmn", "camunda.json"];

	test("a named event does not compute the stat stamp", () => {
		let calls = 0;
		const stamp = rescanStatStamp(false, files, () => {
			calls++;
			return "stat";
		});
		assert.strictEqual(stamp, undefined);
		assert.strictEqual(calls, 0);
	});

	test("a rescan computes the stat stamp once over the ledger files", () => {
		const seen: (readonly string[])[] = [];
		const stamp = rescanStatStamp(true, files, (f) => {
			seen.push(f);
			return "stat";
		});
		assert.strictEqual(stamp, "stat");
		assert.deepStrictEqual(seen, [files]);
	});
});
