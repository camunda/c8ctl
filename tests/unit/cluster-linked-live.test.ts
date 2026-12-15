/**
 * Linked local c8run builds (`cluster install --from`, #623) with live
 * processes (#1165): `cluster status` and `cluster stop` find processes started
 * from the linked build, and `stop --purge` never deletes runtime data inside
 * the linked source tree.
 */

import assert from "node:assert";
import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	installNetworkGuard,
	liveSelfRecord,
	plugin,
	READY_THEN_IDLE,
	STARTED_STDIO,
	setFetch,
	waitForChildStart,
} from "../utils/cluster-plugin.ts";
import { mockProcessExit } from "../utils/mocks.ts";
import { pollUntil } from "../utils/polling.ts";

installNetworkGuard();

const POSIX_WITH_SIGNATURES = {
	skip:
		process.platform === "win32" || !plugin.platformSupportsProcessSignature(),
};

describe("Cluster Plugin – linked local builds with live processes", () => {
	const version = "8.10.1";
	let root: string;
	let cacheDir: string;
	let buildDir: string;
	let runtimeDir: string;
	let dataDir: string;
	let pidfile: string;
	let lines: string[];
	let children: ChildProcess[];
	let restore: () => void;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-linked-live-"));
		cacheDir = join(root, "cache");
		buildDir = join(root, "src", "c8run");
		// c8run's layout: the launcher, and the runtime (pidfiles, data) one level down.
		runtimeDir = join(buildDir, `camunda-zeebe-${version}`);
		dataDir = join(runtimeDir, "data");
		pidfile = join(runtimeDir, "camunda.process");
		mkdirSync(cacheDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, "segment-1.log"), "runtime data");
		writeFileSync(join(buildDir, C8RUN_BINARY), "#!/bin/sh\nexit 0\n", {
			mode: 0o755,
		});
		plugin.linkLocalBuild(cacheDir, buildDir, version);

		lines = [];
		children = [];
		const { log, info, warn, error } = console;
		const capture = (...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		};
		console.log = capture;
		console.info = capture;
		console.warn = capture;
		console.error = capture;
		const previousCacheDir = process.env.C8RUN_CACHE_DIR;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		restore = () => {
			console.log = log;
			console.info = info;
			console.warn = warn;
			console.error = error;
			if (previousCacheDir === undefined) delete process.env.C8RUN_CACHE_DIR;
			else process.env.C8RUN_CACHE_DIR = previousCacheDir;
		};
	});

	afterEach(() => {
		restore();
		for (const child of children) {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
		rmSync(root, { recursive: true, force: true });
	});

	/** Start a stand-in cluster process and register it the way c8run does: in a pidfile in the build. */
	async function startClusterProcess() {
		const child = spawn(process.execPath, ["-e", READY_THEN_IDLE], {
			stdio: STARTED_STDIO,
		});
		children.push(child);
		await waitForChildStart(child);
		assert.ok(child.pid, "child must have a PID");
		writeFileSync(pidfile, String(child.pid));
		return { child, pid: child.pid };
	}

	/** A c8run launcher in the linked build whose `stop` ends `pid`, as c8run does. */
	function installStoppingLauncher(pid: number) {
		writeFileSync(
			join(buildDir, C8RUN_BINARY),
			[
				"#!/bin/sh",
				`kill -TERM ${pid}`,
				`while kill -0 ${pid} 2>/dev/null; do sleep 0.05; done`,
				`rm -f "${pidfile}"`,
			].join("\n"),
			{ mode: 0o755 },
		);
	}

	async function recordRunning(pid: number) {
		const { signatures } = await liveSelfRecord({ version, pid });
		plugin.writeRunningClusterRecord(cacheDir, {
			version,
			pids: [pid],
			signatures,
			active: true,
		});
	}

	const exited = (child: ChildProcess) =>
		pollUntil(
			async () => child.exitCode !== null || child.signalCode !== null,
			10_000,
			50,
		);

	test("finds a process started from the linked build through its pidfile", async () => {
		const { pid } = await startClusterProcess();
		assert.ok(plugin.isLinkedInstall(cacheDir, version));
		assert.ok(plugin.collectPidfilePids(cacheDir).includes(pid));
		assert.strictEqual(plugin.hasRunningClusterPidfiles(cacheDir), true);
		assert.strictEqual(
			plugin.isVersionInstanceRunning(cacheDir, version),
			true,
		);
	});

	test("cluster status reports a linked build's untracked process as running", async () => {
		await startClusterProcess();
		const previousFetch = globalThis.fetch;
		setFetch(async () => {
			throw new TypeError("fetch failed");
		});
		try {
			await plugin.clusterStatus(cacheDir);
		} finally {
			setFetch(previousFetch);
		}
		const output = lines.join("\n");
		assert.match(output, /running \(untracked\)/);
		assert.doesNotMatch(output, /Cluster status: stopped/);
	});

	test("cluster status reports a tracked linked build as starting, not stopped", async () => {
		const { pid } = await startClusterProcess();
		await recordRunning(pid);
		const previousFetch = globalThis.fetch;
		setFetch(async () => {
			throw new TypeError("fetch failed");
		});
		try {
			await plugin.clusterStatus(cacheDir);
		} finally {
			setFetch(previousFetch);
		}
		const output = lines.join("\n");
		assert.doesNotMatch(output, /Cluster status: stopped/);
		assert.match(output, /starting or unresponsive/);
	});

	test(
		"cluster stop stops the processes of a linked build",
		POSIX_WITH_SIGNATURES,
		async () => {
			const { child, pid } = await startClusterProcess();
			installStoppingLauncher(pid);
			await recordRunning(pid);

			const result = await plugin.stopC8Run({ cacheDir, version });

			assert.strictEqual(result, version);
			assert.ok(await exited(child));
			assert.strictEqual(plugin.hasRunningClusterPidfiles(cacheDir), false);
			// Stopping never touches the build itself.
			assert.ok(plugin.isLinkedInstall(cacheDir, version));
			assert.ok(existsSync(join(buildDir, C8RUN_BINARY)));
			assert.ok(existsSync(join(dataDir, "segment-1.log")));
		},
	);

	test(
		"cluster stop --purge stops a linked build but never deletes its runtime data",
		POSIX_WITH_SIGNATURES,
		async () => {
			const { child, pid } = await startClusterProcess();
			installStoppingLauncher(pid);
			await recordRunning(pid);

			let exitCode: number | string | null | undefined;
			const restoreExit = mockProcessExit((code) => {
				exitCode = code;
			});
			try {
				await assert.rejects(
					plugin.commands.cluster(["stop", "--purge", version]),
					/exit/,
				);
			} finally {
				restoreExit();
			}

			assert.ok(await exited(child));
			assert.strictEqual(exitCode, 1);
			assert.match(lines.join("\n"), /linked local build/);
			// The developer's tree keeps its runtime data and its launcher.
			assert.ok(existsSync(join(dataDir, "segment-1.log")));
			assert.deepStrictEqual(readdirSync(dataDir), ["segment-1.log"]);
			assert.ok(existsSync(join(buildDir, C8RUN_BINARY)));
			assert.ok(plugin.isLinkedInstall(cacheDir, version));
		},
	);
});
