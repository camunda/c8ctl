/** Unit tests for the cluster plugin (default-plugins/cluster) */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	liveSelfRecord,
	plugin,
	SIGNATURE_DEADLINE_MS,
	spawnClusterLauncher,
	spawnIdleNode,
	spawnShellLauncher,
	waitForChildStart,
	withUnreachableDownloadCenter,
} from "../utils/cluster-plugin-test-helpers.ts";
import { pollUntil, pollUntilValue } from "../utils/polling.ts";

// ---------------------------------------------------------------------------
// deleteVersion
// ---------------------------------------------------------------------------

describe("Cluster Plugin – stop command resolves versions offline", () => {
	let cacheDir: string;
	let previousCacheDir: string | undefined;
	let originalLog: typeof console.log;

	beforeEach(() => {
		// Start cold: earlier tests cache the discovered aliases, which would
		// hide a stop command that queries the Download Center again.
		plugin._resetDynamicAliasCache();
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-stop-offline-"));
		previousCacheDir = process.env.C8RUN_CACHE_DIR;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		originalLog = console.log;
		console.log = () => {};
	});

	afterEach(() => {
		console.log = originalLog;
		if (previousCacheDir === undefined) {
			delete process.env.C8RUN_CACHE_DIR;
		} else {
			process.env.C8RUN_CACHE_DIR = previousCacheDir;
		}
		rmSync(cacheDir, { recursive: true, force: true });
	});

	for (const args of [["stop"], ["stop", "stable"], ["stop", "8.10"]]) {
		test(`cluster ${args.join(" ")} does not query the Download Center`, async () => {
			const fetchCalls = await withUnreachableDownloadCenter(() =>
				plugin.commands.cluster(args),
			);
			assert.strictEqual(
				fetchCalls,
				0,
				"stop must not query the Download Center",
			);
		});
	}
});

// ---------------------------------------------------------------------------
// stopC8Run
// ---------------------------------------------------------------------------

