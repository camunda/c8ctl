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
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

/** A watch backend that delivers no native events at all. */
const NO_EVENTS_WATCH = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "slow-watch-start.mjs"),
).href;

/** Longer than the startup poll window in watch.ts (5 s). */
const PAST_STARTUP_WINDOW_MS = 6000;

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
			15000,
			10,
		);
		assert.ok(ready, `Watcher never reached readiness:\n${watch.getOutput()}`);
		await new Promise((r) => setTimeout(r, PAST_STARTUP_WINDOW_MS));

		// Save by replacing the file.
		writeFileSync(`${file}.tmp`, "<bpmn v='2'/>");
		renameSync(`${file}.tmp`, file);
		await waitForDetections(1, "The replacing save");

		// Later saves in place must still be seen.
		writeFileSync(file, "<bpmn v='3'/>");
		await waitForDetections(2, "The first in-place save after a replace");
		writeFileSync(file, "<bpmn v='4'/>");
		await waitForDetections(3, "The second in-place save after a replace");

		// A second replacing save is seen too.
		writeFileSync(`${file}.tmp`, "<bpmn v='5'/>");
		renameSync(`${file}.tmp`, file);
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

describe("watch: a watched file that stays missing", () => {
	test("warns once per failure streak while re-arming the single-file watch", async () => {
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
		const warning = `Cannot watch ${file}`;
		const again = `Watching ${file} again`;
		try {
			const ready = await pollUntil(
				async () => watch.getOutput().includes("Watching for changes"),
				15000,
				10,
			);
			assert.ok(
				ready,
				`Watcher never reached readiness:\n${watch.getOutput()}`,
			);

			for (let streak = 1; streak <= 2; streak++) {
				rmSync(file);
				const warned = await pollUntil(
					async () => count(watch.getOutput(), warning) >= streak,
					15000,
					50,
				);
				assert.ok(warned, `No retry warning:\n${watch.getOutput()}`);
				// Several more retries fail while the file stays missing.
				await new Promise((r) => setTimeout(r, 2000));
				assert.strictEqual(
					count(watch.getOutput(), warning),
					streak,
					`The retry warning repeated within one streak:\n${watch.getOutput()}`,
				);
				writeFileSync(file, `<bpmn v='${streak + 1}'/>`);
				const back = await pollUntil(
					async () => count(watch.getOutput(), again) >= streak,
					15000,
					50,
				);
				assert.ok(back, `The watch was not re-armed:\n${watch.getOutput()}`);
			}
		} finally {
			await watch.cleanup();
		}
	});
});
