/**
 * Class-scoped guard: every
 * save of a watched resource is detected, however the editor writes it.
 * vim and JetBrains save by replacing the file (temp file + rename). On
 * Linux with Node 22 the native watch then stops reporting that file, so
 * later saves were silently lost once the startup poll had ended.
 *
 * Each case waits past the startup window, replaces the file, then saves
 * it in place twice. All timeouts are safety nets for a hung process, not
 * correctness signals.
 */

import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { pollUntil } from "../utils/polling.ts";
import {
	replaceFileAtomically,
	startWatchProcess,
} from "../utils/watch-process.ts";

/** A watch backend that delivers no native events at all. */
const NO_EVENTS_WATCH = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "slow-watch-start.mjs"),
).href;

/** Longer than the startup poll window in watch.ts (5 s). */
const PAST_STARTUP_WINDOW_MS = 6000;
/** Safety net for CLI startup when the unit-test suite is under load. */
const WATCH_STARTUP_SAFETY_NET_MS = 30_000;

let testDir: string;

beforeEach(() => {
	testDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-replace-"));
});

afterEach(() => {
	rmSync(testDir, { recursive: true, force: true });
});

const count = (output: string, needle: string): number =>
	output.split(needle).length - 1;

async function savesAfterReplaceAreDetected(options: {
	extraArgs: string[];
	setup?: (dir: string) => void;
	watchFile?: boolean;
	nodeArgs?: string[];
}): Promise<void> {
	const dir = join(testDir, "w");
	mkdirSync(dir, { recursive: true });
	options.setup?.(dir);
	const file = join(dir, "x.bpmn");
	writeFileSync(file, "<bpmn v='1'/>");

	const watch = startWatchProcess({
		watchDir: options.watchFile ? file : dir,
		dataDir: join(testDir, ".c8ctl-data"),
		extraArgs: ["--force", ...options.extraArgs],
		nodeArgs: options.nodeArgs ?? [],
	});
	const needle = "Change detected: x.bpmn";
	const waitForDetections = async (n: number, what: string) => {
		const ok = await pollUntil(
			async () => count(watch.getOutput(), needle) >= n,
			15000,
			50,
		);
		assert.ok(ok, `${what} was not detected:\n${watch.getOutput()}`);
	};
	try {
		const ready = await pollUntil(
			async () => watch.getOutput().includes("Watching for changes"),
			WATCH_STARTUP_SAFETY_NET_MS,
			10,
		);
		assert.ok(ready, `Watcher never reached readiness:\n${watch.getOutput()}`);
		await new Promise((r) => setTimeout(r, PAST_STARTUP_WINDOW_MS));

		// Save by replacing the file.
		replaceFileAtomically(file, "<bpmn v='2'/>");
		await waitForDetections(1, "The replacing save");

		// Later saves in place must still be seen.
		writeFileSync(file, "<bpmn v='3'/>");
		await waitForDetections(2, "The first in-place save after a replace");
		writeFileSync(file, "<bpmn v='4'/>");
		await waitForDetections(3, "The second in-place save after a replace");

		// A second replacing save is seen too.
		replaceFileAtomically(file, "<bpmn v='5'/>");
		await waitForDetections(4, "A second replacing save");
	} finally {
		await watch.cleanup();
	}
}

describe("watch: saves after a save that replaces the file are detected", () => {
	test("folder mode", async () => {
		await savesAfterReplaceAreDetected({ extraArgs: [] });
	});

	test("project mode", async () => {
		await savesAfterReplaceAreDetected({
			extraArgs: ["--project"],
			setup: (dir) => writeFileSync(join(dir, "camunda.json"), "{}\n"),
		});
	});

	test("single-file mode", async () => {
		await savesAfterReplaceAreDetected({ extraArgs: [], watchFile: true });
	});

	test("folder mode, watch backend that delivers no native events", async () => {
		await savesAfterReplaceAreDetected({
			extraArgs: [],
			nodeArgs: ["--import", NO_EVENTS_WATCH],
		});
	});
});