describe("Cluster Plugin – stopC8Run", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalWarn: typeof console.warn;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalLog = console.log;
		originalWarn = console.warn;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.warn = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		console.warn = originalWarn;
	});

	test("returns early with warning when no marker and no running pidfiles", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		await plugin.stopC8Run(config);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No cluster is currently running"),
			"Should warn no cluster running",
		);
	});

	test("scopes saved process signatures to their installed version", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const staleVersion = "8.10.1";
		const liveVersion = "8.10.5";
		const installDir = join(
			tempDir,
			`c8run-${liveVersion}`,
			`c8run-${liveVersion}`,
		);
		mkdirSync(installDir, { recursive: true });
		const pidfile = join(installDir, "camunda.process");
		const stoppedMarker = join(tempDir, "live-version-stopped");
		const componentLauncher = join(
			installDir,
			"camunda-zeebe-8.10.5",
			"bin",
			"camunda",
		);
		const child = spawnClusterLauncher(componentLauncher);

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the live version process must have a PID");
			const signature = plugin.processStartSignature(child.pid);
			assert.ok(signature, "the live version process must have a signature");
			writeFileSync(pidfile, String(child.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stoppedMarker}"\nkill -TERM ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version: staleVersion,
				pids: [child.pid],
				signatures: { [child.pid]: `${signature}-previous` },
			});

			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: staleVersion,
			});

			assert.ok(
				await pollUntil(
					async () => child.exitCode !== null || child.signalCode !== null,
					5000,
					50,
				),
				"the live version process should be stopped",
			);
			assert.equal(
				existsSync(stoppedMarker),
				true,
				"the launcher for the version owning the pidfile must run",
			);
			assert.equal(stoppedVersion, liveVersion);
			assert.equal(existsSync(pidfile), false);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("reaps a live survivor using its version-scoped signature", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const child = spawnIdleNode();

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the current process must have a PID");
			const signature = plugin.processStartSignature(child.pid);
			assert.ok(signature, "the current process must have a signature");
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.10.1",
				pids: [child.pid],
				signatures: { [child.pid]: `${signature}-previous` },
				pidfileSurvivors: [
					{
						version: "8.10.5",
						pid: child.pid,
						signature,
						signalable: true,
					},
				],
			});

			assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), [child.pid]);
			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.10.1",
			});
			assert.equal(stoppedVersion, "8.10.5");
			assert.ok(
				await pollUntil(
					async () => child.exitCode !== null || child.signalCode !== null,
					5000,
					50,
				),
				"the live survivor should be reaped by its version-scoped signature",
			);
			assert.equal(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("reports an untracked pidfile process that survives c8run stop with a manual kill hint", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "camunda.process");
		const stopMarker = join(tempDir, "c8run-stop-called");
		mkdirSync(installDir, { recursive: true });

		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the untracked process must have a PID");
			writeFileSync(pidfile, String(child.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				(error: Error) =>
					error.message.includes(
						"no c8ctl start record proves cluster ownership",
					) &&
					error.message.includes(`stop them manually: kill ${child.pid}.`) &&
					error.message.includes(`delete: ${pidfile} (PID ${child.pid})`),
			);

			assert.equal(
				existsSync(stopMarker),
				true,
				"an untracked cluster is stopped by c8run's own stop",
			);
			assert.equal(
				plugin.isPidAlive(child.pid),
				true,
				"c8ctl must not signal a process it has no start record for",
			);
			assert.equal(existsSync(pidfile), true);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("retires an unsigned pidfile after its process exits", async () => {
		const version = "8.10.1";
		const pid = 987_654_321;
		assert.equal(plugin.isPidAlive(pid), false);

		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "camunda.process");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(pidfile, String(pid));
		plugin.writeRunningClusterRecord(tempDir, {
			version,
			pids: [],
			pidfileSurvivors: [{ version, pid, signature: null, signalable: false }],
		});

		await plugin.stopC8Run({ cacheDir: tempDir, version });

		assert.equal(existsSync(pidfile), false);
		assert.equal(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("returns early even when installed versions exist but no marker and no running pidfiles", async () => {
		// Create an installed version directory (but no marker, no running processes)
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });

		const config = { cacheDir: tempDir, version: "8.8" };
		await plugin.stopC8Run(config);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No cluster is currently running"),
			"Should warn no cluster running",
		);
		assert.ok(!output.includes("Stopping"), "Should not attempt to stop");
	});

	test("cleans up stale markers and returns early when marker exists but no processes running", async () => {
		// Simulate stale marker left behind after a crash
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.8.1");

		const config = { cacheDir: tempDir, version: "8.8" };
		const result = await plugin.stopC8Run(config);

		const output = captured.join("\n");
		assert.ok(
			output.includes("stale marker"),
			"Should warn about stale marker",
		);
		assert.ok(!output.includes("Stopping"), "Should not attempt to stop");
		// Marker files should be cleaned up
		assert.ok(
			!existsSync(join(tempDir, "cluster.active")),
			"Active marker should be removed",
		);
		assert.ok(
			!existsSync(join(tempDir, "cluster.version")),
			"Version marker should be removed",
		);
		// Return value should carry the version so stop --purge can proceed
		assert.strictEqual(
			result,
			"8.8.1",
			"Should return the stale version so stop --purge can purge it",
		);
	});

	test("incomplete stop keeps the recorded custom port while a tracked process survives", async () => {
		// Stand in for a cluster process that cannot be confirmed stopped: record
		// the test process's OWN pid with a matching signature, so it is genuinely
		// live-recorded, and reapClusterProcesses' self-protection (targets.delete(
		// process.pid)) guarantees it survives the stop — the same shape as a real
		// EPERM survivor, without relying on permissions.
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.9");
		writeFileSync(join(tempDir, "cluster.port"), "9091");
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());

		await assert.rejects(
			() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }),
			/Stop incomplete/,
		);

		// The survivor is still tracked, so the port record must survive too —
		// otherwise `cluster status` would advertise the default port for the
		// still-running custom-port cluster.
		assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		assert.notStrictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("complete stop removes the recorded custom port", async () => {
		// A real child that CAN be reaped (matching signature), so stop completes.
		const child = spawnIdleNode();
		await waitForChildStart(child);

		try {
			assert.ok(child.pid, "spawned child must have a PID");
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ pid: child.pid }),
			);

			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			assert.strictEqual(stoppedVersion, "8.9");
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(child.pid), 5000, 50),
				"cluster process should exit after stop",
			);
			// Port record and durable PID record are gone once nothing survives.
			assert.strictEqual(plugin.readClusterPort(tempDir), 8080);
			assert.strictEqual(existsSync(join(tempDir, "cluster.port")), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("fails when another live version survives the first successful stop", {
		skip: process.platform === "win32",
	}, async () => {
		const requestedDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
		const survivorDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
		const stoppedChild = spawnClusterLauncher(
			join(requestedDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
		);
		const survivor = spawnClusterLauncher(
			join(survivorDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
		);

		try {
			await Promise.all(
				[stoppedChild, survivor].map((child) => waitForChildStart(child)),
			);
			assert.ok(stoppedChild.pid, "requested version process must have a PID");
			assert.ok(survivor.pid, "second version process must have a PID");

			mkdirSync(requestedDir, { recursive: true });
			mkdirSync(survivorDir, { recursive: true });
			const secondStopMarker = join(tempDir, "second-version-stopped");
			writeFileSync(
				join(requestedDir, "camunda.process"),
				String(stoppedChild.pid),
			);
			writeFileSync(
				join(requestedDir, C8RUN_BINARY),
				`#!/bin/sh\nkill -TERM ${stoppedChild.pid}\nwhile kill -0 ${stoppedChild.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(survivorDir, "camunda.process"), String(survivor.pid));
			writeFileSync(
				join(survivorDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${secondStopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
			writeFileSync(join(tempDir, "cluster.port"), "9091");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }, false, {
						timeoutMs: 1000,
					}),
				(error: unknown) => {
					assert.ok(error instanceof Error);
					assert.match(error.message, new RegExp(String(survivor.pid)));
					return true;
				},
			);
			assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
			assert.strictEqual(existsSync(secondStopMarker), false);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			for (const child of [stoppedChild, survivor]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("keeps an unverified pidfile survivor non-signalable on retry", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
		const survivor = spawnClusterLauncher(
			join(installDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
		);

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");

			const pidfile = join(installDir, "camunda.process");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			assert.strictEqual(
				plugin.readRunningClusterRecord(tempDir),
				null,
				"the pidfile has no durable ownership record before stop",
			);
			const signature = plugin.processStartSignature(survivor.pid);
			assert.ok(
				signature || !plugin.platformSupportsProcessSignature(),
				"fingerprinting platforms must capture the survivor's identity",
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);

			assert.strictEqual(
				existsSync(pidfile),
				false,
				"c8run's own stop runs for an untracked cluster",
			);
			assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[
					{
						version,
						pid: survivor.pid,
						signature: signature ?? null,
						signalable: false,
					},
				],
			);
			assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
			assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
			assert.strictEqual(
				plugin.isVersionInstanceRunning(tempDir, version),
				true,
			);

			await assert.rejects(
				() => plugin.stopC8Run({ cacheDir: tempDir, version }),
				/Stop incomplete/,
			);
			assert.strictEqual(
				plugin.isPidAlive(survivor.pid),
				true,
				"a later stop must not signal a process that has no trusted ownership record",
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not pass an unverified survivor pidfile to c8run when its signature is unavailable", {
		skip: process.platform === "win32",
	}, async () => {
		const replacement = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(replacement);
			assert.ok(replacement.pid, "replacement process must have a PID");

			const pid = replacement.pid;
			const version = "8.10.1";
			const mockBinDir = join(tempDir, "mock-bin");
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			const signatureAvailable = join(tempDir, "signature-available");
			const stopStarted = join(tempDir, "stop-started");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ -f "${signatureAvailable}" ]; then\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\n  exit 0\nfi\nexit 1\n`,
				{ mode: 0o755 },
			);
			writeFileSync(signatureAvailable, "");
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;

			const currentSignature = plugin.processStartSignature(pid);
			assert.ok(
				currentSignature,
				"the replacement process must be identifiable",
			);
			const previousSignature = `${currentSignature}-previous-process`;
			rmSync(signatureAvailable);
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopStarted}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [pid],
				signatures: { [pid]: currentSignature },
			});
			assert.deepStrictEqual(
				plugin.liveRecordedPids(tempDir),
				[pid],
				"trusted PID records retain their liveness fallback",
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [],
				pidfileSurvivors: [
					{ version, pid, signature: previousSignature, signalable: false },
				],
			});

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);

			assert.strictEqual(
				existsSync(stopStarted),
				false,
				"c8run must not consume pidfiles while a survivor identity is unavailable",
			);
			assert.strictEqual(plugin.isPidAlive(pid), true);
			assert.strictEqual(existsSync(pidfile), true);
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[{ version, pid, signature: previousSignature, signalable: false }],
				"the unresolved survivor and its original signature must be retained",
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
				try {
					process.kill(replacement.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not signal a replacement process from a mismatched unverified pidfile", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const replacement = spawnIdleNode();

		try {
			await waitForChildStart(replacement);
			assert.ok(replacement.pid, "replacement process must have a PID");
			const pid = replacement.pid;
			const signature = await pollUntilValue(
				async () => plugin.processStartSignature(pid) || undefined,
				SIGNATURE_DEADLINE_MS,
				100,
				`process start signature for PID ${pid}`,
			);
			const version = "8.10.1";
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			const stopStarted = join(tempDir, "stop-started");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopStarted}"\nkill -TERM ${pid}\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [],
				pidfileSurvivors: [
					{
						version,
						pid,
						signature: `${signature}-previous-process`,
						signalable: false,
					},
				],
			});
			assert.strictEqual(
				plugin.hasRunningClusterPidfiles(tempDir),
				false,
				"a reused PID must not make its old pidfile look live",
			);
			assert.strictEqual(
				plugin.isVersionInstanceRunning(tempDir, version),
				false,
				"version liveness must reject the mismatched survivor identity",
			);

			await plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
				timeoutMs: 100,
			});
			if (existsSync(stopStarted)) {
				await pollUntil(async () => !plugin.isPidAlive(pid), 2000, 25);
			}

			assert.strictEqual(
				plugin.isPidAlive(pid),
				true,
				"retry must not signal the process that reused the recorded PID",
			);
			assert.strictEqual(existsSync(stopStarted), false);
			assert.strictEqual(existsSync(pidfile), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
				try {
					process.kill(replacement.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	for (const durableIdentity of ["absent", "signatureless"] as const) {
		test(`runs c8run's own stop for untracked Elasticsearch and Camunda pidfiles when the record is ${durableIdentity}`, {
			skip: process.platform === "win32",
		}, async () => {
			const children = ["elasticsearch", "camunda"].map((name) => ({
				name,
				child: spawnIdleNode(),
			}));

			try {
				await Promise.all(
					children.map(({ child }) => waitForChildStart(child)),
				);
				const version = "8.8.0";
				const installDir = join(tempDir, `c8run-${version}`, "c8run");
				const stopStarted = join(tempDir, "stop-started");
				mkdirSync(installDir, { recursive: true });
				const pids = children.map(({ name, child }) => {
					assert.ok(child.pid, `${name} process must have a PID`);
					writeFileSync(join(installDir, `${name}.process`), String(child.pid));
					return child.pid;
				});
				writeFileSync(
					join(installDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${stopStarted}"\nkill -TERM ${pids.join(" ")}\nrm -f "${installDir}"/*.process\nexit 0\n`,
					{ mode: 0o755 },
				);
				if (durableIdentity === "signatureless") {
					plugin.writeRunningClusterRecord(tempDir, {
						version,
						pids,
						signatures: {},
					});
				}

				assert.strictEqual(
					await plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 5000,
					}),
					version,
				);

				assert.strictEqual(existsSync(stopStarted), true);
				for (const pid of pids) {
					assert.strictEqual(plugin.isPidAlive(pid), false);
				}
				assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
			} finally {
				for (const { child } of children) {
					if (child.pid && plugin.isPidAlive(child.pid)) {
						try {
							process.kill(child.pid, "SIGKILL");
						} catch {
							// already gone
						}
					}
				}
			}
		});
	}

	test("reconciles post-stop pidfile scans with the attempted process identity", {
		skip: process.platform === "win32",
	}, async () => {
		const replacement = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(replacement);
			assert.ok(replacement.pid, "replacement process must have a PID");

			const mockBinDir = join(tempDir, "mock-bin");
			const reuseMarker = join(tempDir, "pid-reused");
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ -f "${reuseMarker}" ]; then\n  printf '%s\\n' 'Tue Jan 2 00:00:00 2020 /replacement'\nelse\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\nfi\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;

			const version = "8.10.1";
			writeFileSync(pidfile, String(replacement.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${reuseMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);

			const stoppedVersion = await plugin.stopC8Run(
				{ cacheDir: tempDir, version },
				false,
				{ timeoutMs: 25 },
			);

			assert.strictEqual(stoppedVersion, version);
			assert.strictEqual(
				plugin.isPidAlive(replacement.pid),
				true,
				"stop must not signal the process that reused the PID",
			);
			assert.strictEqual(existsSync(pidfile), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (replacement.pid && plugin.isPidAlive(replacement.pid)) {
				try {
					process.kill(replacement.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("blocks retrying an unsigned pidfile survivor while its launcher remains available", {
		skip: process.platform === "win32",
	}, async () => {
		const survivor = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");
			const version = "8.10.1";
			const mockBinDir = join(tempDir, "mock-bin");
			const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
			const pidfile = join(installDir, "camunda.process");
			const signatureAvailable = join(tempDir, "signature-available");
			const stopStarted = join(tempDir, "stop-started");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ -f "${signatureAvailable}" ]; then\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /replacement'\n  exit 0\nfi\nexit 1\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;

			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopStarted}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			assert.strictEqual(
				plugin.processStartSignature(survivor.pid),
				null,
				"the fixture must leave the live process without a verifiable signature",
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 25,
					}),
				/could not be safely reaped/,
			);
			assert.strictEqual(
				existsSync(stopStarted),
				false,
				"c8run must not consume a pidfile without a verifiable process identity",
			);
			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[
					{
						version,
						pid: survivor.pid,
						signature: null,
						signalable: false,
					},
				],
			);
			assert.strictEqual(existsSync(pidfile), true);

			writeFileSync(signatureAvailable, "");
			assert.ok(
				plugin.processStartSignature(survivor.pid),
				"the retry fixture must make the replacement identity available",
			);
			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 25,
					}),
				/could not be safely reaped/,
			);

			assert.strictEqual(
				existsSync(stopStarted),
				false,
				"a retry must not pass the unsigned survivor pidfile to c8run",
			);
			assert.strictEqual(existsSync(pidfile), true);
			assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("revalidates later-version pidfiles against the captured identity before launch", {
		skip: process.platform === "win32",
	}, async () => {
		const first = spawnIdleNode();
		const second = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await Promise.all(
				[first, second].map((child) => waitForChildStart(child)),
			);
			assert.ok(first.pid, "first-version process must have a PID");
			assert.ok(second.pid, "later-version process must have a PID");

			const firstVersion = "8.10.1";
			const secondVersion = "8.10.2";
			const mockBinDir = join(tempDir, "mock-bin");
			const firstInstallDir = join(
				tempDir,
				`c8run-${firstVersion}`,
				`c8run-${firstVersion}`,
			);
			const secondInstallDir = join(
				tempDir,
				`c8run-${secondVersion}`,
				`c8run-${secondVersion}`,
			);
			const firstPidfile = join(firstInstallDir, "camunda.process");
			const secondPidfile = join(secondInstallDir, "camunda.process");
			const reuseMarker = join(tempDir, "pid-reused");
			const secondStopMarker = join(tempDir, "second-version-stopped");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(firstInstallDir, { recursive: true });
			mkdirSync(secondInstallDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ "$4" = "${second.pid}" ] && [ -f "${reuseMarker}" ]; then\n  printf '%s\\n' 'Tue Jan 2 00:00:00 2020 /replacement'\nelse\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\nfi\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;
			const originalSecondSignature = plugin.processStartSignature(second.pid);
			assert.ok(
				originalSecondSignature,
				"the initial PID identity must be captured",
			);

			writeFileSync(firstPidfile, String(first.pid));
			writeFileSync(secondPidfile, String(second.pid));
			writeFileSync(
				join(firstInstallDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${reuseMarker}"\nrm -f "${firstPidfile}"\nkill -TERM ${first.pid}\nwhile kill -0 ${first.pid} 2>/dev/null; do sleep 0.05; done\nexit 1\n`,
				{ mode: 0o755 },
			);
			writeFileSync(
				join(secondInstallDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${secondStopMarker}"\nkill -TERM ${second.pid}\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), firstVersion);

			await assert.rejects(
				() =>
					plugin.stopC8Run(
						{ cacheDir: tempDir, version: firstVersion },
						false,
						{ timeoutMs: 100 },
					),
				/Stop command failed with code 1/,
			);

			assert.notStrictEqual(
				plugin.processStartSignature(second.pid),
				originalSecondSignature,
				"the fixture must change the saved PID identity during the first stop",
			);
			assert.strictEqual(existsSync(secondStopMarker), false);
			assert.strictEqual(
				existsSync(secondPidfile),
				false,
				"a pidfile proven to refer to a replacement process must be retired",
			);
			assert.strictEqual(
				plugin.isPidAlive(second.pid),
				true,
				"the replacement process must not be signalled by the later launcher",
			);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			for (const child of [first, second]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("keeps a pidfile survivor unverified when a stale record tracks another PID", {
		skip: process.platform === "win32",
	}, async () => {
		const staleProcess = spawnIdleNode();
		const survivor = spawnIdleNode();

		try {
			await Promise.all(
				[staleProcess, survivor].map((child) => waitForChildStart(child)),
			);
			assert.ok(staleProcess.pid, "stale recorded process must have a PID");
			assert.ok(survivor.pid, "pidfile survivor must have a PID");

			const staleRecord = await liveSelfRecord({
				version: "8.9",
				pid: staleProcess.pid,
			});
			const staleExit = new Promise<void>((resolveExit) => {
				staleProcess.once("exit", () => resolveExit());
			});
			staleProcess.kill("SIGKILL");
			await staleExit;
			plugin.writeRunningClusterRecord(tempDir, staleRecord);

			const version = "8.10.1";
			const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);
			assert.strictEqual(
				plugin.readRunningClusterRecord(tempDir)?.version,
				"8.9",
				"the live pidfile survivor should not replace the stale record version",
			);
			const record = plugin.readRunningClusterRecord(tempDir);
			assert.ok(record);
			const trackedSurvivor = record.pidfileSurvivors.find(
				(entry: { pid: number }) => entry.pid === survivor.pid,
			);
			assert.ok(trackedSurvivor);
			assert.strictEqual(trackedSurvivor.signalable, false);
			assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);

			await assert.rejects(
				() =>
					plugin.stopC8Run({
						cacheDir: tempDir,
						version: "8.9",
					}),
				/Stop incomplete/,
			);
			assert.strictEqual(
				plugin.isPidAlive(survivor.pid),
				true,
				"a stale record must not grant ownership of a different pidfile process",
			);
		} finally {
			for (const child of [staleProcess, survivor]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("does not select a purge version when reaped survivors span versions", async () => {
		const first = spawnIdleNode();
		const second = spawnIdleNode();

		try {
			await Promise.all(
				[first, second].map((child) => waitForChildStart(child)),
			);
			assert.ok(first.pid, "first survivor must have a PID");
			assert.ok(second.pid, "second survivor must have a PID");

			const [firstRecord, secondRecord] = await Promise.all([
				liveSelfRecord({ version: "8.10.1", pid: first.pid }),
				liveSelfRecord({ version: "8.10.2", pid: second.pid }),
			]);
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [],
				signatures: {},
				pidfileSurvivors: [
					{
						version: firstRecord.version,
						pid: first.pid,
						signature: firstRecord.signatures[first.pid] ?? null,
						signalable: true,
					},
					{
						version: secondRecord.version,
						pid: second.pid,
						signature: secondRecord.signatures[second.pid] ?? null,
						signalable: true,
					},
				],
			});

			const stoppedVersion = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			assert.strictEqual(
				stoppedVersion,
				null,
				"stopping survivors from multiple versions must not pick one purge target",
			);
			assert.ok(
				await pollUntil(
					async () =>
						!plugin.isPidAlive(first.pid) && !plugin.isPidAlive(second.pid),
					5000,
					50,
				),
				"all version-attributed survivors should be reaped",
			);
		} finally {
			for (const child of [first, second]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	test("adds pidfile survivor recovery without replacing an existing live record", {
		skip: process.platform === "win32",
	}, async () => {
		const survivor = spawnIdleNode();

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");
			const signature = plugin.processStartSignature(survivor.pid);

			const version = "8.10.1";
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(survivor.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), version);
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			const existingRecord = await liveSelfRecord({ version: "8.9" });
			existingRecord.pids.push(survivor.pid);
			plugin.writeRunningClusterRecord(tempDir, existingRecord);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete/,
			);

			const record = plugin.readRunningClusterRecord(tempDir);
			assert.strictEqual(record.version, existingRecord.version);
			assert.deepStrictEqual(record.pids, existingRecord.pids);
			assert.deepStrictEqual(record.signatures, existingRecord.signatures);
			assert.deepStrictEqual(
				record.pidfileSurvivors,
				plugin.platformSupportsProcessSignature()
					? [
							{
								version,
								pid: survivor.pid,
								signature,
								signalable: false,
							},
						]
					: [],
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	for (const requestedVersion of ["8.10.5", "8.10"]) {
		test(`stops the live pidfile version when ${requestedVersion} is requested`, {
			skip: process.platform === "win32",
		}, async () => {
			const runningBinaryDir = join(tempDir, "c8run-8.10.5", "c8run-8.10.5");
			const child = spawnClusterLauncher(
				join(runningBinaryDir, "camunda-zeebe-8.10.5", "bin", "camunda"),
			);

			try {
				await waitForChildStart(child);
				assert.ok(child.pid, "spawned child must have a PID");
				const idleBinaryDir = join(tempDir, "c8run-8.10", "c8run-8.10.10");
				mkdirSync(idleBinaryDir, { recursive: true });
				mkdirSync(runningBinaryDir, { recursive: true });
				const idleStopMarker = join(tempDir, "idle-version-stopped");
				writeFileSync(
					join(idleBinaryDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${idleStopMarker}"\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(
					join(runningBinaryDir, "camunda.process"),
					String(child.pid),
				);
				writeFileSync(
					join(runningBinaryDir, C8RUN_BINARY),
					`#!/bin/sh\nkill -TERM ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
					{ mode: 0o755 },
				);

				let stopped: unknown;
				const fetchCalls = await withUnreachableDownloadCenter(async () => {
					stopped = await plugin.stopC8Run({
						cacheDir: tempDir,
						version: requestedVersion,
					});
				});
				assert.strictEqual(
					fetchCalls,
					0,
					"stop must not query the Download Center",
				);

				assert.strictEqual(
					stopped,
					"8.10.5",
					"the version with the live pidfile should be returned",
				);
				assert.ok(
					await pollUntil(async () => !plugin.isPidAlive(child.pid), 5000, 50),
					"the live cluster process should exit after stop",
				);
				assert.strictEqual(
					existsSync(idleStopMarker),
					false,
					"an idle version's no-op stop must not be run",
				);
			} finally {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		});
	}

	test("recovers a rolling install from its patch-version component launcher", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const version = "8.10";
		const installedBuild = "8.10.10";
		const installDir = join(
			tempDir,
			`c8run-${version}`,
			`c8run-${installedBuild}`,
		);
		const componentLauncher = join(
			installDir,
			`camunda-zeebe-${installedBuild}`,
			"bin",
			"camunda",
		);
		const pidfile = join(installDir, "camunda.process");
		const stopMarker = join(tempDir, "rolling-build-stopped");
		mkdirSync(dirname(componentLauncher), { recursive: true });
		writeFileSync(componentLauncher, "", { mode: 0o755 });

		const child = spawnClusterLauncher(componentLauncher);

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "spawned child must have a PID");
			const pid = child.pid;
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ version, pid }),
			);

			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nkill -TERM ${pid}\nwhile kill -0 ${pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"\nexit 0\n`,
				{ mode: 0o755 },
			);

			const stopped = await plugin.stopC8Run({
				cacheDir: tempDir,
				version,
			});

			assert.strictEqual(stopped, version);
			assert.strictEqual(existsSync(stopMarker), true);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(pid), 5000, 50),
				"the live process from the rolling install should exit after stop",
			);
		} finally {
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("does not reap unverified or PID-reused pidfile survivor identities", async () => {
		const survivor = spawnIdleNode();

		try {
			await waitForChildStart(survivor);
			assert.ok(survivor.pid, "survivor process must have a PID");
			const version = "8.9";
			const signature = plugin.processStartSignature(survivor.pid);
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [],
				pidfileSurvivors: [
					{
						version,
						pid: survivor.pid,
						signature: signature ? `${signature}-reused` : null,
						signalable: false,
					},
				],
			});

			assert.deepStrictEqual(
				plugin.readRunningClusterRecord(tempDir)?.pidfileSurvivors,
				[
					{
						version,
						pid: survivor.pid,
						signature: signature ? `${signature}-reused` : null,
						signalable: false,
					},
				],
			);
			if (signature && plugin.platformSupportsProcessSignature()) {
				assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
				assert.strictEqual(
					await plugin.reapClusterProcesses(tempDir),
					0,
					"a PID with a mismatched signature must not be reaped",
				);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);

				plugin.writeRunningClusterRecord(tempDir, {
					version,
					pids: [],
					pidfileSurvivors: [
						{
							version,
							pid: survivor.pid,
							signature: null,
							signalable: false,
						},
					],
				});
				assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
				assert.strictEqual(
					plugin.hasRunningClusterPidfiles(tempDir),
					true,
					"an unverified live PID must remain tracked without becoming a kill target",
				);
				assert.strictEqual(
					plugin.isVersionInstanceRunning(tempDir, version),
					true,
				);
				assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 0);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version }),
					/could not be safely reaped/,
				);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
			} else {
				assert.strictEqual(
					plugin.platformSupportsProcessSignature(),
					false,
					"supported platforms must capture the survivor signature",
				);
				assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
				assert.strictEqual(
					await plugin.reapClusterProcesses(tempDir),
					0,
					"an unverified pidfile survivor is never a reaper target",
				);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
				assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version }),
					/could not be safely reaped/,
				);
			}
		} finally {
			if (survivor.pid && plugin.isPidAlive(survivor.pid)) {
				try {
					process.kill(survivor.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	test("fails when a pidfile-only process survives later stop and reaper successes", {
		skip: process.platform === "win32",
	}, async () => {
		const firstVersionDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
		const secondVersionDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
		const survivor = spawnShellLauncher(
			join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
		);
		const stoppedByNextVersion = spawnShellLauncher(
			join(secondVersionDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
		);
		const orphan = spawnIdleNode();

		try {
			await Promise.all(
				[survivor, stoppedByNextVersion, orphan].map((child) =>
					waitForChildStart(child),
				),
			);
			assert.ok(survivor.pid, "pidfile-only process must have a PID");
			assert.ok(
				stoppedByNextVersion.pid,
				"second-version process must have a PID",
			);
			assert.ok(orphan.pid, "orphan process must have a PID");

			mkdirSync(firstVersionDir, { recursive: true });
			mkdirSync(secondVersionDir, { recursive: true });
			writeFileSync(
				join(firstVersionDir, "camunda.process"),
				String(survivor.pid),
			);
			writeFileSync(
				join(firstVersionDir, C8RUN_BINARY),
				"#!/bin/sh\nexit 0\n",
				{ mode: 0o755 },
			);
			writeFileSync(
				join(secondVersionDir, "camunda.process"),
				String(stoppedByNextVersion.pid),
			);
			writeFileSync(
				join(secondVersionDir, C8RUN_BINARY),
				`#!/bin/sh\nkill -TERM ${stoppedByNextVersion.pid}\nwhile kill -0 ${stoppedByNextVersion.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
			writeFileSync(join(tempDir, "cluster.port"), "9091");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ version: "8.9", pid: orphan.pid }),
			);

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }, false, {
						timeoutMs: 100,
					}),
				/Stop incomplete: .*pidfile.*process.*could not be safely reaped/,
			);
			assert.ok(
				await pollUntil(
					async () => !plugin.isPidAlive(stoppedByNextVersion.pid),
					5000,
					50,
				),
				"the later version stop should still terminate its process",
			);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(orphan.pid), 5000, 50),
				"orphan cleanup should still terminate the recorded process",
			);
			assert.strictEqual(
				plugin.isPidAlive(survivor.pid),
				true,
				"the pidfile-only process must remain alive",
			);
			assert.strictEqual(plugin.readClusterPort(tempDir), 9091);
		} finally {
			for (const child of [survivor, stoppedByNextVersion, orphan]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});

	for (const failedStop of [
		{ name: "nonzero exit", script: "#!/bin/sh\nexit 1\n" },
		{
			name: "spawn error",
			script: "#!/c8ctl-test-missing-c8run-interpreter\nexit 0\n",
		},
	]) {
		test(`rejects a surviving pidfile after a ${failedStop.name} and later stop success`, {
			skip: process.platform === "win32",
		}, async () => {
			const firstVersionDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const secondVersionDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
			const survivor = spawnClusterLauncher(
				join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
			);
			const nextVersion = spawnClusterLauncher(
				join(secondVersionDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
			);

			try {
				await Promise.all(
					[survivor, nextVersion].map((child) => waitForChildStart(child)),
				);
				assert.ok(survivor.pid, "first version process must have a PID");
				assert.ok(nextVersion.pid, "second version process must have a PID");

				mkdirSync(firstVersionDir, { recursive: true });
				mkdirSync(secondVersionDir, { recursive: true });
				writeFileSync(
					join(firstVersionDir, "camunda.process"),
					String(survivor.pid),
				);
				writeFileSync(join(firstVersionDir, C8RUN_BINARY), failedStop.script, {
					mode: 0o755,
				});
				writeFileSync(
					join(secondVersionDir, "camunda.process"),
					String(nextVersion.pid),
				);
				writeFileSync(
					join(secondVersionDir, C8RUN_BINARY),
					`#!/bin/sh\nkill -TERM ${nextVersion.pid}\nwhile kill -0 ${nextVersion.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(join(tempDir, "cluster.active"), "running");
				writeFileSync(join(tempDir, "cluster.version"), "8.10.1");

				await assert.rejects(
					() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }),
					(error: unknown) => {
						assert.ok(error instanceof Error);
						assert.match(
							error.message,
							/Stop incomplete: .*pidfile.*process.*could not be safely reaped/,
						);
						if (failedStop.name === "spawn error") {
							assert.match(error.message, /ENOENT/);
						}
						return true;
					},
				);
				assert.ok(
					await pollUntil(
						async () => !plugin.isPidAlive(nextVersion.pid),
						5000,
						50,
					),
					"the later version stop should terminate its process",
				);
				assert.strictEqual(
					plugin.isPidAlive(survivor.pid),
					true,
					"the first version's pidfile-only process must remain alive",
				);
			} finally {
				for (const child of [survivor, nextVersion]) {
					if (child.pid && plugin.isPidAlive(child.pid)) {
						try {
							process.kill(child.pid, "SIGKILL");
						} catch {
							// already gone
						}
					}
				}
			}
		});
	}

	for (const failedStop of [
		{ name: "nonzero exit", script: "#!/bin/sh\nexit 1\n" },
		{
			name: "spawn error",
			script: "#!/c8ctl-test-missing-c8run-interpreter\nexit 0\n",
		},
	]) {
		test(`rescans pidfiles created after a ${failedStop.name}`, {
			skip: process.platform === "win32",
		}, async () => {
			const firstVersionDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const secondVersionDir = join(tempDir, "c8run-8.10.2", "c8run-8.10.2");
			const original = spawnClusterLauncher(
				join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
			);
			const survivor = spawnClusterLauncher(
				join(firstVersionDir, "camunda-zeebe-8.10.1", "bin", "camunda"),
			);
			const nextVersion = spawnClusterLauncher(
				join(secondVersionDir, "camunda-zeebe-8.10.2", "bin", "camunda"),
			);
			const secondStopStarted = join(tempDir, "second-stop-started");
			const releaseSecondStop = join(tempDir, "release-second-stop");
			let stopError: unknown;
			let stopPromise: Promise<void> | undefined;

			try {
				await Promise.all(
					[original, survivor, nextVersion].map((child) =>
						waitForChildStart(child),
					),
				);
				assert.ok(original.pid, "first version process must have a PID");
				assert.ok(survivor.pid, "late pidfile process must have a PID");
				assert.ok(nextVersion.pid, "second version process must have a PID");

				const originalPidfile = join(firstVersionDir, "camunda.process");
				const latePidfile = join(firstVersionDir, "late.process");
				mkdirSync(firstVersionDir, { recursive: true });
				mkdirSync(secondVersionDir, { recursive: true });
				writeFileSync(originalPidfile, String(original.pid));
				writeFileSync(join(firstVersionDir, C8RUN_BINARY), failedStop.script, {
					mode: 0o755,
				});
				writeFileSync(
					join(secondVersionDir, "camunda.process"),
					String(nextVersion.pid),
				);
				writeFileSync(
					join(secondVersionDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${secondStopStarted}"\nwhile [ ! -f "${releaseSecondStop}" ]; do sleep 0.01; done\nkill -TERM ${nextVersion.pid}\nwhile kill -0 ${nextVersion.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
					{ mode: 0o755 },
				);
				writeFileSync(join(tempDir, "cluster.active"), "running");
				writeFileSync(join(tempDir, "cluster.version"), "8.10.1");

				stopPromise = plugin
					.stopC8Run({ cacheDir: tempDir, version: "8.10.1" }, false, {
						timeoutMs: 1000,
					})
					.then(
						() => {},
						(error: unknown) => {
							stopError = error;
						},
					);
				assert.ok(
					await pollUntil(async () => existsSync(secondStopStarted), 5000, 25),
					"the later version stop must start after the first failure",
				);
				const originalExit = new Promise<void>((resolveExit) => {
					original.once("exit", () => resolveExit());
				});
				original.kill("SIGTERM");
				await originalExit;
				writeFileSync(latePidfile, String(survivor.pid));
				writeFileSync(releaseSecondStop, "continue");
				await stopPromise;

				assert.ok(
					stopError instanceof Error,
					"stop must fail when a live pidfile appears after the initial snapshot",
				);
				assert.match(stopError.message, /Stop incomplete/);
				assert.strictEqual(plugin.isPidAlive(survivor.pid), true);
				const recovered = plugin.readRunningClusterRecord(tempDir);
				assert.ok(recovered);
				const trackedSurvivor = recovered.pidfileSurvivors.find(
					(entry: { pid: number }) => entry.pid === survivor.pid,
				);
				assert.ok(trackedSurvivor, "the late process must remain tracked");
				assert.strictEqual(
					trackedSurvivor.signalable,
					false,
					"a late pidfile must not confer reaper ownership",
				);
				assert.ok(
					!plugin.liveRecordedPids(tempDir).includes(survivor.pid),
					"the late process must not become a reaper target",
				);
			} finally {
				if (!existsSync(releaseSecondStop)) {
					writeFileSync(releaseSecondStop, "continue");
				}
				if (stopPromise) await stopPromise;
				for (const child of [original, survivor, nextVersion]) {
					if (child.pid && plugin.isPidAlive(child.pid)) {
						try {
							process.kill(child.pid, "SIGKILL");
						} catch {
							// already gone
						}
					}
				}
			}
		});
	}

	test("continues after a reused PID makes c8run stop a no-op", {
		skip: process.platform === "win32",
	}, async () => {
		const runningBinaryDir = join(tempDir, "c8run-8.10.5", "c8run-8.10.5");
		const unrelatedChild = spawnIdleNode();
		const clusterChild = spawnClusterLauncher(
			join(runningBinaryDir, "camunda-zeebe-8.10.5", "bin", "camunda"),
		);

		try {
			await Promise.all(
				[unrelatedChild, clusterChild].map((child) => waitForChildStart(child)),
			);
			assert.ok(unrelatedChild.pid, "unrelated child must have a PID");
			assert.ok(clusterChild.pid, "cluster child must have a PID");
			const currentSignature = plugin.processStartSignature(unrelatedChild.pid);
			assert.ok(currentSignature, "unrelated child should have a signature");

			const staleBinaryDir = join(tempDir, "c8run-8.10", "c8run-8.10.10");
			mkdirSync(staleBinaryDir, { recursive: true });
			mkdirSync(runningBinaryDir, { recursive: true });
			const staleStopMarker = join(tempDir, "stale-version-stopped");
			const stalePidfile = join(staleBinaryDir, "camunda.process");
			writeFileSync(stalePidfile, String(unrelatedChild.pid));
			writeFileSync(
				join(staleBinaryDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${staleStopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(
				join(runningBinaryDir, "camunda.process"),
				String(clusterChild.pid),
			);
			writeFileSync(
				join(runningBinaryDir, C8RUN_BINARY),
				`#!/bin/sh\nkill -TERM ${clusterChild.pid}\nwhile kill -0 ${clusterChild.pid} 2>/dev/null; do sleep 0.05; done\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.10",
				pids: [unrelatedChild.pid],
				signatures: {
					[unrelatedChild.pid]: `previous-${currentSignature}`,
				},
			});

			assert.strictEqual(
				plugin.isVersionInstanceRunning(tempDir, "8.10"),
				false,
				"a reused PID must not make its stale version appear live",
			);

			const stopped = await plugin.stopC8Run(
				{
					cacheDir: tempDir,
					version: "8.10",
				},
				false,
				{ timeoutMs: 300 },
			);

			assert.ok(
				await pollUntil(
					async () => !plugin.isPidAlive(clusterChild.pid),
					5000,
					50,
				),
				"the cluster process should be stopped",
			);
			assert.strictEqual(stopped, "8.10.5");
			assert.strictEqual(
				existsSync(staleStopMarker),
				false,
				"a version with only a reused PID must not be stopped",
			);
			assert.strictEqual(
				existsSync(stalePidfile),
				false,
				"the proven-stale pidfile should be retired",
			);
			assert.strictEqual(
				plugin.isPidAlive(unrelatedChild.pid),
				true,
				"the unrelated process that reused the PID must not be killed",
			);
			assert.strictEqual(
				plugin.hasRunningClusterPidfiles(tempDir),
				false,
				"a stale pidfile must not keep the stopped cluster marked as running",
			);
			assert.strictEqual(
				await plugin.waitForClusterExit(tempDir, {
					timeoutMs: 50,
					intervalMs: 10,
				}),
				true,
				"purge readiness must ignore the proven-stale PID",
			);
		} finally {
			for (const child of [unrelatedChild, clusterChild]) {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		}
	});
});
