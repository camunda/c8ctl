/**
 * `fs.watch` may call its listener with `filename: null`. Such events
 * used to be dropped; the watcher now re-checks its candidate files, so a
 * change is still detected while .c8ignore rules keep applying.
 *
 * All timeouts are safety nets for a hung process, not correctness signals.
 * Every wait has a deadline (`pollUntil`), and each test has an explicit
 * timeout, so a dropped or coalesced native event fails the test instead
 * of hanging CI. The preload also injects nameless events on a timer, so
 * no test depends on the OS delivering a particular `fs.watch` callback.
 */

import assert from "node:assert";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { startMockCluster } from "../utils/deploy-resources.ts";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

const MIXED_WATCH = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "mixed-watch-events.mjs"),
).href;

const NAMELESS_WATCH = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "nameless-watch-events.mjs"),
).href;

/** Upper bound for one test, so a lost event can never hang CI. */
const TEST_TIMEOUT_MS = 90_000;
/** Deadline for one expected watcher output line. */
const EVENT_DEADLINE_MS = 15_000;

let testDir: string;
/** Folders made unreadable by a test, made readable again after it. */
const lockedDirs: string[] = [];
/** Creates an unreadable folder at `dir`. */
function mkdirLocked(dir: string): void {
	lockedDirs.push(dir);
	mkdirSync(dir, { mode: 0o000 });
}

beforeEach(() => {
	testDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-nameless-"));
});

