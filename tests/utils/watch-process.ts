/**
 * Shared helper for spawning the `c8ctl watch` CLI as a subprocess in
 * integration tests.
 *
 * Centralises:
 * - process spawn with combined stdout/stderr capture
 * - signalled shutdown (SIGINT / SIGTERM)
 * - guaranteed cleanup (SIGKILL fallback) so a failed assertion never
 *   leaks a watcher process and hangs the test runner
 *
 * Used by both `tests/integration/watch.test.ts` (deploy behaviours) and
 * `tests/integration/watch-lifecycle.test.ts` (lifecycle guards). Keeping
 * one helper avoids drift between the two surfaces.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { makeTestEnv } from "./mocks.ts";
import { pollUntil } from "./polling.ts";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const CLI = join(PROJECT_ROOT, "src", "index.ts");

/** Default upper bound for waiting on process exit after a signal. */
export const DEFAULT_EXIT_TIMEOUT_MS = 5_000;

/** How long a replacing save keeps retrying while Windows holds the target. */
const REPLACE_SAVE_BUDGET_MS = 5_000;

/**
 * Save `target` the way editors do: write a temp file, then rename it over
 * the target. On Windows a rename onto a file fails (EPERM, EBUSY, EACCES)
 * while another process has the file open: the running watcher stats and
 * reads watched files every second, and antivirus scans new files. Editors
 * retry this rename, so the save does too, within a bounded budget, and
 * fails with the cause instead of a raw EPERM when the file stays held
 * (#1096). On other platforms the first error is thrown as is.
 */
