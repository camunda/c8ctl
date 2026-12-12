/**
 * `fs.watch` may call its listener with `filename: null`. Such events
 * used to be dropped; the watcher now re-checks its candidate files, so a
 * change is still detected while .c8ignore rules keep applying.
 *
 * All timeouts are safety nets for a hung process, not correctness signals.
 */

import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

const NAMELESS_WATCH = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "nameless-watch-events.mjs"),
).href;

let testDir: string;

beforeEach(() => {
	testDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-nameless-"));
});

afterEach(() => {
	rmSync(testDir, { recursive: true, force: true });
});

async function changeIsDetected(
	watchFile: boolean,
	noisy = false,
): Promise<string> {
	const dir = join(testDir, "w");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".c8ignore"), "ignored.bpmn\n");
	const file = join(dir, "x.bpmn");
	const ignored = join(dir, "ignored.bpmn");
	writeFileSync(file, "<bpmn v='1'/>");
	writeFileSync(ignored, "<bpmn v='1'/>");

	const watch = startWatchProcess({
		watchDir: watchFile ? file : dir,
		dataDir: join(testDir, ".c8ctl-data"),
		extraArgs: ["--force"],
		nodeArgs: ["--import", NAMELESS_WATCH],
		// Polling would also report the change (with a filename): turn it
		// off so only the nameless native events can detect it.
		env: { C8CTL_WATCH_NO_RECONCILE: "1" },
	});
	let noise: ReturnType<typeof setInterval> | undefined;
	try {
		const ready = await pollUntil(
			async () => watch.getOutput().includes("Watching for changes"),
			15000,
			10,
		);
		assert.ok(ready, `Watcher never reached readiness:\n${watch.getOutput()}`);
		if (noisy) {
			let n = 0;
			noise = setInterval(() => {
				writeFileSync(join(dir, "noise.log"), String(n++));
			}, 50);
		}
		writeFileSync(ignored, "<bpmn v='2'/>");
		writeFileSync(file, "<bpmn v='2'/>");
		const detected = await pollUntil(
			async () => watch.getOutput().includes("Change detected: x.bpmn"),
			15000,
			50,
		);
		assert.ok(detected, `Change was not detected:\n${watch.getOutput()}`);
		return watch.getOutput();
	} finally {
		if (noise) clearInterval(noise);
		await watch.cleanup();
	}
}

describe("watch: events without a filename", () => {
	test("folder mode detects the change and honours .c8ignore", async () => {
		const output = await changeIsDetected(false);
		assert.ok(
			!output.includes("ignored.bpmn"),
			`An ignored file was reported:\n${output}`,
		);
	});

	test("frequent unrelated writes do not postpone a real change", async () => {
		await changeIsDetected(false, true);
	});

	test("single-file mode detects the change", async () => {
		await changeIsDetected(true);
	});

	test("folder mode detects a change in a nested folder", async () => {
		const dir = join(testDir, "w");
		mkdirSync(join(dir, "sub", "deep"), { recursive: true });
		const file = join(dir, "sub", "deep", "n.bpmn");
		writeFileSync(file, "<bpmn v='1'/>");
		const output = await detect(dir, [], "n.bpmn", () => {
			writeFileSync(file, "<bpmn v='2'/>");
		});
		assert.ok(output.includes("n.bpmn"));
	});

	test("descriptor mode detects a newly created matching file", async () => {
		const dir = join(testDir, "p");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			JSON.stringify({ deployResources: ["src/**/*.bpmn"] }),
		);
		writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
		await detect(dir, ["--project"], "src/new.bpmn", () => {
			writeFileSync(join(dir, "src", "new.bpmn"), "<bpmn/>");
		});
	});

	test("project mode keeps a resource replaced by a folder as a deletion", async () => {
		const dir = join(testDir, "d");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "camunda.json"), "{}");
		writeFileSync(join(dir, "a.bpmn"), "<bpmn/>");
		writeFileSync(join(dir, "x.bpmn"), "<bpmn/>");
		await detect(dir, ["--project"], "x.bpmn", () => {
			rmSync(join(dir, "x.bpmn"));
			mkdirSync(join(dir, "x.bpmn"));
		});
	});

	test("descriptor mode reports an unreadable new matching path", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const dir = join(testDir, "u");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			JSON.stringify({ deployResources: ["src/**/*.bpmn"] }),
		);
		writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--force", "--project"],
			nodeArgs: ["--import", NAMELESS_WATCH],
			env: { C8CTL_WATCH_NO_RECONCILE: "1" },
		});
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
			symlinkSync(join(dir, "missing"), join(dir, "src", "new.bpmn"));
			const reported = await pollUntil(
				async () => watch.getOutput().includes("Invalid resource selection"),
				15000,
				50,
			);
			assert.ok(reported, `Failure was not reported:\n${watch.getOutput()}`);
		} finally {
			await watch.cleanup();
		}
	});
});

async function detect(
	watchDir: string,
	extraArgs: string[],
	expected: string,
	change: () => void,
): Promise<string> {
	const watch = startWatchProcess({
		watchDir,
		dataDir: join(testDir, ".c8ctl-data"),
		extraArgs: ["--force", ...extraArgs],
		nodeArgs: ["--import", NAMELESS_WATCH],
		env: { C8CTL_WATCH_NO_RECONCILE: "1" },
	});
	try {
		const ready = await pollUntil(
			async () => watch.getOutput().includes("Watching for changes"),
			15000,
			10,
		);
		assert.ok(ready, `Watcher never reached readiness:\n${watch.getOutput()}`);
		change();
		const detected = await pollUntil(
			async () =>
				/Change detected: [^\n]*/
					.exec(watch.getOutput())?.[0]
					.includes(expected) ?? false,
			15000,
			50,
		);
		assert.ok(detected, `Change was not detected:\n${watch.getOutput()}`);
		return watch.getOutput();
	} finally {
		await watch.cleanup();
	}
}
