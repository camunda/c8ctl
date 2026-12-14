/**
 * Unit tests for the cluster plugin (default-plugins/cluster)
 */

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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	installNetworkGuard,
	liveSelfRecord,
	plugin,
	spawnIdleNode,
	waitForChildStart,
} from "../utils/cluster-plugin.ts";
import { mockProcessExit } from "../utils/mocks.ts";
import { pollUntil } from "../utils/polling.ts";

installNetworkGuard();

describe("Cluster Plugin – stripTrailingSlashes", () => {
	test("removes trailing separators without altering long internal separator runs", () => {
		const internalSeparatorRun = `${"/".repeat(50_000)}child`;

		assert.strictEqual(
			plugin.stripTrailingSlashes(internalSeparatorRun),
			internalSeparatorRun,
		);
		assert.strictEqual(plugin.stripTrailingSlashes("path///"), "path");
		assert.strictEqual(plugin.stripTrailingSlashes("////"), "");
	});
});

// ---------------------------------------------------------------------------
// metadata
// ---------------------------------------------------------------------------

describe("Cluster Plugin – metadata", () => {
	test('has name "cluster"', () => {
		assert.strictEqual(plugin.metadata.name, "cluster");
	});

	test("has a description", () => {
		assert.ok(
			typeof plugin.metadata.description === "string" &&
				plugin.metadata.description.length > 0,
			"metadata.description should be a non-empty string",
		);
	});

	test('declares the "cluster" command', () => {
		assert.ok(
			plugin.metadata.commands.cluster,
			'Should declare a "cluster" command',
		);
	});

	test("cluster command has a description", () => {
		const cmd = plugin.metadata.commands.cluster;
		assert.ok(
			typeof cmd.description === "string" && cmd.description.length > 0,
			"cluster command should have a non-empty description",
		);
	});

	test("cluster command is a passthrough command so the host delivers its flags", () => {
		// A bare-function command only receives parsed positionals; --purge,
		// --debug, --c8-version and c8run's own secrets flags would be dropped.
		const cmd = plugin.metadata.commands.cluster;
		assert.strictEqual(cmd.passthrough, true);
		assert.ok(
			typeof cmd.passthroughHint === "string" && cmd.passthroughHint.length > 0,
			"passthrough requires a non-empty passthroughHint",
		);
		assert.strictEqual(
			cmd.flags,
			undefined,
			"passthrough and declared flags are mutually exclusive",
		);
	});

	test("cluster command declares a secrets subcommand", () => {
		const subcommands = plugin.metadata.commands.cluster.subcommands;
		assert.ok(
			subcommands.some((s: { name: string }) => s.name === "secrets"),
			'subcommands should include "secrets"',
		);
	});

	test("cluster command provides examples", () => {
		const examples = plugin.metadata.commands.cluster.examples;
		assert.ok(Array.isArray(examples), "examples should be an array");
		assert.ok(examples.length >= 2, "Should have at least two examples");

		for (const ex of examples) {
			assert.ok(
				typeof ex.command === "string" && ex.command.length > 0,
				"Each example must have a command",
			);
			assert.ok(
				typeof ex.description === "string" && ex.description.length > 0,
				"Each example must have a description",
			);
		}
	});

	test("examples include start, stop, status, list, logs, list-remote, install, delete, and purge commands", () => {
		const examples = plugin.metadata.commands.cluster.examples;
		const cmds = examples.map((e: { command: string }) => e.command);
		assert.ok(
			cmds.some((c: string) => c.includes("start")),
			"Should have a start example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("stop")),
			"Should have a stop example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("status")),
			"Should have a status example",
		);
		assert.ok(
			cmds.some(
				(c: string) => c.includes(" list") && !c.includes("list-remote"),
			),
			"Should have a list example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("logs")),
			"Should have a logs example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("list-remote")),
			"Should have a list-remote example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("install")),
			"Should have an install example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("delete")),
			"Should have a delete example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("purge")),
			"Should have a purge example",
		);
	});
});

// ---------------------------------------------------------------------------
// commands export
// ---------------------------------------------------------------------------

