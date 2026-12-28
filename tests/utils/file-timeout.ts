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

/** The largest delay setTimeout accepts; a larger one fires at once. */
export const MAX_FILE_TIMEOUT_MS = 2_147_483_647;

export function fileTimeoutMs(value: string | undefined): number {
	if (value === undefined || value.trim() === "")
		return DEFAULT_FILE_TIMEOUT_MS;
	const ms = Number(value);
	if (!Number.isInteger(ms) || ms < 0) {
		throw new Error(
			`C8CTL_TEST_FILE_TIMEOUT_MS must be a whole number of milliseconds (0 = off), got "${value}"`,
		);
	}
	if (ms > MAX_FILE_TIMEOUT_MS) {
		throw new Error(
			`C8CTL_TEST_FILE_TIMEOUT_MS must be at most ${MAX_FILE_TIMEOUT_MS} ms (setTimeout's limit), got "${value}"`,
		);
	}
	return ms;
}

// The watchdog kills the file's whole process tree, not only the file: a
// subprocess the file started (a server, a hung CLI run) would otherwise
// outlive it, because SIGKILL skips the file's cleanup hooks.
const WATCHDOG = `
const { workerData } = require("node:worker_threads");
const { writeSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
// macOS ps is setuid root, and a sandbox profile (sandbox-exec, as agent
// sandboxes use) refuses to run setuid programs. pgrep is not setuid, so
// the tree is walked with pgrep -P when ps cannot run.
function descendantsViaPgrep(root) {
	const found = [];
	const queue = [root];
	while (queue.length > 0) {
		const parent = queue.shift();
		let out = "";
		try {
			out = execFileSync("pgrep", ["-P", String(parent)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		} catch (error) {
			// pgrep exits 1 when nothing matches; anything else is a failure.
			if (error && error.status === 1) continue;
			throw error;
		}
		for (const pid of out.split(/\\s+/).filter(Boolean).map(Number)) {
			if (pid === root || found.includes(pid)) continue;
			found.push(pid);
			queue.push(pid);
		}
	}
	return found;
}
function descendants(root) {
	let out;
	try {
		out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return descendantsViaPgrep(root);
	}
	const children = new Map();
	for (const line of out.split("\\n")) {
		const [pid, ppid] = line.trim().split(/\\s+/).map(Number);
		if (!pid || !Number.isInteger(ppid)) continue;
		if (!children.has(ppid)) children.set(ppid, []);
		children.get(ppid).push(pid);
	}
	const found = [];
	const queue = [root];
	while (queue.length > 0) {
		for (const child of children.get(queue.shift()) ?? []) {
			if (child === root || found.includes(child)) continue;
			found.push(child);
			queue.push(child);
		}
	}
	return found;
}
setTimeout(() => {
	try { writeSync(2, workerData.message); } catch {}
	if (process.platform === "win32") {
		try {
			execFileSync("taskkill", ["/T", "/F", "/PID", String(process.pid)], { stdio: "ignore" });
		} catch {}
	} else {
		try {
			for (const pid of descendants(process.pid)) {
				try { process.kill(pid, "SIGKILL"); } catch {}
			}
		} catch {}
	}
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