describe("watch: a deleted watched file is reported once and resumed", () => {
	test("single-file mode: delete, wait, recreate", async () => {
		const dir = join(testDir, "w");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "x.bpmn");
		writeFileSync(file, "<bpmn v='1'/>");
		const watch = startWatchProcess({
			watchDir: file,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--force"],
			nodeArgs: [],
		});
		const gone = "no longer exists";
		const deleted = "File deleted, skipping";
		try {
			const ready = await pollUntil(
				async () => watch.getOutput().includes("Watching for changes"),
				WATCH_STARTUP_SAFETY_NET_MS,
				10,
			);
			assert.ok(
				ready,
				`Watcher never reached readiness:\n${watch.getOutput()}`,
			);
			await new Promise((r) => setTimeout(r, PAST_STARTUP_WINDOW_MS));

			rmSync(file);
			const logged = await pollUntil(
				async () =>
					watch.getOutput().includes(gone) ||
					watch.getOutput().includes(deleted),
				15000,
				50,
			);
			assert.ok(logged, `Deletion was not reported:\n${watch.getOutput()}`);
			// Several steady polls (1 s each) while the file is missing.
			await new Promise((r) => setTimeout(r, 3500));
			const out = watch.getOutput();
			// One deletion, one notice: from the poll or the listener.
			assert.strictEqual(count(out, gone) + count(out, deleted), 1, out);
			assert.strictEqual(count(out, "Cannot list"), 0, out);
			assert.strictEqual(count(out, "ENOENT"), 0, out);

			writeFileSync(file, "<bpmn v='2'/>");
			const resumed = await pollUntil(
				async () => count(watch.getOutput(), "Change detected: x.bpmn") >= 1,
				15000,
				50,
			);
			assert.ok(resumed, `Recreated file not detected:\n${watch.getOutput()}`);
		} finally {
			await watch.cleanup();
		}
	});
});

describe("watch: a single-file watch that cannot be re-armed warns once per failure streak", () => {
	test("single-file mode: replaced by a symlink loop, then fixed", {
		skip: process.platform === "win32" ? "symlinks need privileges" : false,
	}, async () => {
		const dir = join(testDir, "w");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "x.bpmn");
		writeFileSync(file, "<bpmn v='1'/>");
		const watch = startWatchProcess({
			watchDir: file,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--force"],
			nodeArgs: [],
		});
		const warning = "Cannot watch";
		try {
			const ready = await pollUntil(
				async () => watch.getOutput().includes("Watching for changes"),
				WATCH_STARTUP_SAFETY_NET_MS,
				10,
			);
			assert.ok(
				ready,
				`Watcher never reached readiness:\n${watch.getOutput()}`,
			);
			await new Promise((r) => setTimeout(r, PAST_STARTUP_WINDOW_MS));

			// Replace the file with a symlink to itself: every re-arm fails.
			const tmp = join(dir, ".x.bpmn.tmp");
			symlinkSync(file, tmp);
			renameSync(tmp, file);
			const warned = await pollUntil(
				async () => watch.getOutput().includes(warning),
				15000,
				50,
			);
			assert.ok(warned, `Failure was not reported:\n${watch.getOutput()}`);
			// Several retries (500 ms apart) while the loop is in place.
			await new Promise((r) => setTimeout(r, 2500));
			assert.strictEqual(
				count(watch.getOutput(), warning),
				1,
				watch.getOutput(),
			);

			// Fixing it re-arms the watch and ends the streak.
			replaceFileAtomically(file, "<bpmn v='2'/>");
			const resumed = await pollUntil(
				async () => watch.getOutput().includes("again"),
				15000,
				50,
			);
			assert.ok(resumed, `Watch did not resume:\n${watch.getOutput()}`);

			// A new streak warns again.
			symlinkSync(file, tmp);
			renameSync(tmp, file);
			const warnedAgain = await pollUntil(
				async () => count(watch.getOutput(), warning) >= 2,
				15000,
				50,
			);
			assert.ok(warnedAgain, `New streak not reported:\n${watch.getOutput()}`);
		} finally {
			await watch.cleanup();
		}
	});
});