describe("Cluster Plugin – commands export", () => {
	test('exports a commands object with a "cluster" key', () => {
		assert.ok(plugin.commands, "Should export commands");
		assert.ok(
			typeof plugin.commands.cluster === "function",
			'"cluster" should be a function',
		);
	});
});

// ---------------------------------------------------------------------------
// cluster command – usage / argument handling
// ---------------------------------------------------------------------------

describe("Cluster Plugin – command usage output", () => {
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		captured = [];
		originalLog = console.log;
		originalFetch = globalThis.fetch;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		// Stub fetch so usage tests never hit the network
		globalThis.fetch = async () => {
			throw new Error("offline");
		};
		plugin._resetDynamicAliasCache();
	});

	afterEach(() => {
		console.log = originalLog;
		globalThis.fetch = originalFetch;
		plugin._resetDynamicAliasCache();
	});

	test("prints usage when called with no arguments", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(output.includes("Usage"), "Should print usage header");
		assert.ok(output.includes("start"), 'Usage should mention "start"');
		assert.ok(output.includes("stop"), 'Usage should mention "stop"');
	});

	test("prints usage and fails when called with an invalid subcommand", async () => {
		const originalExitCode = process.exitCode;
		try {
			await plugin.commands.cluster(["invalid"]);
			assert.equal(process.exitCode, 1);
			assert.ok(captured.join("\n").includes("Usage"));
		} finally {
			process.exitCode = originalExitCode;
		}
	});

	test("usage mentions version option", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("--c8-version"),
			"Should document --c8-version flag",
		);
	});

	test("usage mentions --debug flag", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(output.includes("--debug"), "Should document --debug flag");
	});

	test("usage mentions secrets subcommand", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("secrets"),
			'Should document "secrets" subcommand',
		);
	});

	test("usage contains examples", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("Examples"),
			"Should contain an Examples section",
		);
	});

	test("usage lists version aliases", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("Version aliases:"),
			"Should contain a Version aliases section",
		);
		assert.ok(
			/^\s+alpha\s+→/m.test(output),
			"Should list the alpha alias with arrow separator",
		);
		assert.ok(
			/^\s+stable\s+→/m.test(output),
			"Should list the stable alias with arrow separator",
		);
	});
});

// ---------------------------------------------------------------------------
// parsePluginArgs
// ---------------------------------------------------------------------------