afterEach(() => {
	// An unreadable folder a test created cannot be removed recursively.
	for (const dir of lockedDirs.splice(0)) {
		try {
			chmodSync(dir, 0o755);
		} catch {}
	}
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
	test("folder mode detects the change and honours .c8ignore", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const output = await changeIsDetected(false);
		assert.ok(
			!output.includes("ignored.bpmn"),
			`An ignored file was reported:\n${output}`,
		);
	});

	test("frequent unrelated writes do not postpone a real change", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		await changeIsDetected(false, true);
	});

	test("single-file mode detects the change", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		await changeIsDetected(true);
	});

	test("folder mode detects a change in a nested folder", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const dir = join(testDir, "w");
		mkdirSync(join(dir, "sub", "deep"), { recursive: true });
		const file = join(dir, "sub", "deep", "n.bpmn");
		writeFileSync(file, "<bpmn v='1'/>");
		const output = await detect(dir, [], "n.bpmn", () => {
			writeFileSync(file, "<bpmn v='2'/>");
		});
		assert.ok(output.includes("n.bpmn"));
	});

	test("descriptor mode detects a newly created matching file", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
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

	test("project mode keeps a resource replaced by a folder as a deletion", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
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
		timeout: TEST_TIMEOUT_MS,
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any folder"),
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
			mkdirLocked(join(dir, "src", "locked"));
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
	test("descriptor mode re-deploys a pending change after selection-error recovery", {
		timeout: TEST_TIMEOUT_MS,
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any folder"),
	}, async () => {
		const dir = join(testDir, "r");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			JSON.stringify({ deployResources: ["src/**/*.bpmn"] }),
		);
		writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
		await withWatcher(dir, ["--project"], async (watch) => {
			const locked = join(dir, "src", "locked");
			mkdirLocked(locked);
			const errorAt = await waitForOutput(
				watch,
				/Invalid resource selection/,
				0,
			);
			// Recover: the folder is readable again, and a file in it must
			// still be picked up by a nameless event.
			chmodSync(locked, 0o755);
			writeFileSync(join(locked, "new.bpmn"), "<bpmn/>");
			const recoveredAt = await waitForOutput(
				watch,
				/Change detected: [^\n]*src\/locked\/new\.bpmn/,
				errorAt,
			);
			// A later edit after recovery is still detected.
			writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn v='2'/>");
			await waitForOutput(
				watch,
				/Change detected: [^\n]*src\/a\.bpmn/,
				recoveredAt,
			);
		});
	});

	test("descriptor mode retries a retained edit after the broken path is removed", {
		timeout: TEST_TIMEOUT_MS,
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any folder"),
	}, async () => {
		const dir = join(testDir, "rm");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			JSON.stringify({ deployResources: ["src/**/*.bpmn"] }),
		);
		writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
		await withWatcher(dir, ["--project"], async (watch) => {
			const link = join(dir, "src", "locked");
			mkdirLocked(link);
			writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn v='2'/>");
			const errorAt = await waitForOutput(
				watch,
				/Invalid resource selection/,
				0,
			);
			// Recover by removing the broken path: no stat of a candidate
			// changes, yet the retained edit must be retried.
			rmdirSync(link);
			await waitForOutput(
				watch,
				/Change detected: [^\n]*src\/a\.bpmn/,
				errorAt,
			);
		});
	});

	describe("mixed named and nameless events", () => {
		test("project mode detects a deletion of a file created by a named event", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const dir = join(testDir, "mx");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "camunda.json"), "{}");
			writeFileSync(join(dir, "a.bpmn"), "<bpmn/>");
			const marker = join(testDir, "nameless-on");
			await withMixedWatcher(dir, marker, async (watch) => {
				writeFileSync(join(dir, "b.bpmn"), "<bpmn/>");
				emitNamed(marker, "b.bpmn");
				const createdAt = await waitForOutput(
					watch,
					/Change detected: b\.bpmn/,
					0,
				);
				// From now on, events carry no filename: the deletion is
				// only seen as a nameless event, and b.bpmn is not in the
				// nameless baseline.
				writeFileSync(marker, "");
				rmSync(join(dir, "b.bpmn"));
				await waitForOutput(watch, /Change detected:/, createdAt);
			});
		});

		test("project mode detects a deletion when the nameless diff holds only metadata", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const dir = join(testDir, "mxm");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "camunda.json"), "{}");
			writeFileSync(join(dir, "a.bpmn"), "<bpmn/>");
			const marker = join(testDir, "nameless-on-m");
			await withMixedWatcher(dir, marker, async (watch) => {
				writeFileSync(join(dir, "b.bpmn"), "<bpmn/>");
				emitNamed(marker, "b.bpmn");
				const createdAt = await waitForOutput(
					watch,
					/Change detected: b\.bpmn/,
					0,
				);
				writeFileSync(marker, "");
				rmSync(join(dir, "b.bpmn"));
				writeFileSync(join(dir, "camunda.json"), '{"x":1}');
				await waitForOutput(watch, /Change detected:/, createdAt);
			});
		});

		test("descriptor mode retries a pending edit after a named error and a nameless unreadable-folder removal", {
			timeout: TEST_TIMEOUT_MS,
			skip:
				(process.platform === "win32" && "POSIX permissions only") ||
				(process.getuid?.() === 0 && "root can read any folder"),
		}, async () => {
			const dir = join(testDir, "mxd");
			mkdirSync(join(dir, "src"), { recursive: true });
			writeFileSync(
				join(dir, "camunda.json"),
				JSON.stringify({ deployResources: ["src/**/*.bpmn"] }),
			);
			writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
			const marker = join(testDir, "nameless-on-d");
			await withMixedWatcher(
				dir,
				marker,
				async (watch) => {
					const link = join(dir, "src", "locked");
					// A nameless event records the edit in the stat baseline
					// while the selection still resolves...
					writeFileSync(marker, "");
					writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn v='2'/>");
					await new Promise((r) => setTimeout(r, 50));
					// ...then, within the debounce window, a named event adds
					// an unreadable folder: the resolution fails on the named
					// path and keeps the edit pending (--force).
					// The native event for a new folder arrives as the folder's
					// name, which the watcher treats as nameless: mute it and
					// inject a named event for a file below the folder instead.
					writeFileSync(`${marker}.mute`, "");
					rmSync(marker);
					mkdirLocked(link);
					writeFileSync(`${marker}.emit`, join("src", "locked", "x.bpmn"));
					const errorAt = await waitForOutput(
						watch,
						/Invalid resource selection/,
						0,
					);
					// The removal arrives as a nameless event only, and no
					// candidate's stat changes. No nameless event is injected.
					writeFileSync(marker, "");
					rmSync(`${marker}.mute`);
					rmdirSync(link);
					// Only output after the selection error counts: a deployment
					// that fired before it proves no recovery.
					await waitForOutput(
						watch,
						/Change detected: [^\n]*src\/a\.bpmn/,
						errorAt,
					);
				},
				false,
			);
		});
	});

	test("project mode with --extensions=.json sees a nameless camunda.json change", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const dir = join(testDir, "pj");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "camunda.json"), "{}");
		writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
		// The topology check must report 8.10+ for .json to be watched.
		const mock = await startMockCluster({ gatewayVersion: "8.10.0" });
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--force", "--project", "--extensions=.json"],
			nodeArgs: ["--import", NAMELESS_WATCH],
			env: { C8CTL_WATCH_NO_RECONCILE: "1", CAMUNDA_BASE_URL: mock.baseUrl },
		});
		try {
			await waitForOutput(watch, /Watching for changes/, 0);
			writeFileSync(
				join(dir, "camunda.json"),
				JSON.stringify({ deployResources: ["src/**/*.bpmn"] }),
			);
			await waitForOutput(watch, /Restart `c8 watch --project`/, 0);
		} finally {
			await watch.cleanup();
			await mock.close();
		}
	});

	// The descriptor mode reports a camunda.json change; plain project mode
	// treats camunda.json as metadata only (no signal), so it is checked by
	// the later edit alone.
	for (const [mode, descriptor, metadataSignal] of [
		["descriptor", { deployResources: ["src/**/*.bpmn"] }, /camunda\.json/],
		["project", {}, null],
	] as const) {
		test(`${mode} mode re-deploys a change made after a project metadata change`, {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const dir = join(testDir, `m-${mode}`);
			mkdirSync(join(dir, "src"), { recursive: true });
			writeFileSync(join(dir, "camunda.json"), JSON.stringify(descriptor));
			writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn/>");
			await withWatcher(dir, ["--project"], async (watch) => {
				const startAt = watch.getOutput().length;
				writeFileSync(
					join(dir, "camunda.json"),
					JSON.stringify({ ...descriptor, name: "renamed" }),
				);
				const metaAt = metadataSignal
					? await waitForOutput(watch, metadataSignal, startAt)
					: startAt;
				writeFileSync(join(dir, "src", "a.bpmn"), "<bpmn v='2'/>");
				await waitForOutput(watch, /Change detected: [^\n]*a\.bpmn/, metaAt);
			});
		});
	}
});

