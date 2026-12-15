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
import {
	chmodSync,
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
import {
	MUTATE_AFTER_READS,
	startMockCluster,
} from "../utils/deploy-resources.ts";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

const RUNS = 5;

/** Reads of the watched file up to the claim: two at startup, the failure stamp, then the claim. */
const UNDO_READS = 4;

/**
 * Simulates a watch backend that delivers no native events (FSEvents not
 * started yet), so only the startup reconciliation can report a change.
 */
const SLOW_WATCH_START = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "slow-watch-start.mjs"),
).href;

/** Slows Date.now() tenfold so the deploy cooldown spans ~10 s real time. */
const SLOW_CLOCK = pathToFileURL(
	join(process.cwd(), "tests", "fixtures", "slow-clock.mjs"),
).href;

let testDir: string;
/** Folders made unreadable by a test, made readable again after it. */
const lockedDirs: string[] = [];
/** Creates an unreadable folder at `dir`. */
function mkdirLocked(dir: string): void {
	lockedDirs.push(dir);
	mkdirSync(dir, { mode: 0o000 });
}

beforeEach(() => {
	testDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-startup-"));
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

	test("project mode with deployResources: a matching file created after the banner is discovered (missed-event path)", async () => {
		const dir = join(testDir, "create");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			'{"deployResources":["*.bpmn"]}\n',
		);
		writeFileSync(join(dir, "existing.bpmn"), "<bpmn/>");
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project"],
			nodeArgs: ["--import", SLOW_WATCH_START],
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
			writeFileSync(join(dir, "new.bpmn"), "<bpmn/>");
			const reported = await pollUntil(
				async () => watch.getOutput().includes("Change detected: new.bpmn"),
				15000,
				50,
			);
			assert.ok(
				reported,
				`New matching file was not discovered:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
		}
	});

	test("project mode with deployResources: a new copy that changes the selection re-resolves it (missed-event path)", async () => {
		const dir = join(testDir, "alias-rename");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			'{"deployResources":["*.bpmn"]}\n',
		);
		writeFileSync(join(dir, "z.bpmn"), "<bpmn/>");
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project"],
			nodeArgs: ["--import", SLOW_WATCH_START],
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
			// Same content as an already deployed file, under a new name.
			writeFileSync(join(dir, "a.bpmn"), "<bpmn/>");
			const reported = await pollUntil(
				async () => /Change detected: .*a\.bpmn/.test(watch.getOutput()),
				15000,
				50,
			);
			assert.ok(
				reported,
				`New copy was dropped as a duplicate:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
		}
	});

	test("project mode --force with deployResources: the first matching file is discovered when the patterns matched nothing at startup (missed-event path)", async () => {
		const dir = join(testDir, "create-empty");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			'{"deployResources":["*.bpmn"]}\n',
		);
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project", "--force"],
			nodeArgs: ["--import", SLOW_WATCH_START],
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
			writeFileSync(join(dir, "first.bpmn"), "<bpmn/>");
			const reported = await pollUntil(
				async () => watch.getOutput().includes("Change detected: first.bpmn"),
				15000,
				50,
			);
			assert.ok(
				reported,
				`First matching file was not discovered:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
		}
	});

	test("project mode with deployResources: a new unreadable folder a pattern can reach is reported and stops watching without --force (missed-event path)", {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any folder"),
	}, async () => {
		const dir = join(testDir, "dangling");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			'{"deployResources":["**/*.bpmn"]}\n',
		);
		writeFileSync(join(dir, "existing.bpmn"), "<bpmn/>");
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project"],
			nodeArgs: ["--import", SLOW_WATCH_START],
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
			mkdirLocked(join(dir, "locked"));
			const code = await watch.waitForExit(15000);
			assert.strictEqual(code, 1, watch.getOutput());
			assert.match(watch.getOutput(), /Invalid resource selection/);
		} finally {
			await watch.cleanup();
		}
	});

	test("project mode: a project with a linked resource directory deploys an edit once (no endless drift recheck)", {
		skip:
			process.platform === "win32"
				? "symlinks need elevated rights on Windows"
				: false,
	}, async () => {
		const dir = join(testDir, "linked");
		const external = join(testDir, "external");
		mkdirSync(dir, { recursive: true });
		mkdirSync(external, { recursive: true });
		writeFileSync(join(external, "linked.bpmn"), "<bpmn-linked/>");
		symlinkSync(external, join(dir, "shared"), "dir");
		writeFileSync(join(dir, "camunda.json"), "{}\n");
		const file = join(dir, "startup.bpmn");
		writeFileSync(file, "<bpmn/>");
		const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project"],
			env: { CAMUNDA_BASE_URL: cluster.baseUrl },
		});
		const count = () => cluster.deployments.length;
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
			writeFileSync(file, "<bpmn-updated/>");
			const reported = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(reported, `Change was not reported:\n${watch.getOutput()}`);
			const repeated = await pollUntil(async () => count() > 1, 4000, 100);
			assert.strictEqual(
				repeated,
				false,
				`An unchanged project kept redeploying:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
			await cluster.close();
		}
	});

	test("extension mode: an edit reported under a directory alias and its target deploys once (missed-event path)", {
		skip:
			process.platform === "win32"
				? "symlinks need elevated rights on Windows"
				: false,
	}, async () => {
		const dir = join(testDir, "ext-alias");
		mkdirSync(join(dir, "resources"), { recursive: true });
		const file = join(dir, "resources", "main.bpmn");
		writeFileSync(file, "<bpmn/>");
		symlinkSync(join(dir, "resources"), join(dir, "alias"), "dir");
		const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			nodeArgs: ["--import", SLOW_WATCH_START],
			env: { CAMUNDA_BASE_URL: cluster.baseUrl },
		});
		const count = () => cluster.deployments.length;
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
			writeFileSync(file, "<bpmn-updated/>");
			const reported = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(reported, `Change was not reported:\n${watch.getOutput()}`);
			const repeated = await pollUntil(async () => count() > 1, 4000, 100);
			assert.strictEqual(
				repeated,
				false,
				`One edit deployed more than once:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
			await cluster.close();
		}
	});

	const expectOneDeploy = async (
		dir: string,
		edit: () => void,
	): Promise<void> => {
		const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project"],
			env: { CAMUNDA_BASE_URL: cluster.baseUrl },
		});
		const count = () => cluster.deployments.length;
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
			edit();
			const reported = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(reported, `Change was not reported:\n${watch.getOutput()}`);
			const repeated = await pollUntil(async () => count() > 1, 4000, 100);
			assert.strictEqual(
				repeated,
				false,
				`An unchanged project kept redeploying:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
			await cluster.close();
		}
	};

	test("extension mode: a directory named like a resource does not redeploy endlessly", async () => {
		const dir = join(testDir, "ext-dir");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "main.bpmn"), "<bpmn/>");
		const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			env: { CAMUNDA_BASE_URL: cluster.baseUrl },
		});
		const count = () => cluster.deployments.length;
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
			const folder = join(dir, "models.bpmn");
			mkdirSync(folder);
			writeFileSync(join(folder, "x.bpmn"), "<bpmn-x/>");
			const reported = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(reported, `Change was not reported:\n${watch.getOutput()}`);
			// Let the file's own event(s) settle, then no further deploys.
			await pollUntil(async () => false, 2000, 100);
			const settled = count();
			const repeated = await pollUntil(
				async () => count() > settled,
				4000,
				100,
			);
			assert.strictEqual(
				repeated,
				false,
				`A directory kept redeploying:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
			await cluster.close();
		}
	});

	test("project mode: a hidden resource file is not counted as drift (no endless redeploy)", async () => {
		const dir = join(testDir, "hidden");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "camunda.json"), "{}\n");
		writeFileSync(join(dir, ".draft.bpmn"), "<bpmn-draft/>");
		const file = join(dir, "main.bpmn");
		writeFileSync(file, "<bpmn/>");
		await expectOneDeploy(dir, () => writeFileSync(file, "<bpmn-updated/>"));
	});

	test("project mode: a nested project is not counted as drift (no endless redeploy)", async () => {
		const dir = join(testDir, "outer");
		const nested = join(dir, "sub");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(dir, "camunda.json"), "{}\n");
		writeFileSync(join(nested, "camunda.json"), "{}\n");
		writeFileSync(join(nested, "x.bpmn"), "<bpmn-nested/>");
		const file = join(dir, "main.bpmn");
		writeFileSync(file, "<bpmn/>");
		await expectOneDeploy(dir, () => writeFileSync(file, "<bpmn-updated/>"));
	});

	test("project mode: a building-block folder with a project marker is not counted as drift (no endless redeploy)", async () => {
		const dir = join(testDir, "bb-project");
		const bb = join(dir, "_bb-shared");
		mkdirSync(bb, { recursive: true });
		writeFileSync(join(dir, "camunda.json"), "{}\n");
		writeFileSync(join(bb, "camunda.json"), "{}\n");
		writeFileSync(join(bb, "common.bpmn"), "<bpmn-common/>");
		const file = join(dir, "main.bpmn");
		writeFileSync(file, "<bpmn/>");
		await expectOneDeploy(dir, () => writeFileSync(file, "<bpmn-updated/>"));
	});

	test("an edit during a pending deployment waits for it to finish (deployments never overlap)", async () => {
		const dir = join(testDir, "held");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "main.bpmn");
		writeFileSync(file, "<bpmn/>");
		const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
		const release = cluster.holdNextDeployment();
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			env: { CAMUNDA_BASE_URL: cluster.baseUrl },
		});
		const count = () => cluster.deployments.length;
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
			writeFileSync(file, "<bpmn-one/>");
			const sent = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(sent, `Change was not reported:\n${watch.getOutput()}`);
			// Past the cooldown, while the first request is still held.
			await pollUntil(async () => false, 2500, 100);
			writeFileSync(file, "<bpmn-two/>");
			const overlapped = await pollUntil(async () => count() > 1, 3000, 100);
			assert.strictEqual(
				overlapped,
				false,
				`A second deployment started while the first was pending:\n${watch.getOutput()}`,
			);
			release();
			const followed = await pollUntil(async () => count() >= 2, 15000, 50);
			assert.ok(
				followed,
				`The pending edit was lost after the deployment finished:\n${watch.getOutput()}`,
			);
		} finally {
			release();
			await watch.cleanup();
			await cluster.close();
		}
	});

	test("an undo while the deployment request is pending deploys the restored content", async () => {
		// The deploy claims A but reads B (a save between the claim and the
		// read); A is restored while B's request is still held. A must be
		// submitted once the request completes (the pending-key wait and
		// the post-deploy recheck both lead there).
		const dir = join(testDir, "undo-pending");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "main.bpmn");
		writeFileSync(file, "<bpmn-start/>");
		const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
		const release = cluster.holdNextDeployment();
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			env: {
				CAMUNDA_BASE_URL: cluster.baseUrl,
				C8CTL_TEST_MUTATE_AFTER_READS: `${file}|${UNDO_READS}|<bpmn-b/>`,
			},
			nodeArgs: ["--import", MUTATE_AFTER_READS],
		});
		const count = () => cluster.deployments.length;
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
			writeFileSync(file, "<bpmn-a/>");
			const sent = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(sent, `Change was not reported:\n${watch.getOutput()}`);
			assert.match(
				cluster.deploymentBodies[0] ?? "",
				/<bpmn-b\/>/,
				`The deployment did not read B:\n${watch.getOutput()}`,
			);
			// Restore A while B's request is held, past the cooldown.
			await pollUntil(async () => false, 2500, 100);
			writeFileSync(file, "<bpmn-a/>");
			await pollUntil(async () => false, 1500, 100);
			release();
			const redeployed = await pollUntil(
				async () =>
					cluster.deploymentBodies.some(
						(body, i) => i > 0 && body.includes("<bpmn-a/>"),
					),
				15000,
				50,
			);
			assert.ok(
				redeployed,
				`The restored content was never deployed:\n${watch.getOutput()}`,
			);
		} finally {
			release();
			await watch.cleanup();
			await cluster.close();
		}
	});

	test("project mode: an ignored alias of a directory does not hide its unignored path from the ledger", {
		skip:
			process.platform === "win32"
				? "symlinks need elevated rights on Windows"
				: false,
	}, async () => {
		const dir = join(testDir, "alias");
		mkdirSync(join(dir, "resources"), { recursive: true });
		writeFileSync(join(dir, "resources", "main.bpmn"), "<bpmn-main/>");
		symlinkSync(join(dir, "resources"), join(dir, "z-alias"), "dir");
		writeFileSync(join(dir, ".c8ignore"), "z-alias/main.bpmn\n");
		writeFileSync(join(dir, "camunda.json"), "{}\n");
		const file = join(dir, "startup.bpmn");
		writeFileSync(file, "<bpmn/>");
		await expectOneDeploy(dir, () => writeFileSync(file, "<bpmn-updated/>"));
	});

	test("project mode: a .c8ignore rule removed after startup is honoured by the ledger", async () => {
		const dir = join(testDir, "unignored");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "extra.bpmn"), "<bpmn-extra/>");
		writeFileSync(join(dir, ".c8ignore"), "extra.bpmn\n");
		writeFileSync(join(dir, "camunda.json"), "{}\n");
		const file = join(dir, "startup.bpmn");
		writeFileSync(file, "<bpmn/>");
		await expectOneDeploy(dir, () => {
			writeFileSync(join(dir, ".c8ignore"), "\n");
			writeFileSync(file, "<bpmn-updated/>");
		});
	});

	test("project mode with deployResources: one edit reported by both the native watch and the poll deploys once", async () => {
		const dir = join(testDir, "dedup");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "camunda.json"),
			'{"deployResources":["*.bpmn"]}\n',
		);
		const file = join(dir, "startup.bpmn");
		writeFileSync(file, "<bpmn/>");
		const watch = startWatchProcess({
			watchDir: dir,
			dataDir: join(testDir, ".c8ctl-data"),
			extraArgs: ["--project"],
		});
		const count = () => watch.getOutput().split("Change detected").length - 1;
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
			writeFileSync(file, "<bpmn-updated/>");
			const reported = await pollUntil(async () => count() >= 1, 15000, 50);
			assert.ok(reported, `Change was not reported:\n${watch.getOutput()}`);
			// A duplicate would be postponed past the cooldown; give it room.
			const duplicated = await pollUntil(async () => count() > 1, 3000, 100);
			assert.strictEqual(
				duplicated,
				false,
				`One edit deployed twice:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.cleanup();
		}
	});
	for (const [mode, args, setup] of [
		["extension mode", [], () => {}],
		[
			"project mode",
			["--project"],
			(dir: string) => writeFileSync(join(dir, "camunda.json"), "{}\n"),
		],
	] as const) {
		test(`${mode}: a save within the cooldown of the previous deploy is deployed, not dropped`, async () => {
			const dir = join(testDir, `cooldown-${args.length}`);
			mkdirSync(dir, { recursive: true });
			setup(dir);
			const file = join(dir, "main.bpmn");
			writeFileSync(file, "<bpmn/>");
			const cluster = await startMockCluster({ gatewayVersion: "8.8.0" });
			const watch = startWatchProcess({
				watchDir: dir,
				dataDir: join(testDir, ".c8ctl-data"),
				extraArgs: [...args],
				env: { CAMUNDA_BASE_URL: cluster.baseUrl },
				// Slow the watcher's clock so the second save always lands
				// inside the cooldown, independent of runner timing.
				nodeArgs: ["--import", SLOW_CLOCK],
			});
			const count = () => cluster.deployments.length;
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
				writeFileSync(file, "<bpmn-first/>");
				const sent = await pollUntil(async () => count() >= 1, 15000, 20);
				assert.ok(sent, `First save was not deployed:\n${watch.getOutput()}`);
				// Save again inside the (slowed, ~10 s real) deploy cooldown.
				writeFileSync(file, "<bpmn-second/>");
				// Safety net: the postponed save must be deployed once the
				// (slowed) cooldown has passed.
				const followed = await pollUntil(async () => count() >= 2, 30000, 50);
				assert.ok(
					followed,
					`A save within the cooldown was never deployed:\n${watch.getOutput()}`,
				);
			} finally {
				await watch.cleanup();
				await cluster.close();
			}
		});
	}
});