export function replaceFileAtomically(
	target: string,
	content: string,
	temp = `${target}.tmp`,
): void {
	writeFileSync(temp, content);
	const deadline = Date.now() + REPLACE_SAVE_BUDGET_MS;
	for (let attempt = 1; ; attempt++) {
		try {
			renameSync(temp, target);
			return;
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? String(error.code) : "";
			const held =
				process.platform === "win32" &&
				(code === "EPERM" || code === "EBUSY" || code === "EACCES");
			if (!held) throw error;
			if (Date.now() >= deadline) {
				throw new Error(
					`Could not replace ${target}: still held by another process after ${attempt} attempts in ${REPLACE_SAVE_BUDGET_MS} ms (${code}).`,
					{ cause: error },
				);
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
		}
	}
}

/** The watch tests' own safety net for one file event to be processed. */
const FILE_EVENT_SAFETY_NET_MS = 15_000;

/**
 * Prove the OS delivers recursive directory events before any watch test
 * runs. The watch tests' readiness signals pass through the stat poll on
 * camunda.json, which works without file-system events. When the OS
 * stops delivering them in time (seen with a saturated macOS `fseventsd`,
 * which delayed every event by about a minute), each test would instead
 * time out with an empty deployment list and look like a product defect.
 * This fails once with the actual cause.
 */
async function assertFileEventsDelivered(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-watch-probe-"));
	mkdirSync(join(dir, "sub"));
	let delivered = false;
	const watcher = watch(dir, { recursive: true }, (_event, filename) => {
		if (filename?.endsWith("probe.txt")) delivered = true;
	});
	try {
		// Rewrite on every attempt: FSEvents may not report a change made
		// right after the watch is armed. A failed write ends the probe with
		// its own error, not an event-delivery diagnostic.
		let attempt = 0;
		let writeError: unknown;
		const ok = await pollUntil(
			async () => {
				if (delivered) return true;
				try {
					writeFileSync(join(dir, "sub", "probe.txt"), String(attempt++));
				} catch (error) {
					writeError = error;
					return true;
				}
				return false;
			},
			FILE_EVENT_SAFETY_NET_MS,
			100,
		);
		if (writeError) throw writeError;
		if (!ok) {
			throw new Error(
				`The OS delivered no file-system event for ${dir} within ${FILE_EVENT_SAFETY_NET_MS} ms, so every watch test would time out. This is the test machine, not c8ctl: on macOS, check whether fseventsd is saturated (high CPU) and restart it (sudo killall fseventsd).`,
			);
		}
	} finally {
		watcher.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	}
}

await assertFileEventsDelivered();

export interface StartWatchOptions {
	/** Directory the watcher should observe. */
	watchDir: string;
	/** Profile/data directory passed via `C8CTL_DATA_DIR`. */
	dataDir: string;
	/** Extra CLI args inserted between `watch` and `<watchDir>`. */
	extraArgs?: string[];
	/**
	 * Working directory of the watcher. Defaults to the repository root.
	 * Tests that pass a relative `watchDir` set it so the path resolves
	 * against it.
	 */
	cwd?: string;
	/**
	 * Extra environment variables to merge into the spawn env (after
	 * `makeTestEnv`). Used by tests that need to point the SDK at a mock
	 * server via `CAMUNDA_BASE_URL`.
	 */
	env?: Record<string, string>;
	/** Extra Node.js flags placed before the CLI entry (e.g. `--import`). */
	nodeArgs?: string[];
}

export interface WatchProcess {
	readonly child: ChildProcessByStdio<null, Readable, Readable>;
	/** Combined stdout+stderr captured so far. */
	getOutput: () => string;
	/**
	 * Wait for the child to exit, returning its exit code, or `null` if it
	 * had to be SIGKILLed after `timeoutMs`.
	 */
	waitForExit: (timeoutMs?: number) => Promise<number | null>;
	/**
	 * Always-safe cleanup: if the child is still alive, SIGKILL it and
	 * wait for exit. Designed for use in `finally` blocks so a failed
	 * assertion can never leak a watcher process.
	 */
	cleanup: (timeoutMs?: number) => Promise<void>;
	/**
	 * Compatibility helper for the existing deploy-behaviour tests:
	 * SIGTERM the child, then wait briefly for graceful shutdown before
	 * the surrounding `finally` block tears the temp dir down.
	 */
	kill: () => Promise<void>;
}

/**
 * Spawn `node --experimental-strip-types src/index.ts watch [extra] <dir>`
 * and return handles for output, exit, and guaranteed cleanup.
 */
export function startWatchProcess(options: StartWatchOptions): WatchProcess {
	const {
		watchDir,
		dataDir,
		extraArgs = [],
		cwd = PROJECT_ROOT,
		env: extraEnv = {},
		nodeArgs = [],
	} = options;

	const child = spawn(
		"node",
		[
			"--experimental-strip-types",
			...nodeArgs,
			CLI,
			"watch",
			...extraArgs,
			watchDir,
		],
		{
			cwd,
			env: { ...makeTestEnv({ C8CTL_DATA_DIR: dataDir }), ...extraEnv },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	let output = "";
	child.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});

	const isAlive = () => child.exitCode === null && child.signalCode === null;

	const waitForExit = (
		timeoutMs: number = DEFAULT_EXIT_TIMEOUT_MS,
	): Promise<number | null> =>
		new Promise<number | null>((resolveExit) => {
			if (!isAlive()) {
				resolveExit(child.exitCode);
				return;
			}
			const timer = setTimeout(() => {
				if (isAlive()) {
					child.kill("SIGKILL");
				}
				resolveExit(null);
			}, timeoutMs);
			// Wait for `close` (not `exit`) so stdio streams are fully drained
			// before callers assert on captured output. `exit` can fire before
			// fast failures finish flushing their final line.
			child.once("close", (code) => {
				clearTimeout(timer);
				resolveExit(code);
			});
		});

	const cleanup = async (
		timeoutMs: number = DEFAULT_EXIT_TIMEOUT_MS,
	): Promise<void> => {
		if (!isAlive()) return;
		child.kill("SIGKILL");
		await waitForExit(timeoutMs);
	};

	const kill = async (): Promise<void> => {
		if (isAlive()) {
			child.kill("SIGTERM");
		}
		// Give a moment for graceful shutdown.
		await new Promise<void>((r) => setTimeout(r, 500));
	};

	return {
		child,
		getOutput: () => output,
		waitForExit,
		cleanup,
		kill,
	};
}
