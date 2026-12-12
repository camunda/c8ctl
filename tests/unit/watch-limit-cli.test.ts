/**
 * `c8 watch` on a system watcher limit (ENOSPC, EMFILE, ENFILE): the
 * command fails with a hint instead of retrying, both when the limit is
 * hit while arming and when a retry after a bad entry hits it. Recursive
 * `fs.watch` is simulated by a preload, so this runs on every platform.
 */

import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_CLI_TIMEOUT } from "../utils/cli.ts";
import {
	startWatchProcess,
	type WatchProcess,
} from "../utils/watch-process.ts";

const PRELOAD = pathToFileURL(
	resolve(import.meta.dirname, "..", "utils", "watch-limit-preload.ts"),
).href;

const HINTS: Record<string, RegExp> = {
	ENOSPC: /fs\.inotify\.max_user_watches/,
	EMFILE: /ulimit -n \d+/,
	ENFILE: /system has too many open files/,
};

describe("watch fails on a system watcher limit", () => {
	let dir: string;
	let watcher: WatchProcess | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "c8ctl-watch-limit-"));
	});

	afterEach(async () => {
		await watcher?.cleanup();
		watcher = undefined;
		rmSync(dir, { recursive: true, force: true });
	});

	const run = async (code: string, entryErrors: number, where = "") => {
		const watchDir = join(dir, "w");
		mkdirSync(watchDir);
		// A folder for the per-folder tree watch (Linux) to fail on.
		mkdirSync(join(watchDir, "sub"));
		writeFileSync(join(watchDir, "a.bpmn"), "<definitions/>");
		const w = startWatchProcess({
			watchDir,
			dataDir: dir,
			env: { C8CTL_TEST_WATCH_LIMIT: `${code}|${entryErrors}|${where}` },
			nodeArgs: ["--import", PRELOAD],
		});
		watcher = w;
		const exit = await w.waitForExit(DEFAULT_CLI_TIMEOUT);
		return { exit, output: w.getOutput() };
	};

	for (const code of ["ENOSPC", "EMFILE", "ENFILE"]) {
		test(`${code} while arming exits 1 with a hint and does not retry`, async () => {
			const { exit, output } = await run(code, 0);
			assert.strictEqual(exit, 1, output);
			assert.match(output, HINTS[code]);
			assert.doesNotMatch(output, /Retrying until it is fixed/);
			assert.doesNotMatch(output, /Watching for changes/);
		});

		test(`${code} on the watched path itself exits 1 with a hint`, async () => {
			const { exit, output } = await run(code, 0, "root");
			assert.strictEqual(exit, 1, output);
			assert.match(output, HINTS[code]);
			assert.doesNotMatch(output, /Retrying until it is fixed/);
		});

		test(`${code} on a retry after a bad entry exits 1 through the command's error handling`, async () => {
			const { exit, output } = await run(code, 1);
			assert.strictEqual(exit, 1, output);
			assert.match(output, /Retrying until it is fixed/);
			assert.match(output, HINTS[code]);
			// Not an uncaught exception escaping the retry timer.
			assert.doesNotMatch(output, /\n\s+at /);
			assert.doesNotMatch(output, /node:internal/);
		});

		test(`${code} when re-arming a single-file watch after a rename exits 1 with a hint`, async () => {
			const file = join(dir, "a.bpmn");
			writeFileSync(file, "<definitions/>");
			const w = startWatchProcess({
				watchDir: file,
				dataDir: dir,
				env: { C8CTL_TEST_WATCH_LIMIT: `${code}|0|rearm` },
				nodeArgs: ["--import", PRELOAD],
			});
			watcher = w;
			const deadline = Date.now() + DEFAULT_CLI_TIMEOUT;
			while (!/Watching for changes/.test(w.getOutput())) {
				assert.ok(Date.now() < deadline, w.getOutput());
				await new Promise((r) => setTimeout(r, 50));
			}
			// Save by replacing the file: the watch reports a rename and re-arms.
			const tmp = join(dir, "a.bpmn.tmp");
			writeFileSync(tmp, "<definitions id='x'/>");
			// Windows can refuse to replace a file another process holds
			// open (the watcher, an antivirus scan) with a transient EPERM or
			// EBUSY; retry until the replace lands.
			for (;;) {
				try {
					renameSync(tmp, file);
					break;
				} catch (error) {
					const errCode =
						error instanceof Error && "code" in error ? error.code : undefined;
					if (
						(errCode !== "EPERM" && errCode !== "EBUSY") ||
						Date.now() >= deadline
					) {
						throw error;
					}
					await new Promise((r) => setTimeout(r, 50));
				}
			}
			const exit = await w.waitForExit(DEFAULT_CLI_TIMEOUT);
			const output = w.getOutput();
			assert.strictEqual(exit, 1, output);
			assert.match(output, HINTS[code]);
			assert.doesNotMatch(output, /\n\s+at /);
		});
	}
});
