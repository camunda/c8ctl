/**
 * `c8 watch` respects .c8ignore. Kept apart from c8ignore.test.ts (#1646):
 * importing watch-process.ts runs a file-event probe that fails the whole file
 * when the host delivers no FS events in time, which used to take the 36
 * deploy and ignore-module tests down with these two.
 */

import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

describe(".c8ignore", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "c8ctl-c8ignore-watch-test-"));
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true, maxRetries: 3 });
	});

	describe("watch mode respects .c8ignore", () => {
		/**
		 * Start `c8 watch`, wait for its readiness banner, touch the ignored
		 * file and then the visible one, and return the output once the visible
		 * change has been reported. The visible file is the positive control:
		 * debounce timers fire in write order, so by the time it is reported a
		 * change to the ignored file would already have been. The deadlines are
		 * safety nets, not correctness signals.
		 *
		 * `cleanup()` awaits the watcher's exit before returning. On Windows the
		 * watcher otherwise still holds `testDir` (cwd and directory watch) when
		 * `afterEach` removes it, which fails with EBUSY.
		 */
		async function watchIgnoredThenVisible({
			cwd,
			watchArg,
			ignoredFile,
			visibleFile,
		}: {
			cwd: string;
			watchArg: string;
			ignoredFile: string;
			visibleFile: string;
		}): Promise<string> {
			const watch = startWatchProcess({
				watchDir: watchArg,
				dataDir: join(testDir, ".c8ctl-data"),
				cwd,
			});
			try {
				const ready = await pollUntil(
					async () => watch.getOutput().includes("Watching for changes"),
					DEFAULT_CLI_TIMEOUT,
					100,
				);
				assert.ok(
					ready,
					`Watcher never reached readiness:\n${watch.getOutput()}`,
				);

				writeFileSync(ignoredFile, "<ignored-update/>");
				writeFileSync(visibleFile, "<visible-update/>");

				const reported = await pollUntil(
					async () =>
						watch
							.getOutput()
							.includes(`Change detected: ${basename(visibleFile)}`),
					DEFAULT_CLI_TIMEOUT,
					100,
				);
				assert.ok(
					reported,
					`Watcher never reported the visible file change:\n${watch.getOutput()}`,
				);
				return watch.getOutput();
			} finally {
				await watch.cleanup();
			}
		}

		test("ignored file change does not trigger deploy", async () => {
			writeFileSync(join(testDir, ".c8ignore"), "ignored/\n");
			mkdirSync(join(testDir, "ignored"), { recursive: true });
			writeFileSync(join(testDir, "ignored", "hidden.bpmn"), "<bpmn/>");
			writeFileSync(join(testDir, "visible.bpmn"), "<bpmn/>");

			const output = await watchIgnoredThenVisible({
				cwd: testDir,
				watchArg: ".",
				ignoredFile: join(testDir, "ignored", "hidden.bpmn"),
				visibleFile: join(testDir, "visible.bpmn"),
			});

			assert.ok(
				!output.includes("Change detected: hidden.bpmn"),
				`Watch should not detect changes in ignored directories, but got:\n${output}`,
			);
		});

		test("watch target dir picks up .c8ignore from that dir", async () => {
			// Watch from a parent directory, targeting a subdirectory that has .c8ignore
			const projectDir = join(testDir, "project");
			mkdirSync(projectDir, { recursive: true });
			writeFileSync(join(projectDir, ".c8ignore"), "ignored/\n");
			mkdirSync(join(projectDir, "ignored"), { recursive: true });
			writeFileSync(join(projectDir, "ignored", "hidden.bpmn"), "<bpmn/>");
			writeFileSync(join(projectDir, "visible.bpmn"), "<bpmn/>");

			const output = await watchIgnoredThenVisible({
				cwd: testDir,
				watchArg: "./project/",
				ignoredFile: join(projectDir, "ignored", "hidden.bpmn"),
				visibleFile: join(projectDir, "visible.bpmn"),
			});

			// .c8ignore from project/ dir should be picked up even though
			// watch was started from the parent (testDir)
			assert.ok(
				!output.includes("Change detected: hidden.bpmn"),
				`Watch should pick up .c8ignore from target dir, but got:\n${output}`,
			);
		});
	});
});
