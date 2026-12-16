/**
 * Test preload: a per-file timeout for the unit suite.
 *
 * `node --test --test-timeout` bounds each test, not a file, so a file stuck
 * between tests (an open handle, a wait in a hook, a hung subprocess) can hold
 * the whole run for as long as the host lets it. `scripts/run-unit-tests.ts`
 * passes this module with `--import`; `node --test` re-applies it in every
 * per-file test subprocess, where it arms a timer that ends the process with
 * the file's name once `C8CTL_TEST_FILE_TIMEOUT_MS` passes. The runner then
 * reports that file as failed. `0` turns it off.
 *
 * The timer is armed only in the per-file subprocesses (`NODE_TEST_CONTEXT`
 * is set there by `node --test`), never in the runner's own process. It runs
 * in a worker thread, outside the test's event loop, so a file blocked
 * synchronously (a `spawnSync()` that never returns, a busy loop) is stopped
 * too: the worker writes the message straight to fd 2 and kills the process.
 * The worker is `unref`'d, so it never keeps a finished file alive.
 */

import { relative } from "node:path";
import { Worker } from "node:worker_threads";

export const DEFAULT_FILE_TIMEOUT_MS = 20 * 60_000;

export function fileTimeoutMs(value: string | undefined): number {
	if (value === undefined || value.trim() === "")
		return DEFAULT_FILE_TIMEOUT_MS;
	const ms = Number(value);
	if (!Number.isInteger(ms) || ms < 0) {
		throw new Error(
			`C8CTL_TEST_FILE_TIMEOUT_MS must be a whole number of milliseconds (0 = off), got "${value}"`,
		);
	}
	return ms;
}

const WATCHDOG = `
const { workerData } = require("node:worker_threads");
const { writeSync } = require("node:fs");
setTimeout(() => {
	try { writeSync(2, workerData.message); } catch {}
	process.kill(process.pid, "SIGKILL");
}, workerData.timeoutMs);
`;

const timeoutMs = fileTimeoutMs(process.env.C8CTL_TEST_FILE_TIMEOUT_MS);
if (process.env.NODE_TEST_CONTEXT !== undefined && timeoutMs > 0) {
	const path = process.argv[1];
	const rel = path ? relative(process.cwd(), path) : "";
	const file = !path ? "<unknown file>" : rel.startsWith("..") ? path : rel;
	const message =
		`\nTest file ${file} did not finish within ${timeoutMs / 1000} s ` +
		"(C8CTL_TEST_FILE_TIMEOUT_MS); stopping it.\n";
	new Worker(WATCHDOG, {
		eval: true,
		workerData: { timeoutMs, message },
		stdout: false,
		stderr: false,
	}).unref();
}
