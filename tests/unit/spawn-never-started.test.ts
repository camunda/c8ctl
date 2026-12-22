/**
 * A child that crashed natively on Windows before any output (0xC0000096)
 * is retried by `asyncSpawn`; any other failure is reported as is (#1648).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { neverStarted, WINDOWS_NATIVE_START_CRASH } from "../utils/spawn.ts";

const base = { stdout: "", stderr: "", timedOut: false };

describe("neverStarted", () => {
	test("a native crash with no output is a child that never started", () => {
		assert.strictEqual(WINDOWS_NATIVE_START_CRASH, 3221225622);
		assert.ok(neverStarted({ ...base, status: WINDOWS_NATIVE_START_CRASH }));
	});

	test("a child that wrote output ran, so it is not retried", () => {
		assert.ok(
			!neverStarted({
				...base,
				status: WINDOWS_NATIVE_START_CRASH,
				stderr: "x",
			}),
		);
		assert.ok(
			!neverStarted({
				...base,
				status: WINDOWS_NATIVE_START_CRASH,
				stdout: "x",
			}),
		);
	});

	test("ordinary exits and timeouts are not retried", () => {
		assert.ok(!neverStarted({ ...base, status: 0 }));
		assert.ok(!neverStarted({ ...base, status: 1 }));
		assert.ok(!neverStarted({ ...base, status: null }));
		assert.ok(
			!neverStarted({
				...base,
				status: WINDOWS_NATIVE_START_CRASH,
				timedOut: true,
			}),
		);
	});
});
