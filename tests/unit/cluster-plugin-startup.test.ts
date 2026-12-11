/** Unit tests for the cluster plugin (default-plugins/cluster) */

import assert from "node:assert";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	liveSelfRecord,
	plugin,
	SIGNATURE_DEADLINE_MS,
	setFetch,
	spawnIdleNode,
	waitForChildStart,
} from "../utils/cluster-plugin-test-helpers.ts";
import { mockProcessExit } from "../utils/mocks.ts";
import { pollUntil, pollUntilValue } from "../utils/polling.ts";

describe("Cluster Plugin – live PID record fixture", () => {
	test("waits for a signature after a transient lookup failure", async () => {
		const queriedPids: number[] = [];
		const record = await liveSelfRecord({
			version: "8.8",
			pid: 1234,
			canFingerprint: true,
			signatureOf: (pid) => {
				queriedPids.push(pid);
				return queriedPids.length === 1 ? null : "fixture-start";
			},
		});

		assert.deepStrictEqual(record, {
			version: "8.8",
			pids: [1234],
			signatures: { 1234: "fixture-start" },
		});
		assert.deepStrictEqual(queriedPids, [1234, 1234]);
	});

	test("fails explicitly when the signature acquisition deadline expires", async () => {
		await assert.rejects(
			liveSelfRecord({
				pid: 1234,
				canFingerprint: true,
				signatureOf: () => null,
				timeoutMs: 0,
			}),
			/timed out waiting for process start signature for PID 1234/,
		);
	});

	test("uses an unsigned record only on platforms without fingerprint support", async () => {
		const record = await liveSelfRecord({
			pid: 1234,
			canFingerprint: false,
			signatureOf: () =>
				assert.fail("Unsupported platforms must not query a signature"),
		});
		assert.deepStrictEqual(record, {
			version: "8.9",
			pids: [1234],
			signatures: {},
		});
	});
});