describe("Cluster Plugin – parsePluginArgs", () => {
	test("returns null subcommand with no args", () => {
		const result = plugin.parsePluginArgs([]);
		assert.strictEqual(result.subcommand, null);
		assert.strictEqual(result.version, null);
		assert.strictEqual(result.debug, false);
	});

	test("parses start subcommand", () => {
		const result = plugin.parsePluginArgs(["start"]);
		assert.strictEqual(result.subcommand, "start");
	});

	test("parses stop subcommand", () => {
		const result = plugin.parsePluginArgs(["stop"]);
		assert.strictEqual(result.subcommand, "stop");
	});

	test("parses positional version after subcommand", () => {
		const result = plugin.parsePluginArgs(["start", "8.8"]);
		assert.strictEqual(result.subcommand, "start");
		assert.strictEqual(result.version, "8.8");
	});

	test("parses --c8-version flag", () => {
		const result = plugin.parsePluginArgs(["start", "--c8-version", "8.8"]);
		assert.strictEqual(result.subcommand, "start");
		assert.strictEqual(result.version, "8.8");
	});

	test("parses --c8-version=<value> form", () => {
		const result = plugin.parsePluginArgs(["start", "--c8-version=8.8"]);
		assert.strictEqual(result.version, "8.8");
	});

	test("throws when --c8-version= has an empty value", () => {
		assert.throws(
			() => plugin.parsePluginArgs(["start", "--c8-version="]),
			/Missing value for --c8-version/,
		);
	});

	test("parses --debug flag", () => {
		const result = plugin.parsePluginArgs(["start", "--debug"]);
		assert.strictEqual(result.debug, true);
	});

	test("parses --purge flag", () => {
		const result = plugin.parsePluginArgs(["stop", "--purge"]);
		assert.strictEqual(result.subcommand, "stop");
		assert.strictEqual(result.purge, true);
	});

	test("purge defaults to false when flag absent", () => {
		const result = plugin.parsePluginArgs(["stop"]);
		assert.strictEqual(result.purge, false);
	});

	test("--disable-connectors combines with --port and a version", () => {
		const result = plugin.parsePluginArgs([
			"start",
			"--disable-connectors",
			"8.10",
			"--port",
			"9091",
		]);
		assert.strictEqual(result.version, "8.10");
		assert.deepStrictEqual(result.startArgs, [
			"--disable-connectors",
			"--port",
			"9091",
		]);
	});

	test("rejects --disable-connectors outside the start subcommand", () => {
		for (const sub of ["stop", "status", "install"]) {
			assert.throws(
				() => plugin.parsePluginArgs([sub, "--disable-connectors"]),
				/--disable-connectors can only be used with the start subcommand/,
			);
		}
	});

	test("throws when --c8-version has no value (end of args)", () => {
		assert.throws(
			() => plugin.parsePluginArgs(["--c8-version"]),
			/Missing value for --c8-version/,
		);
	});

	test("throws when --c8-version is followed by another flag", () => {
		assert.throws(
			() => plugin.parsePluginArgs(["--c8-version", "--debug"]),
			/Missing value for --c8-version/,
		);
	});

	test("throws when --c8-version value is another flag after subcommand", () => {
		assert.throws(
			() => plugin.parsePluginArgs(["start", "--c8-version", "--debug"]),
			/Missing value for --c8-version/,
		);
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
				`#!/bin/sh\nif grep -q previous-owner "${recordPath}"; then printf present > "${recordStateAtSpawn}"; else printf cleared > "${recordStateAtSpawn}"; fi\nexit 1\n`,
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
// flushStartHints
// ---------------------------------------------------------------------------

describe("Cluster Plugin – flushStartHints", () => {
	test("waits for pending start hints before a failed start exits", async () => {
		const printed: string[] = [];
		const config = {
			_aliasHintPromise: new Promise<void>((resolve) =>
				setTimeout(() => {
					printed.push("alias hint");
					resolve();
				}, 20),
			),
			_hintPromise: Promise.resolve().then(() => {
				printed.push("rolling hint");
			}),
		};

		await plugin.flushStartHints(config, 1000);

		assert.deepStrictEqual(printed.sort(), ["alias hint", "rolling hint"]);
	});

	test("gives up after the timeout when a hint never settles", async () => {
		const config = { _aliasHintPromise: new Promise(() => {}) };
		const started = Date.now();

		await plugin.flushStartHints(config, 50);

		assert.ok(
			Date.now() - started < 1000,
			"must not block the failed start beyond the timeout",
		);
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
		writeFileSync(join(tempDir, "cluster.version"), "8.9");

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
// new subcommands via commands export
// ---------------------------------------------------------------------------

describe("Cluster Plugin – logs, list-remote, install, delete subcommands", () => {
	let captured: string[];
	let originalLog: typeof console.log;
	let originalWarn: typeof console.warn;
	let originalError: typeof console.error;
	let originalFetch: typeof globalThis.fetch;
	let originalCacheDir: string | undefined;
	let tempCacheDir: string;

	beforeEach(() => {
		captured = [];
		originalLog = console.log;
		originalWarn = console.warn;
		originalError = console.error;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.warn = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		// Redirect the plugin to an empty temp cache dir so the `logs`
		// subcommand does not spawn `tail -f` against a real running
		// cluster on the developer's machine (which would leak and hang
		// the test runner).
		originalCacheDir = process.env.C8RUN_CACHE_DIR;
		tempCacheDir = mkdtempSync(join(tmpdir(), "c8ctl-test-cache-"));
		process.env.C8RUN_CACHE_DIR = tempCacheDir;
		originalFetch = globalThis.fetch;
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
		console.warn = originalWarn;
		console.error = originalError;
		if (originalCacheDir === undefined) {
			delete process.env.C8RUN_CACHE_DIR;
		} else {
			process.env.C8RUN_CACHE_DIR = originalCacheDir;
		}
		if (existsSync(tempCacheDir)) {
			rmSync(tempCacheDir, { recursive: true, force: true });
		}
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("log subcommand does not print usage", async () => {
		await plugin.commands.cluster(["log"]);
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"log subcommand should not print usage",
		);
	});

	test("logs subcommand does not print usage", async () => {
		await plugin.commands.cluster(["logs"]);
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"logs subcommand should not print usage",
		);
	});

	test("list-remote subcommand does not print usage", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["list-remote"]).catch(() => {});
		} finally {
			restoreExit();
		}
		// If we got here without "Usage:" in output, the subcommand was recognized
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"list-remote subcommand should not print usage",
		);
	});

	test("delete subcommand does not print usage", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["delete", "8.8"]).catch(() => {});
		} finally {
			restoreExit();
		}
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"delete subcommand should not print usage",
		);
	});

	test("install subcommand does not print usage", async () => {
		const restoreExit = mockProcessExit();
		// The stubbed fetch fails every download attempt; keep the retries but
		// not their real backoff, which made this test take 14 s (#1008).
		const originalRetryDelay = process.env.C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS;
		process.env.C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS = "1";

		try {
			await plugin.commands.cluster(["install", "8.8"]).catch(() => {});
		} finally {
			restoreExit();
			if (originalRetryDelay === undefined) {
				delete process.env.C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS;
			} else {
				process.env.C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS = originalRetryDelay;
			}
		}
		const output = captured.join("\n");
		assert.ok(
			!output.includes("Usage:"),
			"install subcommand should not print usage",
		);
	});

	test("install without version exits with error", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["install"]).catch(() => {});
		} finally {
			restoreExit();
		}
		const output = captured.join("\n");
		assert.ok(
			output.includes("specify a version"),
			"install without version should prompt for one",
		);
	});

	test("delete without version exits with error", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["delete"]).catch(() => {});
		} finally {
			restoreExit();
		}
		const output = captured.join("\n");
		assert.ok(
			output.includes("specify a version"),
			"delete without version should prompt for one",
		);
	});

	test("--purge on non-stop subcommand exits with error", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["start", "--purge"]).catch(() => {});
		} finally {
			restoreExit();
		}
		const output = captured.join("\n");
		assert.ok(
			output.includes("--purge can only be used with the stop subcommand"),
			"--purge on start should error",
		);
	});

	// c8run stop only signals the processes; Java may keep running for a while.
	// stop --purge must wait for them to exit instead of refusing to purge.
	// Builds a cache dir with runtime data and a cluster process (a shell that
	// takes ~1s to exit after TERM) recorded via a .process pidfile. Resolves
	// only once the shell has installed its TERM trap.
	async function setupStopPurgeFixture({
		killOnStop,
	}: {
		killOnStop: boolean;
	}) {
		const cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-stop-purge-"));
		const installDir = join(cacheDir, "c8run-8.9", "c8run-8.9.1");
		const componentMetadata = join(
			installDir,
			"camunda-zeebe-8.9.1",
			"bin",
			"camunda",
		);
		const dataDirs = [
			join(installDir, "camunda-data"),
			join(installDir, "camunda-zeebe-8.9.1", "data"),
		];
		for (const d of dataDirs) mkdirSync(d, { recursive: true });
		const readyFile = join(cacheDir, "ready");
		mkdirSync(dirname(componentMetadata), { recursive: true });
		writeFileSync(
			componentMetadata,
			`#!/bin/sh\ntrap "sleep 1; exit 0" TERM\ntouch "${readyFile}"\nwhile :; do sleep 0.1; done\n`,
			{ mode: 0o755 },
		);
		const slow = spawn(componentMetadata, [], { stdio: "ignore" });
		const pid = slow.pid;
		assert.ok(pid, "slow process should have a pid");
		const ready = await pollUntil(async () => existsSync(readyFile), 5000, 20);
		assert.ok(ready, "slow process should install its TERM trap");
		writeFileSync(join(installDir, "camunda.process"), String(pid));
		writeFileSync(join(cacheDir, "cluster.active"), "running");
		writeFileSync(join(cacheDir, "cluster.version"), "8.9");
		// Fake c8run: signals the process like the real `c8run stop`, or does nothing.
		writeFileSync(
			join(installDir, C8RUN_BINARY),
			`#!/bin/sh\n${killOnStop ? `kill -TERM ${pid}\n` : ""}exit 0\n`,
			{ mode: 0o755 },
		);
		return { cacheDir, dataDirs, slow };
	}

	test("stop --purge waits for a slow-shutting-down cluster and then purges", {
		skip: process.platform === "win32",
	}, async () => {
		const { cacheDir, dataDirs, slow } = await setupStopPurgeFixture({
			killOnStop: true,
		});
		const prevCacheDir = process.env.C8RUN_CACHE_DIR;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		const restoreExit = mockProcessExit();
		try {
			await plugin.commands.cluster(["stop", "--purge"]).catch(() => {});
		} finally {
			restoreExit();
			if (prevCacheDir === undefined) delete process.env.C8RUN_CACHE_DIR;
			else process.env.C8RUN_CACHE_DIR = prevCacheDir;
			slow.kill("SIGKILL");
		}
		const purged = dataDirs.every((d) => !existsSync(d));
		rmSync(cacheDir, { recursive: true, force: true });
		assert.ok(purged, "runtime data must be purged after stop --purge");
	});

	test("stop --purge keeps data and hints at manual purge when the cluster does not exit in time", {
		skip: process.platform === "win32",
	}, async () => {
		// c8run stop does nothing here, so the process stays alive past the timeout.
		const { cacheDir, dataDirs, slow } = await setupStopPurgeFixture({
			killOnStop: false,
		});
		const prevCacheDir = process.env.C8RUN_CACHE_DIR;
		const prevWait = process.env.C8CTL_STOP_WAIT_TIMEOUT_MS;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		process.env.C8CTL_STOP_WAIT_TIMEOUT_MS = "300";
		let exitCode: number | string | null | undefined;
		const restoreExit = mockProcessExit((code) => {
			exitCode = code;
		});
		try {
			await plugin.commands.cluster(["stop", "--purge"]).catch(() => {});
		} finally {
			restoreExit();
			if (prevCacheDir === undefined) delete process.env.C8RUN_CACHE_DIR;
			else process.env.C8RUN_CACHE_DIR = prevCacheDir;
			if (prevWait === undefined) delete process.env.C8CTL_STOP_WAIT_TIMEOUT_MS;
			else process.env.C8CTL_STOP_WAIT_TIMEOUT_MS = prevWait;
			slow.kill("SIGKILL");
		}
		const kept = dataDirs.every((d) => existsSync(d));
		assert.strictEqual(exitCode, 1, "should exit non-zero");
		const output = captured.join("\n");
		rmSync(cacheDir, { recursive: true, force: true });
		assert.ok(
			kept,
			"runtime data must not be purged while processes are alive",
		);
		assert.ok(
			output.includes("c8ctl cluster purge 8.9"),
			"should hint at the manual purge command",
		);
	});

	test("secrets subcommand with no verb exits with a usage error", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["secrets"]).catch(() => {});
		} finally {
			restoreExit();
		}
		const output = captured.join("\n");
		assert.ok(
			output.includes("usage: c8ctl cluster secrets"),
			"should print a secrets-specific usage error",
		);
	});

	test("secrets subcommand exits with an install hint when nothing is installed", async () => {
		const restoreExit = mockProcessExit();

		try {
			await plugin.commands.cluster(["secrets", "list"]).catch(() => {});
		} finally {
			restoreExit();
		}
		const output = captured.join("\n");
		assert.ok(
			output.includes("No c8run installed locally"),
			"should point the user at cluster install",
		);
		assert.ok(
			output.includes("c8ctl cluster install"),
			"should suggest the install command",
		);
	});
});

