/**
 * A child that crashed natively on Windows at start-up, before any output
 * (0xC0000096), is run again by `asyncSpawn`; any other result is reported
 * as is.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	neverStarted,
	retryNeverStarted,
	type SpawnResult,
	START_ATTEMPTS,
	START_CRASH_WINDOW_MS,
	WINDOWS_NATIVE_START_CRASH,
} from "../utils/spawn.ts";

const base = { stdout: "", stderr: "", timedOut: false };
const crash: SpawnResult = {
	...base,
	status: WINDOWS_NATIVE_START_CRASH,
	signal: null,
};
const ok: SpawnResult = { ...base, stdout: "done", status: 0, signal: null };

describe("neverStarted", () => {
	test("an early native crash with no output is a child that never started", () => {
		assert.strictEqual(WINDOWS_NATIVE_START_CRASH, 3221225622);
		assert.ok(neverStarted(crash, 250));
	});

	test("a crash after the start-up window may have sent a request, so it is not retried", () => {
		assert.ok(!neverStarted(crash, START_CRASH_WINDOW_MS));
	});

	test("a child that wrote output ran, so it is not retried", () => {
		assert.ok(!neverStarted({ ...crash, stderr: "x" }, 0));
		assert.ok(!neverStarted({ ...crash, stdout: "x" }, 0));
	});

	test("ordinary exits and timeouts are not retried", () => {
		assert.ok(!neverStarted({ ...base, status: 0 }, 0));
		assert.ok(!neverStarted({ ...base, status: 1 }, 0));
		assert.ok(!neverStarted({ ...base, status: null }, 0));
		assert.ok(!neverStarted({ ...crash, timedOut: true }, 0));
	});
});

/** A spawn that returns `results` in order, counting its calls. */
function scripted(results: SpawnResult[]) {
	let calls = 0;
	return {
		spawnOnce: async () => results[calls++] ?? ok,
		calls: () => calls,
	};
}

describe("retryNeverStarted", () => {
	const instant = () => 0;

	test("returns the run that started after an early crash", async () => {
		const s = scripted([crash, ok]);
		assert.deepStrictEqual(await retryNeverStarted(s.spawnOnce, instant), ok);
		assert.strictEqual(s.calls(), 2);
	});

	test("gives up after the attempt limit and returns the crash", async () => {
		const s = scripted(Array(START_ATTEMPTS + 2).fill(crash));
		assert.deepStrictEqual(
			await retryNeverStarted(s.spawnOnce, instant),
			crash,
		);
		assert.strictEqual(s.calls(), START_ATTEMPTS);
	});

	test("does not run again after an ordinary failure", async () => {
		const failed = { ...crash, status: 1, stderr: "boom" };
		const s = scripted([failed, ok]);
		assert.deepStrictEqual(
			await retryNeverStarted(s.spawnOnce, instant),
			failed,
		);
		assert.strictEqual(s.calls(), 1);
	});

	test("does not replay a crash after the start-up window", async () => {
		let t = 0;
		const slow = () => {
			t += START_CRASH_WINDOW_MS;
			return t;
		};
		const s = scripted([crash, ok]);
		assert.deepStrictEqual(await retryNeverStarted(s.spawnOnce, slow), crash);
		assert.strictEqual(s.calls(), 1);
	});
});
