/**
 * Test preload: a per-file timeout for the unit suite (#1426).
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
 * is set there by `node --test`), never in the runner's own process, and is
 * `unref`'d, so it never keeps a finished file alive.
 */

import { relative } from "node:path";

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

const timeoutMs = fileTimeoutMs(process.env.C8CTL_TEST_FILE_TIMEOUT_MS);
if (process.env.NODE_TEST_CONTEXT !== undefined && timeoutMs > 0) {
	const path = process.argv[1];
	const rel = path ? relative(process.cwd(), path) : "";
	const file = !path ? "<unknown file>" : rel.startsWith("..") ? path : rel;
	setTimeout(() => {
		process.stderr.write(
			`\nTest file ${file} did not finish within ${timeoutMs / 1000} s ` +
				"(C8CTL_TEST_FILE_TIMEOUT_MS); stopping it.\n",
		);
		process.exit(1);
	}, timeoutMs).unref();
}
