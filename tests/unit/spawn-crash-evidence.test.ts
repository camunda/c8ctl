/**
 * Evidence for CLI children that crash (#1394, #1659): an abnormal death
 * names its signal, exit status and elapsed time next to the full stderr,
 * and every retried start-up crash is recorded.
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	abnormalExitNote,
	asyncSpawn,
	describeExit,
	diedAbnormally,
	recordRetriedStartCrash,
	retryNeverStarted,
	type SpawnResult,
	START_ATTEMPTS,
	WINDOWS_NATIVE_START_CRASH,
} from "../utils/spawn.ts";

const base = { stdout: "", stderr: "", timedOut: false };
const crash: SpawnResult = {
	...base,
	status: WINDOWS_NATIVE_START_CRASH,
	signal: null,
};

describe("diedAbnormally", () => {
	test("a signal or a native crash status is abnormal", () => {
		assert.ok(diedAbnormally({ ...base, status: null, signal: "SIGKILL" }));
		assert.ok(diedAbnormally(crash));
		assert.ok(diedAbnormally({ ...base, status: 0xc0000005, signal: null }));
	});

	test("ordinary exits and the helper's own timeout are not", () => {
		assert.ok(!diedAbnormally({ ...base, status: 0, signal: null }));
		assert.ok(!diedAbnormally({ ...base, status: 1, signal: null }));
		assert.ok(
			!diedAbnormally({
				...base,
				status: null,
				signal: "SIGTERM",
				timedOut: true,
			}),
		);
	});
});

test("the abnormal-exit note names signal, status and elapsed time", () => {
	const note = abnormalExitNote(crash, 251.4, "node cli.js");
	assert.match(note, /signal=null/);
	assert.match(note, /status=3221225622 \(0xC0000096\)/);
	assert.match(note, /elapsed=251 ms/);
	assert.match(note, /node cli\.js/);
});

test("describeExit names signal, status, timeout and the full stderr", () => {
	const text = describeExit({
		...base,
		stderr: "line 1\nline 2",
		status: null,
		signal: "SIGKILL",
	});
	assert.match(text, /signal=SIGKILL status=null timedOut=false/);
	assert.match(text, /line 1\nline 2$/);
});

test("a signalled child's stderr ends with the abnormal-exit note", {
	skip: process.platform === "win32" && "POSIX signals",
}, async () => {
	const result = await asyncSpawn(process.execPath, [
		"-e",
		"process.stderr.write('before'); process.kill(process.pid, 'SIGKILL')",
	]);
	assert.strictEqual(result.status, null);
	assert.strictEqual(result.signal, "SIGKILL");
	assert.match(
		result.stderr,
		/^before\n\[spawn helper\] child died abnormally: signal=SIGKILL status=null elapsed=\d+ ms/,
	);
});

test("an ordinary failure's stderr is left unchanged", async () => {
	const result = await asyncSpawn(process.execPath, [
		"-e",
		"process.stderr.write('boom'); process.exit(1)",
	]);
	assert.strictEqual(result.status, 1);
	assert.strictEqual(result.stderr, "boom");
});

test("retryNeverStarted reports each retried crash and keeps the retry", async () => {
	const seen: number[] = [];
	const result = await retryNeverStarted(
		async () => crash,
		() => 0,
		(_r, _ms, attempt) => seen.push(attempt),
	);
	assert.strictEqual(result, crash);
	assert.deepStrictEqual(
		seen,
		Array.from({ length: START_ATTEMPTS - 1 }, (_, i) => i + 1),
	);
});

test("a retried start-up crash is appended to start-crashes.jsonl", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-crash-"));
	const previous = process.env.C8CTL_CRASH_DIAGNOSTICS_DIR;
	process.env.C8CTL_CRASH_DIAGNOSTICS_DIR = dir;
	t.mock.method(process.stderr, "write", () => true);
	try {
		recordRetriedStartCrash(crash, 240, 1, "node cli.js");
		recordRetriedStartCrash(crash, 260, 2, "node cli.js");
		const lines = readFileSync(join(dir, "start-crashes.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepStrictEqual(
			lines.map((l) => [l.attempt, l.status, l.elapsedMs, l.command]),
			[
				[1, "3221225622 (0xC0000096)", 240, "node cli.js"],
				[2, "3221225622 (0xC0000096)", 260, "node cli.js"],
			],
		);
	} finally {
		if (previous === undefined) delete process.env.C8CTL_CRASH_DIAGNOSTICS_DIR;
		else process.env.C8CTL_CRASH_DIAGNOSTICS_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