describe("Cluster Plugin – extractStartupSummary", () => {
	const SUMMARY = [
		"- Operate:                http://localhost:8080/operate",
		"- Tasklist:               http://localhost:8080/tasklist",
		"",
		"Run `./c8run help` to see available commands and options.",
	].join("\n");

	test("returns the summary when nothing follows it", () => {
		const raw = `System Version Information\n...\n${SUMMARY}\n`;
		assert.strictEqual(plugin.extractStartupSummary(raw), SUMMARY);
	});

	test("strips ANSI SGR codes from the returned summary", () => {
		const raw = `System Version Information\n...\n\u001b[90m${SUMMARY}\u001b[0m\n`;
		assert.strictEqual(plugin.extractStartupSummary(raw), SUMMARY);
	});

	test("cuts the c8run log lines that follow the summary", () => {
		// c8run prints the summary once Camunda is healthy, then keeps
		// logging to stderr while Connectors starts — dumping that tail
		// looks like a second startup.
		const raw = `${SUMMARY}\n\n-------------------------------------------\n\u001b[90m9:57AM\u001b[0m \u001b[32mINF\u001b[0m Started process: /tmp/c8run/connectors.process pid=31924\n9:57AM INF All processes are running and healthy, exiting script...\n`;
		const extracted = plugin.extractStartupSummary(raw);
		assert.ok(extracted.startsWith("- Operate:"), extracted);
		assert.ok(
			extracted.includes("-------------------------------------------"),
			extracted,
		);
		assert.ok(!extracted.includes("INF"), extracted);
		assert.ok(!extracted.includes("exiting script"), extracted);
	});

	test("returns null without the summary marker", () => {
		assert.strictEqual(plugin.extractStartupSummary("no summary here"), null);
	});
});