/**
 * Deliver `name` once as a named event through the preload's injector, so
 * a test does not depend on the native watcher (macOS FSEvents may start
 * late) reporting a write made right after arming. A native report of the
 * same write is deduplicated by the watcher's content ledger.
 */
function emitNamed(marker: string, name: string): void {
	writeFileSync(`${marker}.emit`, name);
}

/** Run `body` against a watcher whose events are nameless while `marker` exists. */
async function withMixedWatcher(
	watchDir: string,
	marker: string,
	body: (watch: ReturnType<typeof startWatchProcess>) => Promise<void>,
	inject = true,
): Promise<void> {
	const watch = startWatchProcess({
		watchDir,
		dataDir: join(testDir, ".c8ctl-data"),
		extraArgs: ["--force", "--project"],
		nodeArgs: ["--import", MIXED_WATCH],
		env: {
			C8CTL_WATCH_NO_RECONCILE: "1",
			C8CTL_TEST_NAMELESS_MARKER: marker,
			...(inject ? {} : { C8CTL_TEST_NO_INJECT: "1" }),
		},
	});
	try {
		await waitForOutput(watch, /Watching for changes/, 0);
		await body(watch);
	} finally {
		await watch.cleanup();
	}
}

/** Run `body` against a watcher started with the nameless-event preload. */
async function withWatcher(
	watchDir: string,
	extraArgs: string[],
	body: (watch: ReturnType<typeof startWatchProcess>) => Promise<void>,
): Promise<void> {
	const watch = startWatchProcess({
		watchDir,
		dataDir: join(testDir, ".c8ctl-data"),
		extraArgs: ["--force", ...extraArgs],
		nodeArgs: ["--import", NAMELESS_WATCH],
		env: { C8CTL_WATCH_NO_RECONCILE: "1" },
	});
	try {
		await waitForOutput(watch, /Watching for changes/, 0);
		await body(watch);
	} finally {
		await watch.cleanup();
	}
}

/**
 * Wait, with a deadline, for `pattern` in the output after offset `from`.
 * Returns the offset just past the match.
 */
async function waitForOutput(
	watch: ReturnType<typeof startWatchProcess>,
	pattern: RegExp,
	from: number,
): Promise<number> {
	let end = -1;
	await pollUntil(
		async () => {
			const tail = watch.getOutput().slice(from);
			const match = pattern.exec(tail);
			if (match) end = from + match.index + match[0].length;
			return match !== null;
		},
		EVENT_DEADLINE_MS,
		50,
	);
	assert.ok(
		end >= 0,
		`Expected ${pattern} within ${EVENT_DEADLINE_MS} ms:\n${watch.getOutput()}`,
	);
	return end;
}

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

