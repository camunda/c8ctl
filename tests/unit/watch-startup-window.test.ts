/**
 * Class-scoped guard: the "Watching for changes" banner is a readiness signal. A change made
 * at any time after it — including immediately after, while a watch
 * backend such as macOS FSEvents may still be starting its event stream —
 * must be detected in extension mode, project mode and project mode with
 * a `deployResources` selection.
 *
 * Each mode is exercised several times in one test so the startup window
 * is actually hit. All timeouts here are safety nets for a hung process,
 * not correctness signals: the assertion is that the change is reported.
 */

import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

const RUNS = 5;

/**
 * Simulates a watch backend that delivers no native events (FSEvents not
 * started yet), so only the startup reconciliation can report a change.
 */
const SLOW_WATCH_START = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "slow-watch-start.mjs"),
).href;

let testDir: string;

beforeEach(() => {
	testDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-startup-"));
});

afterEach(() => {
	rmSync(testDir, { recursive: true, force: true });
});

async function changeRightAfterBanner(
	run: number,
	extraArgs: string[],
	setup: (dir: string) => void,
	nodeArgs: string[] = [],
): Promise<void> {
	const dir = join(testDir, `run-${run}`);
	mkdirSync(dir, { recursive: true });
	setup(dir);
	const file = join(dir, "startup.bpmn");
	writeFileSync(file, "<bpmn/>");

	const watch = startWatchProcess({
		watchDir: dir,
		dataDir: join(testDir, ".c8ctl-data"),
		extraArgs,
		nodeArgs,
	});
	try {
		// Safety-net timeout: readiness is the banner itself.
		const ready = await pollUntil(
			async () => watch.getOutput().includes("Watching for changes"),
			15000,
			10,
		);
		assert.ok(ready, `Watcher never reached readiness:\n${watch.getOutput()}`);

		// Change the file immediately after the banner.
		writeFileSync(file, `<bpmn-updated run="${run}"/>`);

		// Safety-net timeout: the change must be reported, however long it takes.
		const reported = await pollUntil(
			async () => watch.getOutput().includes("Change detected: startup.bpmn"),
			15000,
			50,
		);
		assert.ok(
			reported,
			`Run ${run}: change made right after the banner was lost:\n${watch.getOutput()}`,
		);
	} finally {
		await watch.cleanup();
	}
}

describe("watch: a change right after the readiness banner is never lost", () => {
	test("extension mode", async () => {
		for (let run = 0; run < RUNS; run++) {
			await changeRightAfterBanner(run, [], () => {});
		}
	});

	test("project mode", async () => {
		for (let run = 0; run < RUNS; run++) {
			await changeRightAfterBanner(run, ["--project"], (dir) => {
				writeFileSync(join(dir, "camunda.json"), "{}\n");
			});
		}
	});

	for (const [mode, args, setup] of [
		["extension mode", [], () => {}],
		[
			"project mode",
			["--project"],
			(dir: string) => writeFileSync(join(dir, "camunda.json"), "{}\n"),
		],
		[
			"project mode with deployResources",
			["--project"],
			(dir: string) =>
				writeFileSync(
					join(dir, "camunda.json"),
					'{"deployResources":["*.bpmn"]}\n',
				),
		],
	] as const) {
		test(`${mode}, watch backend that delivers no native events (missed-event path)`, async () => {
			await changeRightAfterBanner(0, [...args], setup, [
				"--import",
				SLOW_WATCH_START,
			]);
		});
	}
});