describe("Cluster Plugin – withForwardedYes", () => {
	// --yes/-y are c8ctl GLOBAL flags: the passthrough host consumes them
	// (ctx.yes) and strips them from the args, so the plugin restores the one
	// c8run verb documented to take it.
	test("re-adds --yes to `secrets delete` when the host saw --yes", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["delete", "API_KEY"], { yes: true }),
			["delete", "API_KEY", "--yes"],
		);
	});

	test("does nothing when --yes was not passed", () => {
		const tail = ["delete", "API_KEY"];
		assert.strictEqual(plugin.withForwardedYes(tail, { yes: false }), tail);
		assert.strictEqual(plugin.withForwardedYes(tail, undefined), tail);
	});

	test("never appends --yes to a verb other than delete", () => {
		const tail = ["list"];
		assert.strictEqual(plugin.withForwardedYes(tail, { yes: true }), tail);
	});

	test("finds the verb behind a leading --c8-version", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["--c8-version", "8.9", "delete", "K"], {
				yes: true,
			}),
			["--c8-version", "8.9", "delete", "K", "--yes"],
		);
		assert.deepStrictEqual(
			plugin.withForwardedYes(["--c8-version=8.9", "delete", "K"], {
				yes: true,
			}),
			["--c8-version=8.9", "delete", "K", "--yes"],
		);
	});

	test("does not duplicate a --yes / -y that is already present", () => {
		const a = ["delete", "K", "--yes"];
		const b = ["delete", "K", "-y"];
		assert.strictEqual(plugin.withForwardedYes(a, { yes: true }), a);
		assert.strictEqual(plugin.withForwardedYes(b, { yes: true }), b);
	});

	test("inserts --yes immediately before a forwarded `--` terminator", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["delete", "K", "--", "literal"], { yes: true }),
			["delete", "K", "--yes", "--", "literal"],
		);
	});

	test("a --yes / -y that only appears after `--` does not count as already present", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["delete", "K", "--", "--yes"], { yes: true }),
			["delete", "K", "--yes", "--", "--yes"],
		);
	});

	test("does not mutate the tail it receives", () => {
		const tail = ["delete", "K"];
		plugin.withForwardedYes(tail, { yes: true });
		assert.deepStrictEqual(tail, ["delete", "K"]);
	});
});