const MANUAL_CLOCK = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "manual-clock.mjs"),
).href;

describe("watch: quiet nameless rescans", () => {
	// Deterministic: the watcher's clock is frozen (manual-clock preload) and
	// only moves when the test advances it, so the cooldown and the racy
	// window expire exactly when the test says. The deploy response is held
	// on an explicit latch the test releases. Rescans are counted by the
	// preload's injection ticks, not by wall-clock sleeps, and completion is
	// awaited on the watcher's own "Deployment successful" output.
	test("skip unchanged files, yet deploy a later edit, also after an in-flight deploy", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const dir = join(testDir, "q");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "camunda.json"), "{}");
		writeFileSync(join(dir, ".c8ignore"), "noise.log\n");
		const file = join(dir, "src", "a.bpmn");
		writeFileSync(file, "<bpmn v='1'/>");
		const clockFile = join(testDir, "clock");
		const tickFile = join(testDir, "ticks");
		let offset = 0;
		/** Move the watcher's clock past the cooldown and the racy window. */
		const advanceClock = () => {
			offset += 60_000;
			writeFileSync(clockFile, String(offset));
		};
		const ticks = () => {
			try {
				return Number(readFileSync(tickFile, "utf8")) || 0;
			} catch {
				return 0;
			}
		};
		/** Wait until the watcher has received `count` more injected rescans. */
		const waitForRescans = async (count: number) => {
			const target = ticks() + count;
			assert.ok(
				await pollUntil(async () => ticks() >= target, EVENT_DEADLINE_MS, 20),
				`Watcher did not rescan:\n${watch.getOutput()}`,
			);
		};
		const mock = await startMockCluster();
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--force", "--project"],
			nodeArgs: ["--import", MANUAL_CLOCK, "--import", NAMELESS_WATCH],
			env: {
				C8CTL_WATCH_NO_RECONCILE: "1",
				CAMUNDA_BASE_URL: mock.baseUrl,
				C8CTL_TEST_CLOCK_FILE: clockFile,
				C8CTL_TEST_TICK_FILE: tickFile,
			},
		});
		let n = 0;
		const noise = setInterval(() => {
			writeFileSync(join(dir, "noise.log"), String(n++));
		}, 50);
		try {
			await waitForOutput(watch, /Watching for changes/, 0);
			const release = mock.holdNextDeployment();
			const base = mock.deployments.length;
			writeFileSync(file, "<bpmn v='2'/>");
			assert.ok(
				await pollUntil(
					async () => mock.deployments.length > base,
					EVENT_DEADLINE_MS,
					20,
				),
				`No deployment:\n${watch.getOutput()}`,
			);
			const heldAt = watch.getOutput().length;
			// In flight: the cooldown has expired (clock advanced) while the
			// response is still held, so rescans reach the in-flight branch.
			advanceClock();
			await waitForRescans(10);
			assert.strictEqual(
				mock.deployments.length,
				base + 1,
				`A rescan re-deployed while the deploy was in flight:\n${watch.getOutput()}`,
			);
			assert.ok(
				!watch.getOutput().slice(heldAt).includes("Deployment successful"),
				"The held deployment completed before it was released",
			);
			// Complete the deploy, and wait for the watcher to finish it.
			release();
			await waitForOutput(watch, /Deployment successful/, heldAt);
			// After completion: let the cooldown and racy window expire and
			// noise rescans run. None may deploy, so the next deployment the
			// mock sees must be the later edit itself.
			advanceClock();
			await waitForRescans(10);
			const settled = mock.deployments.length;
			assert.strictEqual(settled, base + 1, watch.getOutput());
			writeFileSync(file, "<bpmn v='3'/>");
			assert.ok(
				await pollUntil(
					async () => mock.deployments.length > settled,
					EVENT_DEADLINE_MS,
					20,
				),
				`Later edit was not deployed:\n${watch.getOutput()}`,
			);
			assert.ok(
				mock.deploymentBodies[settled]?.includes("v='3'"),
				`The first deployment after completion was not the later edit:\n${mock.deploymentBodies[settled]}`,
			);
		} finally {
			clearInterval(noise);
			await watch.cleanup();
			await mock.close();
		}
	});
});