describe("Cluster Plugin – legacy cluster marker migration", () => {
	test("migrates marker version and port into the durable record, then removes the markers", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
		writeFileSync(join(tempDir, "cluster.port"), "9091\n");

		try {
			assert.deepStrictEqual(plugin.readRunningClusterRecord(tempDir), {
				version: "8.10.1",
				pids: [],
				signatures: {},
				pidfileSurvivors: [],
				port: 9091,
			});
			for (const marker of [
				"cluster.active",
				"cluster.version",
				"cluster.port",
			]) {
				assert.equal(existsSync(join(tempDir, marker)), false, marker);
			}
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("keeps the durable record authoritative while migrating missing state", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9.1",
			pids: [],
			signatures: {},
			port: 8081,
		});
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
		writeFileSync(join(tempDir, "cluster.port"), "9091");

		try {
			assert.deepStrictEqual(plugin.readRunningClusterRecord(tempDir), {
				version: "8.9.1",
				pids: [],
				signatures: {},
				pidfileSurvivors: [],
				port: 8081,
			});
			for (const marker of [
				"cluster.active",
				"cluster.version",
				"cluster.port",
			]) {
				assert.equal(existsSync(join(tempDir, marker)), false, marker);
			}
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

describe("Cluster Plugin – start spawn errors", () => {
	test("prints the c8run spawn error when the launcher cannot be executed", {
		skip: process.platform === "win32",
	}, async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		const installDir = join(tempDir, "c8run-8.8.0");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(installDir, C8RUN_BINARY), "not executable", {
			mode: 0o644,
		});

		const previousCacheDir = process.env.C8RUN_CACHE_DIR;
		const originalError = console.error;
		const originalLog = console.log;
		const captured: string[] = [];
		process.env.C8RUN_CACHE_DIR = tempDir;
		console.error = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["start", "8.8.0"]).catch(() => {});
		} finally {
			restoreExit();
			console.error = originalError;
			console.log = originalLog;
			if (previousCacheDir === undefined) delete process.env.C8RUN_CACHE_DIR;
			else process.env.C8RUN_CACHE_DIR = previousCacheDir;
			rmSync(tempDir, { recursive: true, force: true });
		}

		assert.ok(
			captured.some((line) => line.includes("Failed to spawn c8run:")),
			"should include the launcher spawn error",
		);
	});

	test("clears a stale PID record before spawning a replacement cluster", {
		skip:
			process.platform === "win32" ||
			!plugin.platformSupportsProcessSignature(),
	}, async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		const version = "8.8.0";
		const installDir = join(tempDir, `c8run-${version}`);
		const pidfile = join(installDir, "camunda.process");
		const recordPath = join(tempDir, "cluster.pids");
		const recordStateAtSpawn = join(tempDir, "record-state-at-spawn");
		const child = spawnIdleNode();
		const previousCacheDir = process.env.C8RUN_CACHE_DIR;
		const originalError = console.error;
		const originalLog = console.log;
		process.env.C8RUN_CACHE_DIR = tempDir;
		console.error = () => {};
		console.log = () => {};
		const restoreExit = mockProcessExit();

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "spawned child must have a PID");
			const pid = child.pid;
			const priorRecord = await liveSelfRecord({ version, pid });
			const priorSignature = priorRecord.signatures[pid];

			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			plugin.writeRunningClusterRecord(tempDir, {
				version,
				pids: [pid],
				signatures: { [pid]: `${priorSignature}-previous-owner` },
			});
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\nif [ -f "${recordPath}" ]; then printf present > "${recordStateAtSpawn}"; else printf cleared > "${recordStateAtSpawn}"; fi\nexit 1\n`,
				{ mode: 0o755 },
			);

			await plugin.commands.cluster(["start", version]).catch(() => {});

			assert.strictEqual(
				readFileSync(recordStateAtSpawn, "utf-8"),
				"cleared",
				"a replacement must not inherit a stale PID signature if startup is interrupted",
			);
		} finally {
			restoreExit();
			console.error = originalError;
			console.log = originalLog;
			if (previousCacheDir === undefined) delete process.env.C8RUN_CACHE_DIR;
			else process.env.C8RUN_CACHE_DIR = previousCacheDir;
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// clusterStatus
// ---------------------------------------------------------------------------

describe("Cluster Plugin – clusterStatus", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalLog = console.log;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		originalFetch = globalThis.fetch;
		// Default stub: health endpoint not reachable
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new Error("Connection refused");
			},
			writable: true,
			configurable: true,
		});
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("reports stopped when no marker file and health unreachable", async () => {
		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(output.includes("stopped"), "Should report stopped status");
	});

	test("includes start hint when stopped", async () => {
		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("c8ctl cluster start"),
			"Should hint at start command",
		);
	});

	test("reports running when health endpoint is UP", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({ ok: true, json: async () => ({ status: "UP" }) }),
			writable: true,
			configurable: true,
		});

		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(output.includes("running"), "Should report running status");
	});

	test("includes connection URLs when cluster is running", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({ ok: true, json: async () => ({ status: "UP" }) }),
			writable: true,
			configurable: true,
		});

		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(output.includes("Operate"), "Should list Operate URL");
		assert.ok(output.includes("Tasklist"), "Should list Tasklist URL");
		assert.ok(output.includes("Zeebe"), "Should list Zeebe endpoints");
		assert.ok(
			output.includes("demo / demo"),
			"Should mention default credentials",
		);
	});

	test("reports version from marker file when available", async () => {
		// Write marker files
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.9.0-alpha5");

		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({ ok: true, json: async () => ({ status: "UP" }) }),
			writable: true,
			configurable: true,
		});

		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("8.9.0-alpha5"),
			"Should display the running version",
		);
	});

	test('reports "starting or unresponsive" when marker exists but health unreachable', async () => {
		writeFileSync(join(tempDir, "cluster.active"), "running");

		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("starting or unresponsive"),
			"Should report starting/unresponsive status",
		);
	});

	// #560 — a live PID record with no active marker and an unreachable health
	// endpoint is the orphaned-process case (install dir replaced/removed while
	// running). Status must surface it as "running (untracked)" with recovery
	// guidance rather than reporting the live cluster as stopped.
	test('reports "running (untracked)" with a stop hint for an orphaned process (live record, no marker)', async () => {
		// Live recorded PID (our own), no marker; beforeEach's fetch stub keeps
		// the health endpoint unreachable.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());

		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("running (untracked)"),
			'Should report "running (untracked)" status for an orphaned process',
		);
		assert.ok(
			output.includes("c8ctl cluster stop"),
			"Should surface the cluster stop recovery hint",
		);
		assert.ok(
			output.includes("8.9"),
			"Should display the version resolved from the durable record",
		);
	});

	// #560 — an orphaned process can still serve the health endpoint while
	// holding its ports. Status must still flag it as untracked (with the stop
	// hint) even when healthy, while retaining the connection URLs.
	test('reports "running (untracked)" with URLs AND a stop hint when an orphan is healthy', async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({ ok: true, json: async () => ({ status: "UP" }) }),
			writable: true,
			configurable: true,
		});
		// Live recorded PID (our own), no marker → untracked, and health is UP.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());

		await plugin.clusterStatus(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("running (untracked)"),
			"untracked must take precedence over a healthy probe",
		);
		assert.ok(output.includes("Operate"), "healthy URLs are still surfaced");
		assert.ok(
			output.includes("c8ctl cluster stop"),
			"the recovery hint is shown even for a healthy orphan",
		);
	});

	// #560 — `--json` consumers must get the SAME orphan recovery guidance the
	// text renderer prints, otherwise a machine-readable status reports
	// "running (untracked)" with no actionable instruction.
	test('emits a "recovery" field in JSON mode for an untracked orphan (and none when tracked)', async () => {
		const originalC8ctl = globalThis.c8ctl;
		const payloads: Record<string, unknown>[] = [];
		globalThis.c8ctl = {
			// @ts-expect-error — partial Logger mock for testing
			getLogger: () => ({
				mode: "json",
				json: (obj: Record<string, unknown>) => payloads.push(obj),
				info: () => {},
				warn: () => {},
				error: () => {},
				debug: () => {},
			}),
		};
		try {
			// Orphan: live recorded PID, no marker, health unreachable.
			plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
			await plugin.clusterStatus(tempDir);
			assert.strictEqual(payloads.length, 1, "JSON status emitted once");
			assert.strictEqual(payloads[0].status, "running (untracked)");
			const recovery = payloads[0].recovery;
			assert.ok(
				typeof recovery === "string" && recovery.includes("c8ctl cluster stop"),
				"JSON orphan status must carry the stop recovery instruction",
			);

			// Tracked/stopped: no record, no marker → no recovery field.
			payloads.length = 0;
			plugin.clearRunningClusterRecord(tempDir);
			await plugin.clusterStatus(tempDir);
			assert.strictEqual(payloads.length, 1, "JSON status emitted once");
			assert.strictEqual(payloads[0].status, "stopped");
			assert.strictEqual(
				payloads[0].recovery,
				undefined,
				"a non-orphan JSON status must not carry a recovery field",
			);
		} finally {
			globalThis.c8ctl = originalC8ctl;
		}
	});
});

// ---------------------------------------------------------------------------
// listInstalledVersions
// ---------------------------------------------------------------------------

describe("Cluster Plugin – listInstalledVersions", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalFetch = globalThis.fetch;
		// Alias discovery runs even with nothing installed; keep it offline.
		setFetch(async () => {
			throw new TypeError("fetch failed");
		});
		plugin._resetDynamicAliasCache();
		originalLog = console.log;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		setFetch(originalFetch);
		plugin._resetDynamicAliasCache();
	});

	test("reports no versions when cache dir is empty", async () => {
		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No versions installed"),
			"Should report no versions",
		);
	});

	test("reports no versions when cache dir does not exist", async () => {
		await plugin.listInstalledVersions(join(tempDir, "nonexistent"));
		const output = captured.join("\n");
		assert.ok(
			output.includes("No versions installed"),
			"Should report no versions for missing dir",
		);
	});

	test("lists installed version directories", async () => {
		mkdirSync(join(tempDir, "c8run-8.8"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.9"), { recursive: true });

		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		assert.ok(output.includes("8.8"), "Should list installed version 8.8");
		assert.ok(output.includes("8.9"), "Should list installed version 8.9");
	});

	test("sorts versions numerically (8.9 before 8.10)", async () => {
		mkdirSync(join(tempDir, "c8run-8.10"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.9"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.6"), { recursive: true });

		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		const idx6 = output.indexOf("8.6");
		const idx9 = output.indexOf("8.9");
		const idx10 = output.indexOf("8.10");
		assert.ok(idx6 < idx9, "8.6 should appear before 8.9");
		assert.ok(idx9 < idx10, "8.9 should appear before 8.10");
	});

	test("always shows version aliases section", async () => {
		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("Version aliases"),
			"Should show version aliases section",
		);
		assert.ok(/alpha\s+→/.test(output), "Should show alpha alias");
		assert.ok(/stable\s+→/.test(output), "Should show stable alias");
	});
});

// ---------------------------------------------------------------------------
// cluster command – status and list subcommands via commands export
// ---------------------------------------------------------------------------

describe("Cluster Plugin – status and list subcommands", () => {
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		captured = [];
		originalLog = console.log;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		originalFetch = globalThis.fetch;
		// Default: health not reachable
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new Error("Connection refused");
			},
			writable: true,
			configurable: true,
		});
	});

	afterEach(() => {
		console.log = originalLog;
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("status subcommand does not print usage", async () => {
		await plugin.commands.cluster(["status"]);
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"status subcommand should not print usage",
		);
	});

	test("list subcommand does not print usage", async () => {
		await plugin.commands.cluster(["list"]);
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"list subcommand should not print usage",
		);
	});

	test("usage mentions status subcommand", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("status"),
			'Usage should mention "status" subcommand',
		);
	});

	test("usage mentions list subcommand", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("list"),
			'Usage should mention "list" subcommand',
		);
	});

	test("usage mentions logs subcommand", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("logs"),
			'Usage should mention "logs" subcommand',
		);
	});

	test("usage mentions list-remote subcommand", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("list-remote"),
			'Usage should mention "list-remote" subcommand',
		);
	});

	test("usage mentions install subcommand", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("install"),
			'Usage should mention "install" subcommand',
		);
	});

	test("usage mentions delete subcommand", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("delete"),
			'Usage should mention "delete" subcommand',
		);
	});

	test("usage shows stable as default alias", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		assert.ok(
			output.includes("default: stable"),
			"Usage should show stable as the default",
		);
	});

	test("stop usage does not show a [<version>] argument", async () => {
		await plugin.commands.cluster([]);
		const output = captured.join("\n");
		// The stop line should just be 'c8ctl cluster stop' with no version arg
		const stopLine = output.split("\n").find((l) => l.includes("cluster stop"));
		assert.ok(stopLine, "Should have a stop usage line");
		assert.ok(
			!stopLine?.includes("[<version>]"),
			"stop usage should not show [<version>]",
		);
	});
});

// ---------------------------------------------------------------------------
// hasRunningClusterPidfiles
// ---------------------------------------------------------------------------

describe("Cluster Plugin – hasRunningClusterPidfiles", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("returns false when cache dir does not exist", () => {
		const result = plugin.hasRunningClusterPidfiles(
			join(tempDir, "nonexistent"),
		);
		assert.strictEqual(result, false);
	});

	test("returns false when no version directories exist", () => {
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	test("returns false when .process files contain invalid PIDs", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), "not-a-number");
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	test("returns false when .process files reference non-running PIDs", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		// Use a PID that almost certainly does not exist
		writeFileSync(join(versionDir, "camunda.process"), "999999999");
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	test("returns true when a .process file references the current process PID", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		// Use our own PID — guaranteed to be running
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, true);
	});

	test("detects live descendants after a stale PID in a multi-PID file", () => {
		const stalePid = 999_999_999;
		assert.equal(plugin.isPidAlive(stalePid), false);
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(
			join(versionDir, "camunda.process"),
			`${stalePid}\n${process.pid}\n${process.pid}`,
		);

		assert.deepStrictEqual(plugin.collectPidfilePids(tempDir), [
			stalePid,
			process.pid,
		]);
		assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
	});

	test("ignores a pidfile PID when its recorded signature proves reuse", {
		skip: !plugin.platformSupportsProcessSignature(),
	}, async () => {
		const signature = await pollUntilValue(
			async () => plugin.processStartSignature(process.pid) || undefined,
			SIGNATURE_DEADLINE_MS,
			100,
			"process start signature for reused PID fixture",
		);
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));

		assert.strictEqual(
			plugin.hasLivePidfileProcesses(
				tempDir,
				"8.8",
				new Map([[process.pid, `${signature}-previous`]]),
			),
			false,
		);
	});

	test("ignores non-.process files", () => {
		const versionDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.log"), String(process.pid));
		const result = plugin.hasRunningClusterPidfiles(tempDir);
		assert.strictEqual(result, false);
	});

	// #560 — the durable PID record must keep a running instance visible even
	// after its install dir (and its .process pidfiles) is replaced/removed.
	test("returns true from the durable PID record when the install dir is gone", async () => {
		// No c8run-* dirs at all — only the cache-root record, referencing a
		// live PID (our own). This is the orphaned-process scenario.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), true);
	});

	test("returns false from the durable PID record when its PIDs are dead", () => {
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [999999999],
		});
		assert.strictEqual(plugin.hasRunningClusterPidfiles(tempDir), false);
	});
});

// ---------------------------------------------------------------------------
// #560 — durable running-cluster PID record & orphan reaping
// ---------------------------------------------------------------------------

describe("Cluster Plugin – running-cluster PID record (#560)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("write/read/clear round-trips the record", () => {
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);

		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [111, 222, 111],
		});
		const record = plugin.readRunningClusterRecord(tempDir);
		assert.strictEqual(record.version, "8.9");
		// De-duplicated, positive integers only.
		assert.deepStrictEqual([...record.pids].sort(), [111, 222]);

		plugin.clearRunningClusterRecord(tempDir);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("isVersionInstanceRunning is true from a live .process pidfile", () => {
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), true);
	});

	test("isVersionInstanceRunning is true from the record after the install dir is removed", async () => {
		// No install dir; only the durable record attributes a live PID to 8.9.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), true);
		// A different version is not implicated by that record.
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.8"), false);
	});

	test("purgeInstalledVersion refuses to remove a running version's install dir", () => {
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		writeFileSync(join(versionDir, "camunda.process"), String(process.pid));

		assert.throws(
			() => plugin.purgeInstalledVersion({ cacheDir: tempDir, version: "8.9" }),
			/still running/i,
		);
		// The install dir must survive the refused purge.
		assert.strictEqual(existsSync(versionDir), true);
	});

	test("stopC8Run reaps an orphaned process the record still tracks after its install dir is gone", async () => {
		// A real, long-lived child stands in for the orphaned Java process.
		const child = spawnIdleNode();
		await waitForChildStart(child);

		try {
			assert.ok(child.pid, "spawned child must have a PID");
			// Markers + record survive; the install dir (and its binary) does NOT,
			// exactly as when a running version's cache dir is replaced/removed.
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ pid: child.pid }),
			);

			assert.strictEqual(plugin.isPidAlive(child.pid), true);

			const stopped = await plugin.stopC8Run({
				cacheDir: tempDir,
				version: "8.9",
			});

			// The orphan is terminated…
			await pollUntil(async () => !plugin.isPidAlive(child.pid), 5000, 50);
			assert.strictEqual(plugin.isPidAlive(child.pid), false);
			// …markers and the record are cleaned up…
			assert.strictEqual(existsSync(join(tempDir, "cluster.active")), false);
			assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
			// …and stop reports the version it stopped.
			assert.strictEqual(stopped, "8.9");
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

	test("stopC8Run escalates to SIGKILL when a recorded process ignores SIGTERM", async () => {
		const child = spawn(
			process.execPath,
			[
				"-e",
				'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1e9)',
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		// The handler is installed before "ready" is written, so SIGTERM is
		// guaranteed to be ignored once the child reports readiness.
		await new Promise<void>((resolveReady, rejectReady) => {
			child.stdout?.once("data", () => resolveReady());
			child.once("error", rejectReady);
		});

		try {
			assert.ok(child.pid, "spawned child must have a PID");
			plugin.writeRunningClusterRecord(
				tempDir,
				await liveSelfRecord({ pid: child.pid }),
			);

			await plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" });

			assert.strictEqual(plugin.isPidAlive(child.pid), false);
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

	// #560 — a rolling `install` must refuse to replace a version's install dir
	// while an instance started from it is still running (only the durable PID
	// record, not a pidfile, may witness it). Otherwise the in-place upgrade
	// orphans the process and frees none of its ports.
	test("ensureC8RunInstalled rejects a rolling update while a live PID record exists, leaving the install intact", async () => {
		const installDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(installDir, { recursive: true });
		// A c8run binary so isC8RunInstalled() is true and findC8RunBinaryPath resolves.
		writeFileSync(join(installDir, C8RUN_BINARY), "#!/bin/sh\n");
		const config = { cacheDir: tempDir, version: "8.9", checkForUpdates: true };
		// Stored ETag differs from the (stubbed) remote ETag → an update is available.
		plugin.storeETag(config, "old-etag");
		// The durable record is the ONLY witness that the version is still running
		// (no .process pidfile), exactly the orphan-prevention path under test.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());

		const originalFetch = globalThis.fetch;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				headers: { get: (h: string) => (h === "etag" ? "new-etag" : null) },
			}),
			writable: true,
			configurable: true,
		});
		try {
			await assert.rejects(
				() => plugin.ensureC8RunInstalled(config),
				/still running/i,
			);
			// The install dir must survive the refused rolling update.
			assert.strictEqual(existsSync(join(installDir, C8RUN_BINARY)), true);
		} finally {
			Object.defineProperty(globalThis, "fetch", {
				value: originalFetch,
				writable: true,
				configurable: true,
			});
		}
	});

	// #560/#568 — the download/extract fallback must also refuse to run over a
	// live instance. When the install dir exists but its binary is missing,
	// isC8RunInstalled() is false, so the rolling-update guard is skipped and
	// control falls through to download/extract, which would extract into the
	// live version dir and overwrite files under the running cluster.
	test("ensureC8RunInstalled refuses to (re)install over a running instance whose binary is missing", async () => {
		const installDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(installDir, { recursive: true });
		// Deliberately NO c8run binary → isC8RunInstalled() is false.
		// A live instance is still attributed to 8.9 via the durable record.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		const config = { cacheDir: tempDir, version: "8.9" };

		await assert.rejects(
			() => plugin.ensureC8RunInstalled(config),
			/still running/i,
		);
		// The refusal fires before any download/extract, so the dir is untouched.
		assert.strictEqual(existsSync(installDir), true);
	});

	// #560 — the PID-reuse guard: a recorded PID is only honoured when its
	// captured start signature still matches, so a reused numeric PID is not
	// mistaken for the original cluster process.
	test("recordedPidIsLive honours a matching signature and rejects a mismatch", () => {
		const sig = plugin.processStartSignature(process.pid);
		if (sig) {
			// Platform can fingerprint: the real signature matches (live), a
			// deliberately wrong one does not (treated as a reused PID → not live).
			assert.strictEqual(plugin.recordedPidIsLive(process.pid, sig), true);
			assert.strictEqual(
				plugin.recordedPidIsLive(process.pid, `${sig}-tampered-mismatch`),
				false,
			);
		} else {
			// Platform cannot fingerprint (e.g. unsupported OS): degrade to a
			// liveness-only check so a real orphan is never stranded.
			assert.strictEqual(
				plugin.recordedPidIsLive(process.pid, "unverifiable"),
				true,
			);
		}
		// A dead PID is never live, regardless of any recorded signature.
		assert.strictEqual(plugin.recordedPidIsLive(999999999, "whatever"), false);
	});

	// #568 — a recorded entry with NO signature is trusted (liveness only) ONLY
	// where the platform cannot fingerprint. On a fingerprinting platform our
	// writer always signs live PIDs, so a signature-less entry can only be a
	// stale/legacy/hand-edited cluster.pids and must be rejected rather than risk
	// signalling a reused, unrelated process.
	test("recordedPidIsLive rejects a signature-less live PID on fingerprinting platforms", () => {
		const canFingerprint = plugin.platformSupportsProcessSignature();
		const live = plugin.recordedPidIsLive(process.pid, undefined);
		if (canFingerprint) {
			assert.strictEqual(
				live,
				false,
				"a signature-less record entry must not be trusted where fingerprinting is available",
			);
		} else {
			assert.strictEqual(
				live,
				true,
				"where no PID can carry a signature, degrade to liveness-only so a real orphan is never stranded",
			);
		}
	});

	test("does not reap a recorded PID when its current signature cannot be read", {
		skip: process.platform === "win32",
	}, async () => {
		const child = spawnIdleNode();
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await waitForChildStart(child);
			assert.ok(child.pid, "the recorded process must have a PID");
			const pid = child.pid;
			const mockBinDir = join(tempDir, "signature-mock-bin");
			const signatureAvailable = join(tempDir, "signature-available");
			mkdirSync(mockBinDir, { recursive: true });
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

			const signature = plugin.processStartSignature(pid);
			assert.ok(signature, "the initial process identity must be captured");
			const installDir = join(tempDir, "c8run-8.9", "c8run-8.9");
			const pidfile = join(installDir, "camunda.process");
			const stopMarker = join(tempDir, "stop-started");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(pidfile, String(pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [pid],
				signatures: { [pid]: signature },
			});
			rmSync(signatureAvailable);

			assert.strictEqual(plugin.processStartSignature(pid), null);
			assert.strictEqual(
				plugin.recordedPidIsLive(pid, signature),
				false,
				"an unavailable current signature is not positive identity proof",
			);
			assert.deepStrictEqual(
				plugin.liveRecordedPids(tempDir),
				[pid],
				"an unknown identity must remain visible for a later safe retry",
			);
			assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 0);
			assert.strictEqual(plugin.isPidAlive(pid), true);
			await assert.rejects(
				() => plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" }),
				/Stop incomplete/,
			);
			assert.deepStrictEqual(
				plugin.liveRecordedPids(tempDir),
				[pid],
				"stop must retain an unknown process instead of reporting success",
			);
			assert.strictEqual(existsSync(stopMarker), false);
			assert.strictEqual(existsSync(pidfile), true);

			writeFileSync(signatureAvailable, "");
			assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 1);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(pid), 5000, 50),
				"the process may be reaped after its recorded identity is verified",
			);
		} finally {
			if (originalPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = originalPath;
			}
			os.platform = originalPlatform;
			syncBuiltinESMExports();
			if (child.pid && plugin.isPidAlive(child.pid)) {
				try {
					process.kill(child.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});

	// #568 — the same enforcement observed end-to-end: a signature-less durable
	// record must not keep a version "running" on a fingerprinting platform.
	test("isVersionInstanceRunning ignores a signature-less record on fingerprinting platforms", () => {
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [process.pid],
		});
		const expected = !plugin.platformSupportsProcessSignature();
		assert.strictEqual(
			plugin.isVersionInstanceRunning(tempDir, "8.9"),
			expected,
		);
	});

	test("liveRecordedPids drops a recorded PID whose start signature no longer matches", () => {
		const sig = plugin.processStartSignature(process.pid);
		if (!sig) {
			// Signature-based discrimination is not available on this platform;
			// the guard degrades to liveness-only, which other tests already cover.
			return;
		}
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [process.pid],
			signatures: { [process.pid]: `${sig}-reused-pid` },
		});
		// The PID is alive but its signature mismatches → it is NOT ours.
		assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), false);
	});

	test("stopC8Run does not terminate a live PID whose recorded signature no longer matches", async () => {
		// A real, long-lived child stands in for an unrelated process that reused
		// the recorded numeric PID after the original cluster process exited.
		const child = spawnIdleNode();
		await waitForChildStart(child);

		try {
			const sig = plugin.processStartSignature(child.pid);
			if (!sig || child.pid == null) {
				// Cannot fingerprint on this platform — skip; the liveness-only
				// fallback is intentional and covered elsewhere.
				return;
			}
			const pid = child.pid;
			writeFileSync(join(tempDir, "cluster.active"), "running");
			writeFileSync(join(tempDir, "cluster.version"), "8.9");
			// Recorded with a signature that will NOT match the live child.
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [pid],
				signatures: { [pid]: `${sig}-stale-reused` },
			});

			await plugin.stopC8Run({ cacheDir: tempDir, version: "8.9" });

			// The unrelated process must be left untouched…
			assert.strictEqual(plugin.isPidAlive(child.pid), true);
			// …and the now-unmatched record is cleared (no live recorded PIDs).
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

	// #560 — the start call site itself must persist the durable record. Drive
	// the snapshot function used at that call site with a live child's pidfile
	// and assert the cache-root record captures the live PID and its signature,
	// so a regression that drops this snapshot cannot pass unnoticed.
	test("recordRunningClusterPids snapshots the live PID and its signature from the install dir", () => {
		const child = spawnIdleNode();
		return waitForChildStart(child)
			.then(() => {
				if (child.pid == null) {
					throw new Error("spawned child has no PID");
				}
				const pid = child.pid;
				const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
				mkdirSync(versionDir, { recursive: true });
				writeFileSync(join(versionDir, "camunda.process"), String(pid));

				plugin.recordRunningClusterPids({ cacheDir: tempDir, version: "8.9" });

				const record = plugin.readRunningClusterRecord(tempDir);
				assert.strictEqual(record.version, "8.9");
				assert.ok(
					record.pids.includes(pid),
					"the record must contain the live PID from the install dir",
				);
				const sig = plugin.processStartSignature(pid);
				if (sig) {
					assert.strictEqual(
						record.signatures?.[pid],
						sig,
						"the record must capture the live PID's start signature",
					);
				}
			})
			.finally(() => {
				if (child.pid && plugin.isPidAlive(child.pid)) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			});
	});

	// #560 — a record with no version attribution must never expose its PIDs;
	// otherwise a malformed cluster.pids could aim `cluster stop` at an
	// unrelated live process.
	test("readRunningClusterRecord rejects a record with no version even when it has PIDs", () => {
		writeFileSync(
			join(tempDir, "cluster.pids"),
			JSON.stringify({ version: null, pids: [process.pid] }),
		);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);
	});

	// #560 — cleanup / no-running paths must retire a stale record (no live
	// PIDs) but keep one that still tracks a live process.
	test("clearStaleRunningClusterRecord drops a dead-PID record but keeps a live one", async () => {
		// Dead PID → the record is stale and must be retired.
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			pids: [999999999],
		});
		plugin.clearStaleRunningClusterRecord(tempDir);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);

		// Live PID → the record must survive.
		plugin.writeRunningClusterRecord(tempDir, await liveSelfRecord());
		plugin.clearStaleRunningClusterRecord(tempDir);
		assert.notStrictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	// #560 — a record whose version fails the path-traversal guard must be
	// treated as unusable, so `cluster stop` never interpolates a traversal
	// version into a binary path.
	test("readRunningClusterRecord rejects a record whose version fails validateVersionSpec", () => {
		writeFileSync(
			join(tempDir, "cluster.pids"),
			JSON.stringify({ version: "foo/../../tmp", pids: [process.pid] }),
		);
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		assert.deepStrictEqual(plugin.liveRecordedPids(tempDir), []);

		// A well-formed version is still accepted.
		writeFileSync(
			join(tempDir, "cluster.pids"),
			JSON.stringify({ version: "8.9.5", pids: [process.pid] }),
		);
		assert.strictEqual(
			plugin.readRunningClusterRecord(tempDir)?.version,
			"8.9.5",
		);
	});

	// #560 — termination is gated on the recorded start signature, not bare
	// numeric liveness: a live PID whose signature no longer matches (PID reuse)
	// must NOT be signalled, and reaping must report it as not-terminated.
	test("reapClusterProcesses never signals a live PID whose recorded signature no longer matches", async () => {
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			// Record the live PID but with a signature that cannot match it,
			// standing in for a PID that was reused by an unrelated process.
			plugin.writeRunningClusterRecord(tempDir, {
				version: "8.9",
				pids: [pid],
				signatures: { [pid]: "linux:0-stale-reused" },
			});

			const reaped = await plugin.reapClusterProcesses(tempDir);

			assert.strictEqual(
				reaped,
				0,
				"a signature-mismatched PID must not be reaped",
			);
			assert.strictEqual(
				plugin.isPidAlive(pid),
				true,
				"the unrelated live process must be left untouched",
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

	// #560 — on a platform that can fingerprint processes, a recorded PID must
	// never be persisted without a signature: otherwise a number reused after
	// the process exits would fall back to numeric-only liveness and the reap
	// path could signal an unrelated process.
	test("recordRunningClusterPids records no PID without a signature on a fingerprinting platform", async () => {
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
			mkdirSync(versionDir, { recursive: true });
			writeFileSync(join(versionDir, "camunda.process"), String(pid));

			plugin.recordRunningClusterPids({ cacheDir: tempDir, version: "8.9" });

			const record = plugin.readRunningClusterRecord(tempDir);
			if (plugin.platformSupportsProcessSignature()) {
				for (const recordedPid of record.pids) {
					assert.ok(
						record.signatures?.[recordedPid],
						`recorded PID ${recordedPid} must carry a signature on a fingerprinting platform`,
					);
				}
			}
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

	// #560 — the fingerprinting-capability check must be true on every
	// CI-supported platform (Linux, macOS, Windows), so the record-building path
	// omits un-fingerprintable PIDs rather than degrading to liveness-only.
	test("platformSupportsProcessSignature is true on supported platforms", () => {
		assert.strictEqual(plugin.platformSupportsProcessSignature(), true);
	});

	// #560 — deterministic coverage for the null-signature branch: a PID that is
	// live at record time but whose fingerprint cannot be captured (the process
	// exited in the capture window, or `ps` failed) must be OMITTED on a
	// fingerprinting platform, never persisted without a signature. The signature
	// source is injected so the branch is exercised without racing a real exit.
	test("recordRunningClusterPids omits a live PID whose signature cannot be captured", async () => {
		if (!plugin.platformSupportsProcessSignature()) {
			return; // liveness-only fallback platform: no signature branch to exercise
		}
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
			mkdirSync(versionDir, { recursive: true });
			writeFileSync(join(versionDir, "camunda.process"), String(pid));

			// Signature capture forced to fail for a genuinely live PID.
			plugin.recordRunningClusterPids(
				{ cacheDir: tempDir, version: "8.9" },
				{ signatureOf: () => null },
			);
			const omitted = plugin.readRunningClusterRecord(tempDir);
			assert.ok(
				!omitted.pids.includes(pid),
				"a live PID with no capturable signature must be omitted",
			);

			// With a signature the same live PID is recorded and carries it.
			plugin.recordRunningClusterPids(
				{ cacheDir: tempDir, version: "8.9" },
				{ signatureOf: () => "stub-signature" },
			);
			const kept = plugin.readRunningClusterRecord(tempDir);
			assert.ok(
				kept.pids.includes(pid),
				"a fingerprintable live PID must be recorded",
			);
			assert.strictEqual(kept.signatures?.[pid], "stub-signature");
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

	// A fingerprint query that fails or times out once on a LIVE process (a slow
	// PowerShell/CIM call on a loaded Windows runner) must not leave the process
	// out of the stop record: stop only reaps recorded PIDs, so a dropped PID is
	// orphaned. The signature source is injected so the transient failure is
	// deterministic.
	test("recordRunningClusterPids retries a transient signature failure so stop still reaps the process", async () => {
		if (!plugin.platformSupportsProcessSignature()) {
			return; // liveness-only fallback platform: no signature branch to exercise
		}
		const child = spawnIdleNode();
		try {
			await waitForChildStart(child);
			if (child.pid == null) {
				throw new Error("spawned child has no PID");
			}
			const pid = child.pid;
			const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
			mkdirSync(versionDir, { recursive: true });
			writeFileSync(join(versionDir, "camunda.process"), String(pid));

			let calls = 0;
			plugin.recordRunningClusterPids(
				{ cacheDir: tempDir, version: "8.9" },
				{
					signatureOf: (candidate: number) => {
						calls += 1;
						return calls === 1 ? null : plugin.processStartSignature(candidate);
					},
					signatureRetryDelayMs: 1,
				},
			);

			assert.strictEqual(calls, 2, "the failed query must be retried once");
			const record = plugin.readRunningClusterRecord(tempDir);
			assert.ok(
				record.pids.includes(pid),
				"a live PID whose first signature query failed must still be recorded",
			);
			assert.ok(
				record.signatures?.[pid],
				"the recorded PID must carry a signature",
			);

			assert.strictEqual(await plugin.reapClusterProcesses(tempDir), 1);
			assert.ok(
				await pollUntil(async () => !plugin.isPidAlive(pid), 10_000, 50),
				"the recorded process must be terminated by the stop backstop",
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

	// The retry is only for a process that is still alive: a PID that is gone is
	// a final answer, and a signature that never materialises is still never
	// persisted as a bare PID (that would re-open the PID-reuse hazard).
	test("recordRunningClusterPids does not retry a dead PID and never records an unsigned one", () => {
		if (!plugin.platformSupportsProcessSignature()) {
			return;
		}
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		const deadPid = 2 ** 22 + 12345;
		assert.strictEqual(plugin.isPidAlive(deadPid), false);
		writeFileSync(join(versionDir, "camunda.process"), String(deadPid));

		let calls = 0;
		plugin.recordRunningClusterPids(
			{ cacheDir: tempDir, version: "8.9" },
			{
				signatureOf: () => {
					calls += 1;
					return null;
				},
				signatureRetryDelayMs: 1,
				skipEmpty: true,
			},
		);

		assert.strictEqual(calls, 1, "a dead PID must not be retried");
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});
});
