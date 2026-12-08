/**
 * Unit tests for the cluster plugin (default-plugins/cluster)
 */

import assert from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import {
	after,
	afterEach,
	before,
	beforeEach,
	describe,
	test,
} from "node:test";
import { mockProcessExit } from "../utils/mocks.ts";
import { pollUntil, pollUntilValue } from "../utils/polling.ts";

// @ts-expect-error — JS plugin has no declaration file; typed via runtime shape assertions below
const plugin = await import("../../default-plugins/cluster/c8ctl-plugin.js");

function setFetch(impl: typeof globalThis.fetch) {
	Object.defineProperty(globalThis, "fetch", {
		value: impl,
		writable: true,
		configurable: true,
	});
}

// Unit tests must be hermetic: no test in this suite may reach the Camunda
// Download Center. Tests that exercise network behaviour stub fetch
// themselves; anything else that calls fetch fails loudly instead of
// depending on a live external service.
// Production discovery code catches fetch failures and falls back, so a
// rejection alone would be swallowed. The guard therefore also records each
// attempt, and a root-level afterEach fails the test that made it.
const realFetch = globalThis.fetch;
const unstubbedRequests: string[] = [];
before(() => {
	setFetch(async (input) => {
		unstubbedRequests.push(String(input));
		throw new Error(
			`Unit test attempted a real network request to ${String(input)}; stub globalThis.fetch instead.`,
		);
	});
});
afterEach(() => {
	const attempted = unstubbedRequests.splice(0);
	assert.deepStrictEqual(
		attempted,
		[],
		"test reached the network guard; stub globalThis.fetch instead",
	);
});
after(() => {
	setFetch(realFetch);
});

/**
 * Run `fn` with the Download Center unreachable (every fetch rejects) and
 * return how many requests were attempted.
 */
async function withUnreachableDownloadCenter(
	fn: () => Promise<unknown>,
): Promise<number> {
	const previousFetch = globalThis.fetch;
	let calls = 0;
	setFetch(async () => {
		calls += 1;
		throw new TypeError("fetch failed");
	});
	try {
		await fn();
	} finally {
		setFetch(previousFetch);
	}
	return calls;
}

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

/** Platform-correct binary name: c8run.exe on Windows, c8run elsewhere. */
const C8RUN_BINARY = process.platform === "win32" ? "c8run.exe" : "c8run";

function spawnClusterLauncher(commandLine: string) {
	return spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], {
		argv0: commandLine,
		stdio: "ignore",
	});
}

function spawnShellLauncher(scriptPath: string) {
	mkdirSync(dirname(scriptPath), { recursive: true });
	if (process.platform === "win32") {
		const batchPath = `${scriptPath}.bat`;
		writeFileSync(batchPath, "@echo off\r\nset /p line=\r\n");
		return spawn(
			process.env.ComSpec ?? "cmd.exe",
			["/d", "/s", "/c", `""${batchPath}""`],
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
	}

	writeFileSync(
		scriptPath,
		"#!/bin/sh\nwhile IFS= read -r line; do :; done\n",
		{ mode: 0o755 },
	);
	return spawn(scriptPath, [], { stdio: ["pipe", "ignore", "ignore"] });
}

function mockProcessExecutablePaths(
	pathsByPid: Record<number, string>,
	mockBinDir: string,
) {
	const originalPlatform = os.platform;
	const originalPath = process.env.PATH;
	mkdirSync(mockBinDir, { recursive: true });
	writeFileSync(
		join(mockBinDir, "package.json"),
		JSON.stringify({ type: "commonjs" }),
	);
	const pathsFile = join(mockBinDir, "executable-paths.json");
	writeFileSync(pathsFile, JSON.stringify(pathsByPid));
	writeFileSync(
		join(mockBinDir, "lsof"),
		`#!/usr/bin/env node\nconst { readFileSync } = require("node:fs");\nconst args = process.argv.slice(2);\nconst pid = args[args.indexOf("-p") + 1];\nconst paths = JSON.parse(readFileSync(${JSON.stringify(pathsFile)}, "utf8"));\nif (paths[pid]) process.stdout.write(\`p\${pid}\\nfTXT\\nn\${paths[pid]}\\n\`);\n`,
		{ mode: 0o755 },
	);
	os.platform = () => "darwin";
	syncBuiltinESMExports();
	process.env.PATH = originalPath
		? `${mockBinDir}${delimiter}${originalPath}`
		: mockBinDir;

	return () => {
		if (originalPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = originalPath;
		}
		os.platform = originalPlatform;
		syncBuiltinESMExports();
	};
}

/**
 * Upper bound for obtaining a real process start signature. On Windows each
 * lookup is a blocking `powershell` + CIM call with a 10 s per-call timeout in
 * the plugin, and the first call of a run pays the cold-start cost. A 30 s
 * deadline therefore allowed only three attempts (t=0, 10, 20 s), so a slow
 * runner failed the test without the lookup ever having a fair chance. The
 * signature itself is the readiness signal; this is only a safety net sized to
 * a dozen attempts, so do not tighten it back.
 */
const SIGNATURE_DEADLINE_MS = 120_000;

/**
 * Build a durable running-cluster record for a live PID that `recordedPidIsLive`
 * accepts on BOTH fingerprinting and non-fingerprinting platforms. Since #568 a
 * record entry on a fingerprinting platform MUST carry a start signature to be
 * trusted (a signature-less entry there is treated as a stale/legacy pidfile and
 * rejected), so this captures the real signature where the platform can produce
 * one and degrades to a signature-less record only where it cannot.
 */
async function liveSelfRecord({
	version = "8.9",
	pid = process.pid,
	signatureOf = plugin.processStartSignature,
	canFingerprint = plugin.platformSupportsProcessSignature(),
	timeoutMs = SIGNATURE_DEADLINE_MS,
}: {
	version?: string;
	pid?: number;
	signatureOf?: (pid: number) => string | null;
	canFingerprint?: boolean;
	timeoutMs?: number;
} = {}): Promise<{
	version: string;
	pids: number[];
	signatures: Record<number, string>;
}> {
	// A real signature is the readiness signal. The deadline only bounds setup
	// when Windows CIM/PowerShell is slow; it must never produce an unsigned record.
	const sig = canFingerprint
		? await pollUntilValue(
				async () => signatureOf(pid) || undefined,
				timeoutMs,
				100,
				`process start signature for PID ${pid}`,
			)
		: null;
	const signatures: Record<number, string> = {};
	if (sig) signatures[pid] = sig;
	return {
		version,
		pids: [pid],
		signatures,
	};
}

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
// cluster command – version validation (invalid versions → process.exit)
// ---------------------------------------------------------------------------

describe("Cluster Plugin – version validation", () => {
	test("rejects version with path traversal (..)", () => {
		assert.throws(
			() => plugin.validateVersionSpec("../etc/passwd"),
			/Invalid version string/,
			"Should throw for path traversal version",
		);
	});

	test("rejects version with shell metacharacters", () => {
		assert.throws(
			() => plugin.validateVersionSpec("8.8; rm -rf /"),
			/Invalid version string/,
			"Should throw for version with spaces/semicolons",
		);
	});

	test("rejects version with slashes", () => {
		assert.throws(
			() => plugin.validateVersionSpec("8.8/evil"),
			/Invalid version string/,
			"Should throw for version containing slashes",
		);
	});

	test("accepts valid semver-like version strings", () => {
		const validVersions = [
			"8.8",
			"8.9.0",
			"8.9.0-alpha5",
			"8.8.1-rc1",
			"latest",
			"stable",
		];

		for (const version of validVersions) {
			assert.doesNotThrow(
				() => plugin.validateVersionSpec(version),
				`Version "${version}" should not trigger a validation error`,
			);
		}
	});
});

// ---------------------------------------------------------------------------
// resolveExtractCommand (issue #540 — native Windows extraction)
// ---------------------------------------------------------------------------

describe("Cluster Plugin – resolveExtractCommand", () => {
	const archivePath = "/cache/c8run-8.9.13-windows-x86_64.zip";
	const targetDir = "/cache/c8run-8.9.13";

	test("uses `tar -xf` for a .zip on Windows (no POSIX unzip)", () => {
		const { command, args } = plugin.resolveExtractCommand({
			archivePath,
			targetDir,
			platform: "win32",
		});
		assert.strictEqual(command, "tar");
		assert.deepStrictEqual(args, ["-xf", archivePath, "-C", targetDir]);
	});

	test("uses `unzip -q` for a .zip on macOS", () => {
		const { command, args } = plugin.resolveExtractCommand({
			archivePath: "/cache/c8run-8.9.13-macos-aarch64.zip",
			targetDir,
			platform: "darwin",
		});
		assert.strictEqual(command, "unzip");
		assert.deepStrictEqual(args, [
			"-q",
			"/cache/c8run-8.9.13-macos-aarch64.zip",
			"-d",
			targetDir,
		]);
	});

	test("uses `tar -xzf` for a .tar.gz on Linux", () => {
		const tgz = "/cache/c8run-8.9.13-linux-x86_64.tar.gz";
		const { command, args } = plugin.resolveExtractCommand({
			archivePath: tgz,
			targetDir,
			platform: "linux",
		});
		assert.strictEqual(command, "tar");
		assert.deepStrictEqual(args, ["-xzf", tgz, "-C", targetDir]);
	});

	test("throws on an unsupported archive format", () => {
		assert.throws(
			() =>
				plugin.resolveExtractCommand({
					archivePath: "/cache/c8run.rar",
					targetDir,
					platform: "win32",
				}),
			/Unsupported archive format/,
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

// ---------------------------------------------------------------------------
// findC8RunBinaryPath / isC8RunInstalled / getC8RunBinaryPath
// ---------------------------------------------------------------------------

describe("Cluster Plugin – findC8RunBinaryPath", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("returns null when install dir does not exist", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const result = plugin.findC8RunBinaryPath(config);
		assert.strictEqual(result, null);
	});

	test("returns null when install dir exists but no binary", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		mkdirSync(join(tempDir, "c8run-8.8"), { recursive: true });
		const result = plugin.findC8RunBinaryPath(config);
		assert.strictEqual(result, null);
	});

	test("returns path when binary exists in versioned subdir", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		const result = plugin.findC8RunBinaryPath(config);
		assert.ok(result !== null, "should find binary");
		assert.ok(result?.includes("c8run"), "path should reference binary name");
	});

	test("returns the launcher in an unversioned c8run subdirectory", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const installDir = join(tempDir, "c8run-8.8");
		const binaryPath = join(installDir, "c8run", C8RUN_BINARY);
		mkdirSync(join(installDir, "c8run"), { recursive: true });
		writeFileSync(binaryPath, "");

		assert.strictEqual(plugin.findC8RunBinaryPath(config), binaryPath);
	});

	test("does not accept a directory as the c8run launcher", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const installDir = join(tempDir, "c8run-8.8");
		mkdirSync(join(installDir, C8RUN_BINARY), { recursive: true });
		mkdirSync(join(installDir, "c8run-8.8.1", C8RUN_BINARY), {
			recursive: true,
		});

		assert.strictEqual(plugin.findC8RunBinaryPath(config), null);
	});
});

describe("Cluster Plugin – isC8RunInstalled", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("returns false when not installed", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.strictEqual(plugin.isC8RunInstalled(config), false);
	});

	test("returns true when binary exists", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		assert.strictEqual(plugin.isC8RunInstalled(config), true);
	});
});

describe("Cluster Plugin – getC8RunBinaryPath", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("throws when binary not found", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.throws(
			() => plugin.getC8RunBinaryPath(config),
			/c8run 8\.8 binary not found/,
		);
	});

	test("returns path when binary exists", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		const result = plugin.getC8RunBinaryPath(config);
		assert.ok(
			typeof result === "string" && result.length > 0,
			"should return a non-empty path",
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const previousCacheDir = process.env.C8RUN_CACHE_DIR;
		const originalError = console.error;
		const originalLog = console.log;
		process.env.C8RUN_CACHE_DIR = tempDir;
		console.error = () => {};
		console.log = () => {};
		const restoreExit = mockProcessExit();

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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
// purgeInstalledVersion
// ---------------------------------------------------------------------------

describe("Cluster Plugin – purgeInstalledVersion", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("removes the install dir when it exists", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const installDir = join(tempDir, "c8run-8.8");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(installDir, "dummy"), "");

		plugin.purgeInstalledVersion(config);

		assert.strictEqual(
			existsSync(installDir),
			false,
			"install dir should be removed",
		);
	});

	test("does not throw when install dir does not exist", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.doesNotThrow(() => plugin.purgeInstalledVersion(config));
	});

	test("also removes the stored ETag file when it exists", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"abc123"');
		const etagFile = join(tempDir, "c8run-8.8.etag");
		assert.ok(existsSync(etagFile), "ETag file should exist before purge");

		plugin.purgeInstalledVersion(config);

		assert.strictEqual(
			existsSync(etagFile),
			false,
			"ETag file should be removed by purge",
		);
	});

	test("accepts a custom reason for the log message", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		const installDir = join(tempDir, "c8run-8.8");
		mkdirSync(installDir, { recursive: true });

		// Should not throw when called with reason
		assert.doesNotThrow(() =>
			plugin.purgeInstalledVersion(config, { reason: "as requested" }),
		);

		assert.strictEqual(
			existsSync(installDir),
			false,
			"install dir should be removed",
		);
	});
});

// ---------------------------------------------------------------------------
// readStoredETag / storeETag
// ---------------------------------------------------------------------------

describe("Cluster Plugin – readStoredETag / storeETag", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("readStoredETag returns null when no ETag file exists", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.strictEqual(plugin.readStoredETag(config), null);
	});

	test("storeETag writes and readStoredETag reads back the value", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-value-123"');
		assert.strictEqual(plugin.readStoredETag(config), '"etag-value-123"');
	});

	test("storeETag creates the cache dir if it does not exist", () => {
		const nestedDir = join(tempDir, "nested", "cache");
		const config = { cacheDir: nestedDir, version: "8.8" };
		assert.doesNotThrow(() => plugin.storeETag(config, '"etag"'));
		assert.ok(existsSync(nestedDir), "cache dir should be created");
	});

	test("readStoredETag returns null for empty file", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		writeFileSync(join(tempDir, "c8run-8.8.etag"), "");
		assert.strictEqual(plugin.readStoredETag(config), null);
	});
});

// ---------------------------------------------------------------------------
// hasNewerVersionAvailable
// ---------------------------------------------------------------------------

describe("Cluster Plugin – hasNewerVersionAvailable", () => {
	let tempDir: string;
	let originalFetch: typeof globalThis.fetch;

	// Minimal stub type matching only what the plugin uses
	type FetchStub = (
		url: string,
		init?: RequestInit,
	) => Promise<{ ok: boolean; headers: { get: (h: string) => string | null } }>;

	function stubFetch(impl: FetchStub) {
		// We must replace globalThis.fetch which is typed as readonly in strict TS;
		// Object.defineProperty allows the replacement without an unsafe cast.
		Object.defineProperty(globalThis, "fetch", {
			value: impl,
			writable: true,
			configurable: true,
		});
	}

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("returns false and records ETag when no ETag is stored (upgrade scenario)", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.strictEqual(
			plugin.readStoredETag(config),
			null,
			"no ETag stored initially",
		);

		stubFetch(async () => ({
			ok: true,
			headers: { get: (h: string) => (h === "etag" ? '"etag-initial"' : null) },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"should not trigger re-download on first check",
		);
		assert.strictEqual(
			plugin.readStoredETag(config),
			'"etag-initial"',
			"should record the remote ETag for future checks",
		);
	});

	test("returns false when stored ETag matches remote ETag", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => ({
			ok: true,
			headers: { get: (h: string) => (h === "etag" ? '"etag-abc"' : null) },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(result, false, "same ETag means no new version");
	});

	test("asks for the identity encoding, like the download whose ETag was stored", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		// A server with Vary: Accept-Encoding gives the gzip variant another ETag.
		stubFetch(async (_url, init) => {
			const identity =
				new Headers(init?.headers).get("accept-encoding") === "identity";
			return {
				ok: true,
				headers: {
					get: (h: string) =>
						h === "etag"
							? identity
								? '"etag-abc"'
								: 'W/"etag-abc-gzip"'
							: null,
				},
			};
		});

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"the unchanged archive must not be re-downloaded",
		);
	});

	test("returns true when stored ETag differs from remote ETag", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-old"');

		stubFetch(async () => ({
			ok: true,
			headers: { get: (h: string) => (h === "etag" ? '"etag-new"' : null) },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			true,
			"different ETag means new version available",
		);
	});

	test("returns false when network request fails", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => {
			throw new Error("Network error");
		});

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"network failure should not force a re-download",
		);
	});

	test("returns false when server responds with non-OK status", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => ({ ok: false, headers: { get: () => null } }));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"server error should not force a re-download",
		);
	});

	test("returns false when server provides no ETag or Last-Modified", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => ({
			ok: true,
			headers: { get: () => null },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"no version signal from server should not force re-download",
		);
	});
});

// ---------------------------------------------------------------------------
// ensureC8RunInstalled
// ---------------------------------------------------------------------------

describe("Cluster Plugin – ensureC8RunInstalled", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("returns without error when exact version is already installed", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8.1",
			isRolling: false,
			checkForUpdates: false,
		};
		const binaryDir = join(tempDir, "c8run-8.8.1", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		await assert.doesNotReject(() => plugin.ensureC8RunInstalled(config));
	});

	test("does not purge exact version when already installed (never re-download)", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8.1",
			isRolling: false,
			checkForUpdates: false,
		};
		const installDir = join(tempDir, "c8run-8.8.1");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		await assert.doesNotReject(() => plugin.ensureC8RunInstalled(config));

		assert.strictEqual(
			existsSync(installDir),
			true,
			"exact version install dir should NOT be purged",
		);
	});

	test("does not purge alias install when remote ETag matches stored ETag", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: true,
		};
		const installDir = join(tempDir, "c8run-8.8");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-current"');

		const originalFetch = globalThis.fetch;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				headers: {
					get: (h: string) => (h === "etag" ? '"etag-current"' : null),
				},
			}),
			writable: true,
			configurable: true,
		});

		try {
			await assert.doesNotReject(() => plugin.ensureC8RunInstalled(config));
			assert.strictEqual(
				existsSync(installDir),
				true,
				"install dir should NOT be purged when ETag matches",
			);
		} finally {
			Object.defineProperty(globalThis, "fetch", {
				value: originalFetch,
				writable: true,
				configurable: true,
			});
		}
	});

	test("purgeInstalledVersion removes install dir and ETag file", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: true,
		};
		const installDir = join(tempDir, "c8run-8.8");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-old"');

		assert.strictEqual(
			plugin.isC8RunInstalled(config),
			true,
			"should be installed before test",
		);

		plugin.purgeInstalledVersion(config);

		assert.strictEqual(
			existsSync(installDir),
			false,
			"install dir should be removed",
		);
		assert.strictEqual(
			plugin.readStoredETag(config),
			null,
			"ETag file should be removed",
		);
		assert.strictEqual(
			plugin.isC8RunInstalled(config),
			false,
			"should not be installed after purge",
		);
	});
});

// ---------------------------------------------------------------------------
// parseVersionsFromHtml – dynamic version discovery
// ---------------------------------------------------------------------------

describe("Cluster Plugin – parseVersionsFromHtml", () => {
	test("extracts stable and alpha from a realistic listing", () => {
		// Real-world pattern: 8.7 and 8.8 went GA (have both alpha dirs and X.Y.0/), 8.9 is current alpha
		// Stable = highest minor NOT in the alpha train (8.7/8.8 graduated, 8.9 is alpha-only → stable is 8.8)
		const html = `
      <a href="8.6/">8.6</a>
      <a href="8.6.11/">8.6.11</a>
      <a href="8.7/">8.7</a>
      <a href="8.7.0-alpha5/">8.7.0-alpha5</a>
      <a href="8.7.0/">8.7.0</a>
      <a href="8.8.0-alpha2/">8.8.0-alpha2</a>
      <a href="8.8.0-alpha3/">8.8.0-alpha3</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.8/">8.8</a>
      <a href="8.8.1/">8.8.1</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0-alpha5/">8.9.0-alpha5</a>
      <a href="8.9/">8.9</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.8",
			"stable should be highest minor below the alpha train",
		);
		assert.strictEqual(
			result.alpha,
			"8.9",
			"alpha should be highest minor overall",
		);
	});

	test("when no alphas exist, stable and alpha are the same", () => {
		const html = `
      <a href="8.6/">8.6</a>
      <a href="8.7/">8.7</a>
      <a href="8.8/">8.8</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(result.stable, "8.8");
		assert.strictEqual(result.alpha, "8.8");
	});

	test("handles future major versions correctly", () => {
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.9/">8.9</a>
      <a href="9.0.0-alpha1/">9.0.0-alpha1</a>
      <a href="9.0/">9.0</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.9",
			"stable is highest without alpha dirs",
		);
		assert.strictEqual(result.alpha, "9.0", "alpha is highest overall");
	});

	test("returns null for empty or no-match HTML", () => {
		assert.strictEqual(plugin.parseVersionsFromHtml(""), null);
		assert.strictEqual(
			plugin.parseVersionsFromHtml("<html>no versions</html>"),
			null,
		);
	});

	test("deduplicates minor versions", () => {
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.8/">8.8</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0-alpha2/">8.9.0-alpha2</a>
      <a href="8.9/">8.9</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result);
		assert.strictEqual(result.stable, "8.8");
		assert.strictEqual(result.alpha, "8.9");
	});

	test("graduated alpha: minor with both alphas and GA release is not the alpha train", () => {
		// 8.9 went GA (8.9.0/ exists), so its alpha dirs are historical.
		// With no new alpha train above 8.9, stable = alpha = 8.9.
		const html = `
      <a href="8.6/">8.6</a>
      <a href="8.7/">8.7</a>
      <a href="8.7.0-alpha5/">8.7.0-alpha5</a>
      <a href="8.7.0/">8.7.0</a>
      <a href="8.8/">8.8</a>
      <a href="8.8.0-alpha2/">8.8.0-alpha2</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.8.1/">8.8.1</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0-alpha5/">8.9.0-alpha5</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="8.9/">8.9</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.9",
			"stable should be 8.9 since it has gone GA",
		);
		assert.strictEqual(
			result.alpha,
			"8.9",
			"alpha should be 8.9 (highest minor)",
		);
	});

	test("graduated minor without an X.Y.0 directory is not the alpha train", () => {
		// 8.10 has historical alpha dirs and a published patch release (8.10.4/),
		// but no 8.10.0/ directory. A shipped patch release proves the minor is GA,
		// so stable must resolve to 8.10 rather than falling back to 8.9.
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="8.9.5/">8.9.5</a>
      <a href="8.10/">8.10</a>
      <a href="8.10.0-alpha1/">8.10.0-alpha1</a>
      <a href="8.10.0-alpha2/">8.10.0-alpha2</a>
      <a href="8.10.4/">8.10.4</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.10",
			"stable should be 8.10 since a patch release has shipped",
		);
		assert.strictEqual(result.alpha, "8.10");
	});

	test("alpha-only minor with no release directories stays in the alpha train across two-digit minors", () => {
		// 8.10 only has alpha dirs: it is still the alpha train, and 8.9 (numerically
		// lower, lexically higher) must remain stable.
		const html = `
      <a href="8.9/">8.9</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="8.10/">8.10</a>
      <a href="8.10.0-alpha1/">8.10.0-alpha1</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(result.stable, "8.9");
		assert.strictEqual(result.alpha, "8.10");
	});

	test("graduated alpha with new alpha train above", () => {
		// 8.9 went GA, and 9.0 alphas have started
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="9.0.0-alpha1/">9.0.0-alpha1</a>
      <a href="9.0/">9.0</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.9",
			"stable should be 8.9 (GA, below alpha train)",
		);
		assert.strictEqual(
			result.alpha,
			"9.0",
			"alpha should be 9.0 (highest minor)",
		);
	});
});

// ---------------------------------------------------------------------------
// resolveVersion – alias resolution with preferLocal and background freshness
// ---------------------------------------------------------------------------

describe("Cluster Plugin – resolveVersion", () => {
	let tempDir: string;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-resolve-"));
		originalFetch = globalThis.fetch;
		plugin._resetDynamicAliasCache();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		plugin._resetDynamicAliasCache();
		rmSync(tempDir, { recursive: true, force: true });
	});

	function seedInstalledVersion(cacheDir: string, version: string) {
		// Create a fake c8run installation so readLocalAliasMapping considers the alias valid
		const installDir = join(cacheDir, `c8run-${version}`, `c8run-${version}`);
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(installDir, C8RUN_BINARY), "fake");
	}

	function mockFetchWithVersions(html: string) {
		// @ts-expect-error — mock fetch for testing
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => html,
		});
	}

	function mockFetchOffline() {
		globalThis.fetch = async () => {
			throw new Error("offline");
		};
	}

	test("preferLocal returns cached alias when version is installed", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

		// Remote says stable is 8.9, but preferLocal should return 8.8
		mockFetchWithVersions(`
      <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
    `);

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.8", "should use cached alias, not remote");
	});

	test("offline resolves an alias from the local mapping without any request", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

		let resolved: unknown;
		const fetchCalls = await withUnreachableDownloadCenter(async () => {
			resolved = await plugin.resolveVersion("stable", {
				offline: true,
				cacheDir: tempDir,
			});
		});
		assert.strictEqual(resolved, "8.8");
		assert.strictEqual(fetchCalls, 0, "offline must not query the network");
	});

	test("offline falls back to the bundled alias without any request when nothing is installed", async () => {
		let resolved: unknown;
		const fetchCalls = await withUnreachableDownloadCenter(async () => {
			resolved = await plugin.resolveVersion("stable", {
				offline: true,
				cacheDir: tempDir,
			});
		});
		assert.match(String(resolved), /^\d+\.\d+/);
		assert.strictEqual(fetchCalls, 0, "offline must not query the network");
	});

	test("offline leaves a minor version unchanged", async () => {
		const fetchCalls = await withUnreachableDownloadCenter(async () => {
			assert.strictEqual(
				await plugin.resolveVersion("8.10", {
					offline: true,
					cacheDir: tempDir,
				}),
				"8.10",
			);
		});
		assert.strictEqual(fetchCalls, 0);
	});

	test("without preferLocal, remote takes precedence", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

		mockFetchWithVersions(`
      <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
    `);

		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.9", "should use remote resolution");

		// Cache should also be updated
		const cached = readFileSync(
			join(tempDir, "alias-stable.resolved"),
			"utf-8",
		).trim();
		assert.strictEqual(cached, "8.9", "should update cached alias");
	});

	test("offline with preferLocal falls back to cached alias", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.8", "should use cached alias when offline");
	});

	test("offline without preferLocal falls back to cached alias", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.8",
			"should fall back to cached alias when offline",
		);
	});

	test("offline without a persisted alias uses the package fallback", async () => {
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.10",
			"should use the package fallback when offline without a cached alias",
		);
	});

	test("offline with preferLocal and no persisted alias uses the package fallback", async () => {
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.10",
			"should use the package fallback when starting offline without a cached alias",
		);
	});

	test("non-alias version specs pass through unchanged", async () => {
		const resolved = await plugin.resolveVersion("8.8.5", {
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.8.5", "non-alias should pass through");
	});

	test("preferLocal matches installed minor prefix when alias resolves to rolling version (#431)", async () => {
		// Simulate: alias "stable" → "8.9" (minor/rolling), but installed version is "8.9.5".
		// The cache dir has c8run-8.9.5, NOT c8run-8.9.
		// Current bug: readLocalAliasMapping does an exact match on "8.9" → not found → re-downloads.
		// Fix: should find c8run-8.9.5 because it starts with "8.9."
		const cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		try {
			// Simulate installed version 8.9.5 (full semver directory)
			const installDir = join(cacheDir, "c8run-8.9.5", "c8run-8.9.5");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(join(installDir, C8RUN_BINARY), "fake");

			// Simulate the alias cache: stable → 8.9 (minor version pattern)
			plugin.storeLocalAliasMapping(cacheDir, "stable", "8.9");

			// Remote is unreachable — preferLocal should still find the installed version
			mockFetchOffline();

			const resolved = await plugin.resolveVersion("stable", {
				preferLocal: true,
				cacheDir,
			});
			assert.strictEqual(
				resolved,
				"8.9.5",
				"should find installed 8.9.5 when alias maps to rolling 8.9",
			);
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// checkBackgroundAliasFreshness
// ---------------------------------------------------------------------------

describe("Cluster Plugin – checkBackgroundAliasFreshness", () => {
	let originalFetch: typeof globalThis.fetch;
	let loggedMessages: string[];
	let originalC8ctl: typeof globalThis.c8ctl;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		originalC8ctl = globalThis.c8ctl;
		loggedMessages = [];
		globalThis.c8ctl = {
			// @ts-expect-error — partial Logger mock for testing
			getLogger: () => ({
				info: (msg: string) => loggedMessages.push(msg),
				warn: () => {},
				error: () => {},
				debug: () => {},
			}),
		};
		plugin._resetDynamicAliasCache();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		globalThis.c8ctl = originalC8ctl;
		plugin._resetDynamicAliasCache();
	});

	test("prints hint when remote alias differs from resolved version", async () => {
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => `
        <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
        <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
      `,
		});

		await plugin.checkBackgroundAliasFreshness("stable", "8.8");

		assert.ok(
			loggedMessages.some(
				(m: string) =>
					m.includes("newer") &&
					m.includes("8.9") &&
					m.includes("cluster install"),
			),
			`Should print upgrade hint, got: ${loggedMessages.join("; ")}`,
		);
	});

	test("does not print hint when resolved version is a concrete pin in the same minor (#434)", async () => {
		// Remote alpha train: 8.10 has alpha dirs but no GA yet → alpha alias = 8.10.
		// Local alpha resolved to the concrete pin 8.10.0-alpha1 (same minor line).
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => `
        <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
        <a href="8.10/">8.10</a><a href="8.10.0-alpha1/">8.10.0-alpha1</a>
      `,
		});

		await plugin.checkBackgroundAliasFreshness("alpha", "8.10.0-alpha1");

		assert.strictEqual(
			loggedMessages.filter((m: string) => m.includes("newer")).length,
			0,
			"Should not print upgrade hint when the resolved pin is in the same minor line",
		);
	});

	test("does not print hint when remote alias matches resolved version", async () => {
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => `
        <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
      `,
		});

		await plugin.checkBackgroundAliasFreshness("stable", "8.9");

		assert.strictEqual(
			loggedMessages.filter((m: string) => m.includes("newer")).length,
			0,
			"Should not print upgrade hint when versions match",
		);
	});

	test("advances alias mapping when the newer version is already installed", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
		try {
			plugin.storeLocalAliasMapping(tempDir, "stable", "8.9");
			// 8.10 installed explicitly (e.g. `cluster install 8.10`) as a pinned patch
			const binaryDir = join(tempDir, "c8run-8.10.4", "c8run-8.10.4");
			mkdirSync(binaryDir, { recursive: true });
			writeFileSync(join(binaryDir, C8RUN_BINARY), "");

			// @ts-expect-error — mock fetch: remote says stable is 8.10
			globalThis.fetch = async () => ({
				ok: true,
				text: async () => `
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
          <a href="8.10/">8.10</a><a href="8.10.4/">8.10.4</a>
        `,
			});

			await plugin.checkBackgroundAliasFreshness("stable", "8.9", tempDir);

			const cached = readFileSync(
				join(tempDir, "alias-stable.resolved"),
				"utf-8",
			).trim();
			assert.strictEqual(cached, "8.10");
			assert.ok(
				loggedMessages.some(
					(m: string) =>
						m.includes("8.10") &&
						m.includes("already installed") &&
						m.includes('"c8ctl cluster start stable"') &&
						!m.includes("cluster install"),
				),
				`Should report the promotion, got: ${loggedMessages.join("; ")}`,
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	for (const { layout, dir, alphaResolves } of [
		{
			layout: "pinned",
			dir: ["c8run-8.10.0-alpha1", "c8run-8.10.0-alpha1"],
			alphaResolves: "8.10.0-alpha1",
		},
		{
			// `install alpha` while 8.10 was the alpha train fills the rolling dir with an alpha build
			layout: "rolling dir holding an alpha build",
			dir: ["c8run-8.10", "c8run-8.10.0-alpha1"],
			alphaResolves: "8.10",
		},
	]) {
		test(`stable never advances to or resolves a prerelease install (${layout})`, async () => {
			const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
			const listing = (stableMinor: string) => `
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
          <a href="8.10/">8.10</a><a href="8.10.0-alpha1/">8.10.0-alpha1</a>
          ${stableMinor === "8.10" ? '<a href="8.10.4/">8.10.4</a>' : ""}
        `;
			try {
				plugin.storeLocalAliasMapping(tempDir, "stable", "8.9");
				for (const segments of [["c8run-8.9", "c8run-8.9.29"], dir]) {
					const binaryDir = join(tempDir, ...segments);
					mkdirSync(binaryDir, { recursive: true });
					writeFileSync(join(binaryDir, C8RUN_BINARY), "");
				}

				// @ts-expect-error — mock fetch: remote says stable is 8.10
				globalThis.fetch = async () => ({
					ok: true,
					text: async () => listing("8.10"),
				});
				await plugin.checkBackgroundAliasFreshness("stable", "8.9", tempDir);
				assert.strictEqual(
					readFileSync(join(tempDir, "alias-stable.resolved"), "utf-8").trim(),
					"8.9",
					"only an alpha build of 8.10 is installed",
				);

				// A stable mapping already at 8.10 must not be satisfied by the alpha
				// build either: resolution falls through to remote (stable = 8.9 here).
				plugin.storeLocalAliasMapping(tempDir, "stable", "8.10");
				plugin.storeLocalAliasMapping(tempDir, "alpha", "8.10");
				// @ts-expect-error — mock fetch: 8.10 still alpha-only
				globalThis.fetch = async () => ({
					ok: true,
					text: async () => listing("8.9"),
				});
				plugin._resetDynamicAliasCache();
				assert.strictEqual(
					await plugin.resolveVersion("stable", {
						preferLocal: true,
						cacheDir: tempDir,
					}),
					"8.9",
				);
				// alpha keeps accepting prerelease builds of its minor.
				assert.strictEqual(
					await plugin.resolveVersion("alpha", {
						preferLocal: true,
						cacheDir: tempDir,
					}),
					alphaResolves,
				);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
	}

	test("reports, rather than claims, a promotion it could not persist", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
		try {
			const binaryDir = join(tempDir, "c8run-8.10.4", "c8run-8.10.4");
			mkdirSync(binaryDir, { recursive: true });
			writeFileSync(join(binaryDir, C8RUN_BINARY), "");
			// A directory in place of the alias file makes the write fail.
			mkdirSync(join(tempDir, "alias-stable.resolved"));

			// @ts-expect-error — mock fetch: remote says stable is 8.10
			globalThis.fetch = async () => ({
				ok: true,
				text: async () => `
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
          <a href="8.10/">8.10</a><a href="8.10.4/">8.10.4</a>
        `,
			});

			await plugin.checkBackgroundAliasFreshness("stable", "8.9", tempDir);

			assert.ok(
				loggedMessages.some(
					(m: string) =>
						m.includes("could not be updated") &&
						/cluster start 8\.10\.4$/.test(m),
				),
				`got: ${loggedMessages.join("; ")}`,
			);
			assert.ok(!loggedMessages.some((m: string) => m.includes("will use it")));
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("does not persist alias mapping when the newer version is not installed", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
		try {
			// Seed a cached alias file pointing to 8.8
			plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

			// @ts-expect-error — mock fetch: remote says stable is 8.9
			globalThis.fetch = async () => ({
				ok: true,
				text: async () => `
          <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
        `,
			});

			await plugin.checkBackgroundAliasFreshness("stable", "8.8", tempDir);

			// The alias file should still point to 8.8 — not overwritten to 8.9
			const cached = readFileSync(
				join(tempDir, "alias-stable.resolved"),
				"utf-8",
			).trim();
			assert.strictEqual(
				cached,
				"8.8",
				"background check must not update persisted alias",
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("stays silent when offline (fetch throws)", async () => {
		globalThis.fetch = async () => {
			throw new Error("Network unreachable");
		};

		await assert.doesNotReject(
			() => plugin.checkBackgroundAliasFreshness("stable", "8.8"),
			"should swallow network errors",
		);

		assert.strictEqual(
			loggedMessages.length,
			0,
			"should not log anything when offline",
		);
	});

	test("stays silent when server returns non-OK", async () => {
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({ ok: false, text: async () => "" });

		await plugin.checkBackgroundAliasFreshness("stable", "8.8");

		assert.strictEqual(
			loggedMessages.length,
			0,
			"should not log anything on non-OK response",
		);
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

describe("Cluster Plugin – deleteVersion", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalWarn: typeof console.warn;
	let originalError: typeof console.error;
	let originalExit: typeof process.exit;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalLog = console.log;
		originalWarn = console.warn;
		originalError = console.error;
		originalExit = process.exit;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.warn = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		console.warn = originalWarn;
		console.error = originalError;
		process.exit = originalExit;
	});

	test("removes an installed version", async () => {
		const installDir = join(tempDir, "c8run-8.8");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		await plugin.deleteVersion(tempDir, "8.8");
		assert.strictEqual(
			existsSync(installDir),
			false,
			"install dir should be removed",
		);
	});

	test("deletes a minor-version install while the Download Center is unreachable", async () => {
		const installDir = join(tempDir, "c8run-8.10");
		mkdirSync(join(installDir, "c8run-8.10.10"), { recursive: true });
		writeFileSync(join(installDir, "c8run-8.10.10", C8RUN_BINARY), "");

		const fetchCalls = await withUnreachableDownloadCenter(() =>
			plugin.deleteVersion(tempDir, "8.10"),
		);
		assert.strictEqual(fetchCalls, 0, "delete must not query the network");
		assert.strictEqual(existsSync(installDir), false);
	});

	test("deletes the locally mapped alias install while the Download Center is unreachable", async () => {
		const installDir = join(tempDir, "c8run-8.10");
		mkdirSync(join(installDir, "c8run-8.10.10"), { recursive: true });
		writeFileSync(join(installDir, "c8run-8.10.10", C8RUN_BINARY), "");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.10");

		const fetchCalls = await withUnreachableDownloadCenter(() =>
			plugin.deleteVersion(tempDir, "stable"),
		);
		assert.strictEqual(fetchCalls, 0, "delete must not query the network");
		assert.strictEqual(existsSync(installDir), false);
	});

	test("warns when version is not installed", async () => {
		await plugin.deleteVersion(tempDir, "9.9");
		const output = captured.join("\n");
		assert.ok(
			output.includes("not installed"),
			"Should warn that version is not installed",
		);
	});

	test("removes an install dir whose binary is missing", async () => {
		// A partial/corrupt install — or a launcher deleted while runtime data
		// remained — must still be deletable; setup teardown relies on it.
		const installDir = join(tempDir, "c8run-8.8");
		mkdirSync(join(installDir, "camunda-data"), { recursive: true });

		await plugin.deleteVersion(tempDir, "8.8");
		assert.strictEqual(
			existsSync(installDir),
			false,
			"binary-less install dir should be removed",
		);
	});

	test("prevents deleting a currently running version", async () => {
		const installDir = join(tempDir, "c8run-8.8");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.8");
		// Live pidfile so isVersionRunning() returns true
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));

		let exitCalled = false;
		const restoreExit = mockProcessExit(() => {
			exitCalled = true;
		});

		try {
			await assert.rejects(() => plugin.deleteVersion(tempDir, "8.8"), /exit/);
			assert.ok(
				exitCalled,
				"Should call process.exit when trying to delete running version",
			);
		} finally {
			restoreExit();
		}
	});

	test("prevents deleting when pidfiles indicate a running cluster but marker is missing", async () => {
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		// No marker files — only a live pidfile
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));

		const restoreExit = mockProcessExit(() => {});

		try {
			await plugin.deleteVersion(tempDir, "8.8").catch(() => {});
			const output = captured.join("\n");
			assert.ok(
				output.includes("marker is missing"),
				"Should error about missing marker when processes are detected",
			);
		} finally {
			restoreExit();
		}
	});

	test("prevents deleting when cluster.active exists but cluster.version is missing and pidfiles present", async () => {
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		// Partial marker state: active exists but version file is absent
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));

		const restoreExit = mockProcessExit(() => {});

		try {
			await plugin.deleteVersion(tempDir, "8.8").catch(() => {});
			const output = captured.join("\n");
			assert.ok(
				output.includes("marker is missing"),
				"Should error about missing marker when cluster.version is absent",
			);
		} finally {
			restoreExit();
		}
	});
});

// ---------------------------------------------------------------------------
// purgeClusterData
// ---------------------------------------------------------------------------

describe("Cluster Plugin – purgeClusterData", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalWarn: typeof console.warn;
	let originalError: typeof console.error;
	let originalExit: typeof process.exit;

	function makeFakeInstall(
		cacheDir: string,
		version: string,
		versionDir: string,
	) {
		const binaryDir = join(cacheDir, `c8run-${version}`, versionDir);
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		// camunda-data dir (history data + app state)
		mkdirSync(join(binaryDir, "camunda-data"), { recursive: true });
		writeFileSync(join(binaryDir, "camunda-data", "elasticsearch.db"), "data");
		// camunda-zeebe-* dir with data subdir (Zeebe journal)
		const zeebeDir = join(binaryDir, `camunda-zeebe-${versionDir}`);
		mkdirSync(join(zeebeDir, "data"), { recursive: true });
		writeFileSync(join(zeebeDir, "data", "raft.log"), "journal");
		mkdirSync(join(zeebeDir, "lib"), { recursive: true });
		writeFileSync(join(zeebeDir, "lib", "zeebe.jar"), "binary");
		return binaryDir;
	}

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalLog = console.log;
		originalWarn = console.warn;
		originalError = console.error;
		originalExit = process.exit;
		console.log = (...args: unknown[]) =>
			captured.push(args.map(String).join(" "));
		console.warn = (...args: unknown[]) =>
			captured.push(args.map(String).join(" "));
		console.error = (...args: unknown[]) =>
			captured.push(args.map(String).join(" "));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		console.warn = originalWarn;
		console.error = originalError;
		process.exit = originalExit;
	});

	test("purges a minor-version install while the Download Center is unreachable", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.10", "c8run-8.10.10");

		const fetchCalls = await withUnreachableDownloadCenter(() =>
			plugin.purgeClusterData(tempDir, "8.10"),
		);
		assert.strictEqual(fetchCalls, 0, "purge must not query the network");
		assert.strictEqual(existsSync(join(binaryDir, "camunda-data")), false);
	});

	test("deletes camunda-data and zeebe data dirs, preserves binary and zeebe lib", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");

		await plugin.purgeClusterData(tempDir, "8.9");

		assert.strictEqual(
			existsSync(join(binaryDir, "camunda-data")),
			false,
			"camunda-data should be removed",
		);
		const zeebeDataDir = join(binaryDir, "camunda-zeebe-c8run-8.9.9", "data");
		assert.strictEqual(
			existsSync(zeebeDataDir),
			false,
			"zeebe data dir should be removed",
		);
		assert.ok(
			existsSync(join(binaryDir, C8RUN_BINARY)),
			"binary should be preserved",
		);
		assert.ok(
			existsSync(join(binaryDir, "camunda-zeebe-c8run-8.9.9", "lib")),
			"zeebe lib should be preserved",
		);
	});

	test("logs what was deleted and what was preserved", async () => {
		makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");

		await plugin.purgeClusterData(tempDir, "8.9");

		const output = captured.join("\n");
		assert.ok(
			output.includes("purged") ||
				output.includes("deleted") ||
				output.includes("Purged") ||
				output.includes("Deleted"),
			"Should log what was deleted",
		);
		assert.ok(
			output.includes("preserved") ||
				output.includes("intact") ||
				output.includes("binary"),
			"Should mention what was preserved",
		);
	});

	test("purges leftover data when the install dir survives but the binary is gone", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		// Simulate a partial/corrupt install: the binary is gone but the install
		// dir and its runtime data remain (e.g. the orphan case in #560).
		rmSync(join(binaryDir, C8RUN_BINARY));
		assert.strictEqual(
			plugin.isC8RunInstalled({ cacheDir: tempDir, version: "8.9" }),
			false,
			"precondition: the binary must be absent",
		);

		await plugin.purgeClusterData(tempDir, "8.9");

		assert.strictEqual(
			existsSync(join(binaryDir, "camunda-data")),
			false,
			"camunda-data must be purged even with the binary missing",
		);
		assert.strictEqual(
			existsSync(join(binaryDir, "camunda-zeebe-c8run-8.9.9", "data")),
			false,
			"zeebe data must be purged even with the binary missing",
		);
	});

	test("errors and exits when version is not installed", async () => {
		const restoreExit = mockProcessExit(() => {});
		try {
			await assert.rejects(
				() => plugin.purgeClusterData(tempDir, "9.9"),
				/exit/,
			);
			const output = captured.join("\n");
			assert.ok(
				output.includes("not installed") || output.includes("9.9"),
				"Should report version not found",
			);
		} finally {
			restoreExit();
		}
	});

	test("works when camunda-data does not exist (e.g. never started)", async () => {
		const binaryDir = join(tempDir, "c8run-8.9", "c8run-8.9.9");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		// Should not throw even with no data dirs to delete
		await plugin.purgeClusterData(tempDir, "8.9");

		const output = captured.join("\n");
		assert.ok(output.length > 0, "Should produce some output");
	});

	test("rejects invalid version spec (path traversal attempt)", async () => {
		await assert.rejects(
			() => plugin.purgeClusterData(tempDir, "../evil"),
			/Invalid version/,
		);
	});

	test("rejects version spec with double-dot sequence", async () => {
		await assert.rejects(
			() => plugin.purgeClusterData(tempDir, "8..9"),
			/Invalid version/,
		);
	});

	test("purges successfully even when a different version is currently running", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		// Simulate version 8.10 running (different from the 8.9 we are purging)
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.10");
		const runningVersionDir = join(tempDir, "c8run-8.10");
		mkdirSync(runningVersionDir, { recursive: true });
		writeFileSync(
			join(runningVersionDir, "camunda.process"),
			String(process.pid),
		);

		// 8.9's data dirs should be deleted without error
		await plugin.purgeClusterData(tempDir, "8.9");

		assert.strictEqual(
			existsSync(join(binaryDir, "camunda-data")),
			false,
			"8.9 camunda-data should be purged regardless of 8.10 running",
		);
		// 8.10's directory should be untouched
		assert.ok(
			existsSync(runningVersionDir),
			"Running version directory should be untouched",
		);
	});

	test("errors and exits when the target version is currently running", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.9");
		// Live pidfile so isVersionRunning() returns true
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));

		const restoreExit = mockProcessExit(() => {});
		try {
			await assert.rejects(
				() => plugin.purgeClusterData(tempDir, "8.9"),
				/exit/,
			);
			const output = captured.join("\n");
			assert.ok(
				output.includes("running") || output.includes("Stop"),
				"Should tell the user to stop the cluster first",
			);
			assert.ok(
				output.includes("--purge"),
				"Should hint at cluster stop --purge",
			);
		} finally {
			restoreExit();
		}
	});

	test("purges successfully when marker is stale (no live process)", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		// Marker files exist but no .process file → cluster is not actually running
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.9");

		await plugin.purgeClusterData(tempDir, "8.9");

		assert.strictEqual(
			existsSync(join(binaryDir, "camunda-data")),
			false,
			"camunda-data should be deleted despite stale marker",
		);
	});

	test("prevents purge when pidfiles indicate a running cluster but marker is missing", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		// No marker files — only a live pidfile
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));

		const restoreExit = mockProcessExit(() => {});
		try {
			await plugin.purgeClusterData(tempDir, "8.9").catch(() => {});
			const output = captured.join("\n");
			assert.ok(
				output.includes("marker is missing"),
				"Should error about missing marker when processes are detected",
			);
		} finally {
			restoreExit();
		}
	});

	test("prevents purge when cluster.active exists but cluster.version is missing and pidfiles present", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		// Partial marker state: active exists but version file is absent
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));

		const restoreExit = mockProcessExit(() => {});
		try {
			await plugin.purgeClusterData(tempDir, "8.9").catch(() => {});
			const output = captured.join("\n");
			assert.ok(
				output.includes("marker is missing"),
				"Should error about missing marker when cluster.version is absent",
			);
		} finally {
			restoreExit();
		}
	});

	test("deletes data dirs from multiple camunda-zeebe-* subdirectories", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.9", "c8run-8.9.9");
		// Add a second zeebe distribution dir
		const zeebeDir2 = join(binaryDir, "camunda-zeebe-connector-8.9.9");
		mkdirSync(join(zeebeDir2, "data"), { recursive: true });
		writeFileSync(join(zeebeDir2, "data", "raft.log"), "journal");
		mkdirSync(join(zeebeDir2, "lib"), { recursive: true });
		writeFileSync(join(zeebeDir2, "lib", "connector.jar"), "binary");

		await plugin.purgeClusterData(tempDir, "8.9");

		assert.strictEqual(
			existsSync(join(binaryDir, "camunda-zeebe-c8run-8.9.9", "data")),
			false,
			"First zeebe data dir should be deleted",
		);
		assert.strictEqual(
			existsSync(join(zeebeDir2, "data")),
			false,
			"Second zeebe data dir should also be deleted",
		);
		assert.ok(
			existsSync(join(zeebeDir2, "lib")),
			"Second zeebe lib dir should be preserved",
		);
	});

	test("handles camunda-zeebe-* dir that has no data subdir (lib-only)", async () => {
		const binaryDir = join(tempDir, "c8run-8.9", "c8run-8.9.9");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		const zeebeDir = join(binaryDir, "camunda-zeebe-8.9.9");
		mkdirSync(join(zeebeDir, "lib"), { recursive: true });
		writeFileSync(join(zeebeDir, "lib", "zeebe.jar"), "binary");
		// No data subdir created

		await plugin.purgeClusterData(tempDir, "8.9");

		assert.ok(
			existsSync(join(zeebeDir, "lib")),
			"zeebe lib should remain untouched",
		);
	});
});

// ---------------------------------------------------------------------------
// listRemoteVersions
// ---------------------------------------------------------------------------

describe("Cluster Plugin – listRemoteVersions", () => {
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
	});

	afterEach(() => {
		console.log = originalLog;
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("lists versions from remote HTML listing", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				text: async () => `
          <a href="8.6/">8.6</a>
          <a href="8.7/">8.7</a>
          <a href="8.8/">8.8</a>
          <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
          <a href="8.9/">8.9</a>
        `,
			}),
			writable: true,
			configurable: true,
		});

		await plugin.listRemoteVersions();
		const output = captured.join("\n");
		assert.ok(output.includes("8.6"), "Should list version 8.6");
		assert.ok(output.includes("8.8"), "Should list version 8.8");
		assert.ok(output.includes("8.9.0-alpha1"), "Should list alpha version");
		assert.ok(output.includes("Available versions"), "Should have a header");
	});

	test("sorts versions numerically (8.9 before 8.10, alpha2 before alpha10)", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				text: async () => `
          <a href="8.10/">8.10</a>
          <a href="8.9/">8.9</a>
          <a href="8.9.0-alpha10/">8.9.0-alpha10</a>
          <a href="8.9.0-alpha2/">8.9.0-alpha2</a>
        `,
			}),
			writable: true,
			configurable: true,
		});

		await plugin.listRemoteVersions();
		const output = captured.join("\n");
		const alpha2Idx = output.indexOf("8.9.0-alpha2");
		const alpha10Idx = output.indexOf("8.9.0-alpha10");
		const v9Idx =
			output.indexOf("8.9\n") >= 0
				? output.indexOf("8.9\n")
				: output.indexOf("  8.9");
		const v10Idx = output.indexOf("8.10");
		assert.ok(alpha2Idx < alpha10Idx, "alpha2 should appear before alpha10");
		assert.ok(v9Idx < v10Idx, "8.9 should appear before 8.10");
	});

	test("exits with error when network fails", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new Error("Network error");
			},
			writable: true,
			configurable: true,
		});

		let exitCalled = false;
		const restoreExit = mockProcessExit(() => {
			exitCalled = true;
		});

		try {
			await assert.rejects(() => plugin.listRemoteVersions(), /exit/);
			assert.ok(exitCalled, "Should exit on network error");
		} finally {
			restoreExit();
		}
	});
});

// ---------------------------------------------------------------------------
// streamLogs
// ---------------------------------------------------------------------------

describe("Cluster Plugin – streamLogs", () => {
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

	test("warns when no cluster is running", async () => {
		await plugin.streamLogs(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No cluster is currently running"),
			"Should warn no cluster running",
		);
	});

	test("warns when no log files found", async () => {
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.8");

		// Create an install dir with a binary but no log dir
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		await plugin.streamLogs(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No log files found"),
			"Should warn about missing log files",
		);
	});
});

// ---------------------------------------------------------------------------
// followLogFiles — the in-process `tail -f` used on Windows
// ---------------------------------------------------------------------------

describe("Cluster Plugin – followLogFiles", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-follow-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	/**
	 * Start following, run `act` while following, then stop. Stopping polls
	 * once more before resolving, so whatever `act` wrote is always read; the
	 * long interval keeps the timer out of it, making the output deterministic.
	 */
	async function follow(files: string[], act: () => void): Promise<string> {
		const chunks: string[] = [];
		const controller = new AbortController();
		const done = plugin.followLogFiles(files, {
			signal: controller.signal,
			write: (chunk: string) => chunks.push(chunk),
			intervalMs: 60_000,
		});
		act();
		controller.abort();
		await done;
		return chunks.join("");
	}

	test("prints the last 10 lines of each file with headers, then appended lines", async () => {
		const camunda = join(tempDir, "camunda.log");
		const connectors = join(tempDir, "connectors.log");
		writeFileSync(
			camunda,
			`${Array.from({ length: 15 }, (_, i) => `c${i + 1}`).join("\n")}\n`,
		);
		writeFileSync(connectors, "k1\n");

		const output = await follow([camunda, connectors], () => {
			writeFileSync(connectors, "k1\nk2\n");
		});

		const expectedInitial = Array.from(
			{ length: 10 },
			(_, i) => `c${i + 6}\n`,
		).join("");
		assert.strictEqual(
			output,
			`==> ${camunda} <==\n${expectedInitial}` +
				`\n==> ${connectors} <==\nk1\n` +
				"k2\n",
		);
	});

	test("omits headers when following a single file", async () => {
		const camunda = join(tempDir, "camunda.log");
		writeFileSync(camunda, "first\n");

		const output = await follow([camunda], () => {
			writeFileSync(camunda, "first\nsecond\n");
		});

		assert.strictEqual(output, "first\nsecond\n");
	});

	test("re-reads a truncated file from the start", async () => {
		const camunda = join(tempDir, "camunda.log");
		writeFileSync(camunda, "old line one\nold line two\n");

		const output = await follow([camunda], () => {
			writeFileSync(camunda, "new\n");
		});

		assert.strictEqual(output, "old line one\nold line two\nnew\n");
	});

	test("reads a file rotated in place from the start, even when it is not smaller", async () => {
		const camunda = join(tempDir, "camunda.log");
		const rotated = join(tempDir, "camunda.log.new");
		writeFileSync(camunda, "old\n");

		const output = await follow([camunda], () => {
			writeFileSync(rotated, "new one\nnew two\n");
			renameSync(rotated, camunda);
		});

		assert.strictEqual(output, "old\nnew one\nnew two\n");
	});

	test("prints the last lines in full however long they are", async () => {
		const camunda = join(tempDir, "camunda.log");
		// Longer than any fixed read-back window, e.g. a large stack trace.
		const longLine = "é".repeat(100_000);
		writeFileSync(camunda, `before\nlast but one\n${longLine}\n`);

		const output = await follow([camunda], () => {});

		const expected = `before\nlast but one\n${longLine}\n`;
		// Keep a failure readable rather than diffing 100,000 characters.
		assert.ok(
			output === expected,
			`expected all ${expected.length} characters, got ${output.length}: ${JSON.stringify(output.slice(0, 40))}`,
		);
	});

	test("keeps an unterminated last line as-is so appends continue it", async () => {
		const camunda = join(tempDir, "camunda.log");
		writeFileSync(camunda, "one\ntwo");

		const output = await follow([camunda], () => {
			writeFileSync(camunda, "one\ntwo more\n");
		});

		assert.strictEqual(output, "one\ntwo more\n");
	});

	test("keeps following while a file is briefly missing", async () => {
		const camunda = join(tempDir, "camunda.log");
		writeFileSync(camunda, "first\n");

		const output = await follow([camunda], () => {
			rmSync(camunda);
		});

		assert.strictEqual(output, "first\n");
	});

	test("prints appends while following and stops cleanly on Ctrl+C", async () => {
		const camunda = join(tempDir, "camunda.log");
		writeFileSync(camunda, "first\n");
		const chunks: string[] = [];
		const output = () => chunks.join("");
		let abandoned = false;

		const before = new Set(process.listeners("SIGINT"));
		const done = plugin.followLogsUntilInterrupted([camunda], {
			write: (chunk: string) => {
				// Lets a failing test end following when no handler was registered.
				if (abandoned) throw new Error("test abandoned following");
				chunks.push(chunk);
			},
			intervalMs: 20,
		});
		// Called directly: emitting SIGINT would also reach the test runner's handler.
		const handlers = process.listeners("SIGINT").filter((l) => !before.has(l));
		try {
			assert.strictEqual(handlers.length, 1, "registers one SIGINT handler");
			assert.strictEqual(output(), "first\n");

			appendFileSync(camunda, "second\n");
			const seen = await pollUntil(
				async () => output() === "first\nsecond\n",
				10_000,
				10,
			);
			assert.ok(
				seen,
				`appended line not printed while following: ${JSON.stringify(output())}`,
			);
		} finally {
			if (handlers.length === 0) {
				abandoned = true;
				appendFileSync(camunda, "end\n");
				await done.catch(() => {});
			}
			for (const handler of handlers) handler("SIGINT");
		}

		await done;
		assert.deepStrictEqual(
			process.listeners("SIGINT").filter((l) => !before.has(l)),
			[],
			"removes its SIGINT handler",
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

		try {
			await plugin.commands.cluster(["install", "8.8"]).catch(() => {});
		} finally {
			restoreExit();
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
		const restoreProcessExecutablePaths = mockProcessExecutablePaths(
			{ [pid]: componentMetadata },
			join(cacheDir, "mock-bin"),
		);
		// Fake c8run: signals the process like the real `c8run stop`, or does nothing.
		writeFileSync(
			join(installDir, C8RUN_BINARY),
			`#!/bin/sh\n${killOnStop ? `kill -TERM ${pid}\n` : ""}exit 0\n`,
			{ mode: 0o755 },
		);
		return { cacheDir, dataDirs, restoreProcessExecutablePaths, slow };
	}

	test("stop --purge waits for a slow-shutting-down cluster and then purges", {
		skip: process.platform === "win32",
	}, async () => {
		const { cacheDir, dataDirs, restoreProcessExecutablePaths, slow } =
			await setupStopPurgeFixture({ killOnStop: true });
		const prevCacheDir = process.env.C8RUN_CACHE_DIR;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		const restoreExit = mockProcessExit();
		try {
			await plugin.commands.cluster(["stop", "--purge"]).catch(() => {});
		} finally {
			restoreExit();
			restoreProcessExecutablePaths();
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
		const { cacheDir, dataDirs, restoreProcessExecutablePaths, slow } =
			await setupStopPurgeFixture({ killOnStop: false });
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
			restoreProcessExecutablePaths();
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

// ---------------------------------------------------------------------------
// isMinorVersionPattern / isRollingVersion
// ---------------------------------------------------------------------------

describe("Cluster Plugin – isMinorVersionPattern", () => {
	test("recognizes major.minor patterns", () => {
		assert.strictEqual(plugin.isMinorVersionPattern("8.8"), true);
		assert.strictEqual(plugin.isMinorVersionPattern("8.9"), true);
		assert.strictEqual(plugin.isMinorVersionPattern("9.0"), true);
		assert.strictEqual(plugin.isMinorVersionPattern("10.1"), true);
	});

	test("rejects non major.minor patterns", () => {
		assert.strictEqual(plugin.isMinorVersionPattern("stable"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("alpha"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("8.9.0-alpha5"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("8.8.1"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("8"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("latest"), false);
	});
});

describe("Cluster Plugin – isRollingVersion", () => {
	test("returns true for named aliases", () => {
		assert.strictEqual(plugin.isRollingVersion("stable"), true);
		assert.strictEqual(plugin.isRollingVersion("alpha"), true);
	});

	test("returns true for major.minor patterns", () => {
		assert.strictEqual(plugin.isRollingVersion("8.8"), true);
		assert.strictEqual(plugin.isRollingVersion("8.9"), true);
	});

	test("returns false for pinned versions", () => {
		assert.strictEqual(plugin.isRollingVersion("8.9.0-alpha5"), false);
		assert.strictEqual(plugin.isRollingVersion("8.8.1"), false);
		assert.strictEqual(plugin.isRollingVersion("latest"), false);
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

describe("Cluster Plugin – isRemoteMinorNewer", () => {
	test("true when remote minor is strictly newer", () => {
		assert.strictEqual(plugin.isRemoteMinorNewer("8.9", "8.8"), true);
		assert.strictEqual(plugin.isRemoteMinorNewer("8.10", "8.9"), true);
		assert.strictEqual(plugin.isRemoteMinorNewer("9.0", "8.99"), true);
	});

	test("false when remote minor matches resolved minor line (#434)", () => {
		assert.strictEqual(
			plugin.isRemoteMinorNewer("8.10", "8.10.0-alpha1"),
			false,
		);
		assert.strictEqual(plugin.isRemoteMinorNewer("8.9", "8.9"), false);
		assert.strictEqual(plugin.isRemoteMinorNewer("8.9", "8.9.0"), false);
	});

	test("false when remote minor is older", () => {
		assert.strictEqual(plugin.isRemoteMinorNewer("8.8", "8.9"), false);
		assert.strictEqual(
			plugin.isRemoteMinorNewer("8.9", "8.10.0-alpha1"),
			false,
		);
	});
});

// ---------------------------------------------------------------------------
// ensureC8RunInstalled – start vs install update behavior
// ---------------------------------------------------------------------------

describe("Cluster Plugin – ensureC8RunInstalled start vs install behavior", () => {
	let tempDir: string;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("start (checkForUpdateHint=true) does not block or re-download, but checks remote for hint", async () => {
		// Simulate: 8.8 is installed locally with an old ETag, remote has a new ETag
		const config: {
			cacheDir: string;
			version: string;
			isRolling: boolean;
			checkForUpdates: boolean;
			checkForUpdateHint: boolean;
			_hintPromise?: Promise<unknown>;
		} = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: false,
			checkForUpdateHint: true,
		};
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-old"');

		let fetchCalled = false;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				fetchCalled = true;
				return { ok: true, headers: { get: () => '"etag-new"' } };
			},
			writable: true,
			configurable: true,
		});

		await plugin.ensureC8RunInstalled(config);

		// Await the hint promise (stored on config by ensureC8RunInstalled)
		await config._hintPromise;

		// start DOES fire a remote check for the hint
		assert.strictEqual(
			fetchCalled,
			true,
			"start should check remote for update hint",
		);
		// But it should NOT purge or re-download — install dir stays
		assert.ok(
			existsSync(join(tempDir, "c8run-8.8")),
			"should not purge the install",
		);
	});

	test("install (checkForUpdates=true) checks remote ETag for rolling versions", async () => {
		// Simulate: 8.8 is installed locally, remote ETag matches
		const config = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: true,
		};
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-current"');

		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				headers: {
					get: (h: string) => (h === "etag" ? '"etag-current"' : null),
				},
			}),
			writable: true,
			configurable: true,
		});

		await plugin.ensureC8RunInstalled(config);

		// Should still be installed (ETag matches, no update needed)
		assert.ok(
			existsSync(join(tempDir, "c8run-8.8")),
			"should keep install when ETag matches",
		);
	});

	test("start with minor version succeeds offline (hint check swallows error)", async () => {
		const config: {
			cacheDir: string;
			version: string;
			isRolling: boolean;
			checkForUpdates: boolean;
			checkForUpdateHint: boolean;
			_hintPromise?: Promise<unknown>;
		} = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: false,
			checkForUpdateHint: true,
		};
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new Error("Network unreachable");
			},
			writable: true,
			configurable: true,
		});

		await assert.doesNotReject(
			() => plugin.ensureC8RunInstalled(config),
			"start with local minor version should succeed even when network fails",
		);

		// Await the hint promise — it should resolve (swallowing the error) without throwing
		await assert.doesNotReject(
			() => config._hintPromise ?? Promise.resolve(),
			"hint check should swallow network errors",
		);

		// Install should still be there
		assert.ok(
			existsSync(join(tempDir, "c8run-8.8")),
			"should not purge the install",
		);
	});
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
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
			assert.ok(child.pid, "the live version process must have a PID");
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{ [child.pid]: componentLauncher },
				join(tempDir, "mock-bin"),
			);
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
			restoreProcessExecutablePaths?.();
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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

	test("does not treat a log reader as a cluster process", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const logDir = join(installDir, "log");
		const logFile = join(logDir, "camunda.log");
		const pidfile = join(installDir, "camunda.process");
		const stopMarker = join(tempDir, "log-reader-stop-called");
		mkdirSync(logDir, { recursive: true });
		writeFileSync(logFile, "fixture log\n");

		const child = spawn("tail", ["-f", logFile], { stdio: "ignore" });
		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
			assert.ok(child.pid, "the log reader must have a PID");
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
					error.message.includes("cluster ownership could not be verified") &&
					error.message.includes(`delete: ${pidfile} (PID ${child.pid})`),
			);

			assert.equal(
				existsSync(stopMarker),
				false,
				"a log path under the install directory must not authorize c8run stop",
			);
			assert.equal(plugin.isPidAlive(child.pid), true);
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

	test("does not authorize an untracked pidfile from a caller-controlled launcher argv[0]", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "camunda.process");
		const launcherPath = join(
			installDir,
			`camunda-zeebe-${version}`,
			"bin",
			"camunda",
		);
		const stopMarker = join(tempDir, "forged-argv0-stop-called");
		mkdirSync(installDir, { recursive: true });

		const child = spawnClusterLauncher(launcherPath);
		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
			assert.ok(child.pid, "the stand-in process must have a PID");
			writeFileSync(pidfile, String(child.pid));
			writeFileSync(
				join(installDir, C8RUN_BINARY),
				`#!/bin/sh\ntouch "${stopMarker}"\nexit 0\n`,
				{ mode: 0o755 },
			);
			writeFileSync(join(tempDir, "cluster.active"), "running");

			await assert.rejects(
				() =>
					plugin.stopC8Run({ cacheDir: tempDir, version }, false, {
						timeoutMs: 25,
					}),
				/Stop incomplete/,
			);

			assert.strictEqual(
				existsSync(stopMarker),
				false,
				"a spoofed argv[0] must not authorize c8run to consume the pidfile",
			);
			assert.strictEqual(plugin.isPidAlive(child.pid), true);
			assert.strictEqual(existsSync(pidfile), true);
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

	test("requires interpreter command lines to name the launcher after argv[0]", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const pidfile = join(installDir, "connectors.process");
		const launcherPath = join(
			installDir,
			`connectors-${version}`,
			"bin",
			"connectors",
		);
		const componentPath =
			process.platform === "win32" ? `${launcherPath}.bat` : launcherPath;
		const interpreterPath =
			process.platform === "win32"
				? "C:\\Windows\\System32\\cmd.exe"
				: "/bin/sh";
		const entry = { path: pidfile };
		const interpreterOption = process.platform === "win32" ? "/c" : "-c";

		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				[componentPath, interpreterOption, "echo forged"],
				entry,
				version,
			),
			false,
			"a forged argv[0] must not prove the interpreter is running the launcher",
		);
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				`"${componentPath}" ${interpreterOption} "echo forged"`,
				entry,
				version,
			),
			false,
			"a flattened forged argv[0] must not prove the interpreter is running the launcher",
		);

		const actualCommandLine =
			process.platform === "win32"
				? [interpreterPath, "/d", "/s", "/c", `"${componentPath}"`]
				: [interpreterPath, componentPath];
		const actualFlattenedCommandLine =
			process.platform === "win32"
				? `${interpreterPath} /d /s /c "${componentPath}"`
				: `${interpreterPath} "${componentPath}"`;

		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				actualCommandLine,
				entry,
				version,
			),
			true,
			"an exact component script entrypoint remains valid",
		);
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreterPath,
				actualFlattenedCommandLine,
				entry,
				version,
			),
			true,
			"the flattened exact component script entrypoint remains valid",
		);
	});

	test("recognizes Camunda JVM descendants only with the distribution classpath", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const entry = { path: join(installDir, "camunda.process") };
		const classpath = join(componentDir, "lib", "*");

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp "${classpath}" io.camunda.application.StandaloneCamunda`,
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp "${classpath}" com.example.Worker`,
				entry,
				version,
			),
			false,
		);
		for (const backslashClasspath of [
			`"${componentDir}/lib\\*"`,
			`${componentDir}/lib\\*`,
		]) {
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java -cp ${backslashClasspath} io.camunda.application.StandaloneCamunda`,
					entry,
					version,
				),
				true,
				"a Windows separator before the classpath wildcard is not a main class",
			);
		}
		const spacedInstallDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const spacedComponentDir = join(
			spacedInstallDir,
			`camunda-zeebe-${version}`,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					join(spacedComponentDir, "lib", "*"),
					"-Dloader.path=/opt/unrelated",
					"io.camunda.application.StandaloneCamunda",
				],
				{ path: join(spacedInstallDir, "camunda.process") },
				version,
			),
			true,
		);
	});

	test("recognizes flattened JVM classpaths with spaces without matching JVM properties", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const camundaEntry = { path: join(installDir, "camunda.process") };
		const connectorsEntry = { path: join(installDir, "connectors.process") };
		const camundaClasspath = join(componentDir, "lib", "*");
		const connectorsClasspath = join(installDir, "*");
		const mainClass = "io.camunda.application.StandaloneCamunda";

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} ${mainClass}`,
				camundaEntry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${connectorsClasspath} io.camunda.connector.runtime.app.ConnectorRuntimeApplication`,
				connectorsEntry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${camundaClasspath} ${mainClass}`,
				camundaEntry,
				version,
			),
			false,
		);
	});

	test("preserves Java main-class case while normalizing Windows paths", () => {
		const originalPlatform = os.platform;
		try {
			os.platform = () => "win32";
			syncBuiltinESMExports();

			const version = "8.10.1";
			const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
			const entry = { path: join(installDir, "connectors.process") };
			const classpath = join(installDir, "*").toUpperCase();

			for (const mainClass of [
				"io.camunda.connector.runtime.app.ConnectorRuntimeApplication",
				"org.springframework.boot.loader.launch.PropertiesLauncher",
			]) {
				assert.strictEqual(
					plugin.commandLineIncludesClusterLauncher(
						`java -cp "${classpath}" ${mainClass}`,
						entry,
						version,
					),
					true,
					`${mainClass} must retain its case during Windows path normalization`,
				);
			}
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("preserves launch parsing when Windows path normalization expands Unicode", () => {
		const originalPlatform = os.platform;
		try {
			os.platform = () => "win32";
			syncBuiltinESMExports();

			const version = "8.10.1";
			const installDir = join(
				tempDir,
				`cache-\u0130\u0130\u0130`,
				`c8run-${version}`,
			);
			const entry = { path: join(installDir, "connectors.process") };
			const classpath = join(installDir, "*").toUpperCase();

			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java -cp "${classpath}" io.camunda.connector.runtime.app.ConnectorRuntimeApplication`,
					entry,
					version,
				),
				true,
			);
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("rejects class-name lookalikes embedded in flattened JVM properties", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const camundaEntry = { path: join(installDir, "camunda.process") };
		const connectorsEntry = { path: join(installDir, "connectors.process") };
		const camundaClasspath = join(componentDir, "lib", "*");
		const connectorsClasspath = join(installDir, "*");
		const camundaMainClass = "io.camunda.application.StandaloneCamunda";
		const connectorsMainClass =
			"io.camunda.connector.runtime.app.ConnectorRuntimeApplication";

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} -Dlabel=launching ${camundaMainClass} com.example.Worker`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${connectorsClasspath} -Dlabel=launching ${connectorsMainClass} com.example.Worker`,
				connectorsEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -Dlabel=launching -cp ${camundaClasspath} ${camundaMainClass}`,
				camundaEntry,
				version,
			),
			true,
		);
		for (const quote of ['"', "'"]) {
			const propertyArgument = `-Dfoo:${quote}x -cp ${camundaClasspath}${quote}`;
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java ${propertyArgument} ${camundaMainClass}`,
					camundaEntry,
					version,
				),
				false,
				"flattened JVM properties must not make quoted options look like argv",
			);
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					["java", propertyArgument, camundaMainClass],
					camundaEntry,
					version,
				),
				false,
				"the flattened representation must agree with the original argv",
			);
		}
		for (const fixture of [
			{
				entry: camundaEntry,
				classpath: camundaClasspath,
				mainClass: camundaMainClass,
			},
			{
				entry: connectorsEntry,
				classpath: connectorsClasspath,
				mainClass: connectorsMainClass,
			},
		]) {
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					`java -cp /opt/worker.jar:/-Dloader.path:${fixture.classpath} ${fixture.mainClass}`,
					fixture.entry,
					version,
				),
				false,
				"a distribution path embedded in flattened JVM property text is not classpath evidence",
			);
		}
	});

	test("requires a matching Java class launch target", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const camundaEntry = { path: join(installDir, "camunda.process") };
		const connectorsEntry = { path: join(installDir, "connectors.process") };
		const camundaClasspath = join(componentDir, "lib", "*");
		const connectorsClasspath = join(installDir, "*");
		const javaExecutable = join(
			tempDir,
			"java with spaces",
			"bin",
			process.platform === "win32" ? "java.exe" : "java",
		);

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"com.example.Worker",
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} com.example.Worker io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					javaExecutable,
					"-cp",
					camundaClasspath,
					"com.example.Worker io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} "com.example.Worker io.camunda.application.StandaloneCamunda"`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					connectorsClasspath,
					"com.example.Worker",
					"io.camunda.connector.runtime.app.ConnectorRuntimeApplication",
				],
				connectorsEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${connectorsClasspath} com.example.Worker io.camunda.connector.runtime.app.ConnectorRuntimeApplication`,
				connectorsEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					"/opt/unrelated/app.jar",
					"com.example.Worker",
					camundaClasspath,
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar com.example.Worker ${camundaClasspath} io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"-p",
					"io.camunda.application.StandaloneCamunda",
					"com.example.Worker",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} -p io.camunda.application.StandaloneCamunda com.example.Worker`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"--source",
					"17",
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} --source 17 io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					camundaClasspath,
					"-jar",
					"worker.jar",
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${camundaClasspath} -jar worker.jar io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"node",
					"-cp",
					camundaClasspath,
					"io.camunda.application.StandaloneCamunda",
				],
				camundaEntry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`node -cp ${camundaClasspath} io.camunda.application.StandaloneCamunda`,
				camundaEntry,
				version,
			),
			false,
		);
	});

	test("requires launcher paths to appear at a command entrypoint", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentBin = join(
			installDir,
			`camunda-zeebe-${version}`,
			"bin",
			"camunda",
		);
		const entry = { path: join(installDir, "camunda.process") };

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["java", "-cp", "/opt/worker.jar", "com.example.Worker", componentBin],
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/worker.jar com.example.Worker ${componentBin}`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`"${componentBin}"`,
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["sh", componentBin],
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["cmd.exe", "/d", "/s", "/c", `"${componentBin}.bat"`],
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`cmd.exe /d /s /c ""${componentBin}.bat""`,
				entry,
				version,
			),
			true,
		);
	});

	test("accepts Linux argv arrays for Java process ownership", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const javaExecutable = join(
			tempDir,
			"java with spaces",
			"bin",
			process.platform === "win32" ? "java.exe" : "java",
		);
		const cases = [
			{
				entry: { path: join(installDir, "camunda.process") },
				classpath: join(componentDir, "lib", "*"),
				mainClass: "io.camunda.application.StandaloneCamunda",
			},
			{
				entry: { path: join(installDir, "connectors.process") },
				classpath: join(installDir, "*"),
				mainClass:
					"io.camunda.connector.runtime.app.ConnectorRuntimeApplication",
			},
		];

		for (const fixture of cases) {
			const commandLine = [
				javaExecutable,
				"-cp",
				fixture.classpath,
				fixture.mainClass,
			];
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					javaExecutable,
					commandLine,
					fixture.entry,
					version,
				),
				true,
			);
			const forgedArgv = [
				`java -cp "${fixture.classpath}" ${fixture.mainClass}`,
				"-jar",
				"/opt/worker.jar",
			];
			assert.strictEqual(
				plugin.commandLineIncludesClusterLauncher(
					forgedArgv,
					fixture.entry,
					version,
				),
				false,
				"argv[0] must not be parsed as Java launch arguments",
			);
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					javaExecutable,
					forgedArgv,
					fixture.entry,
					version,
				),
				false,
				"caller-controlled argv[0] must not prove Java process ownership",
			);
		}
	});

	test("rejects ambiguous flattened JVM command lines on Darwin and BSD", () => {
		const version = "8.10.1";
		const installDir = join(
			tempDir,
			"cache with spaces",
			`c8run-${version}`,
			`c8run-${version}`,
		);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const javaExecutable = join(tempDir, "bin", "java");
		const entry = { path: join(installDir, "camunda.process") };
		const classpath = join(componentDir, "lib", "*");
		const commandLines = [
			`java -cp "${classpath}" ` +
				"io.camunda.application.StandaloneCamunda -jar /opt/worker.jar",
			`java -cp "${classpath}" ` +
				"io.camunda.application.StandaloneCamunda com.example.Worker",
		];
		const originalPlatform = os.platform;

		try {
			for (const platform of ["darwin", "freebsd"] as const) {
				os.platform = () => platform;
				syncBuiltinESMExports();
				for (const commandLine of commandLines) {
					assert.strictEqual(
						plugin.processExecutableMatchesClusterLauncher(
							javaExecutable,
							commandLine,
							entry,
							version,
						),
						false,
						`${platform} flattened argv cannot prove Java process ownership`,
					);
				}
			}
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("recognizes the c8run Camunda JVM from its launch identity on Darwin", {
		skip: process.platform === "win32",
	}, () => {
		const version = "8.10.5";
		const realCache = join(tempDir, "real-cache");
		const linkedCache = join(tempDir, "linked-cache");
		const installDir = join(realCache, `c8run-${version}`, `c8run-${version}`);
		mkdirSync(installDir, { recursive: true });
		symlinkSync(realCache, linkedCache);
		const componentDir = join(
			realpathSync(installDir),
			`camunda-zeebe-${version}`,
		);
		const entry = {
			path: join(
				linkedCache,
				`c8run-${version}`,
				`c8run-${version}`,
				"camunda.process",
			),
			pid: 4242,
			version,
		};
		const javaExecutable = "/opt/homebrew/opt/openjdk@21/bin/java";
		const launch = (pid: number, home: string) =>
			`${javaExecutable} -Xms512m -classpath ${componentDir}/config:${componentDir}/lib/* ` +
			`-Dapp.name=camunda -Dapp.pid=${pid} -Dapp.repo=${componentDir}/lib ` +
			`-Dapp.home=${home} -Dbasedir=${home} ` +
			"io.camunda.application.StandaloneCamunda --spring.config.additional-location=x";
		const originalPlatform = os.platform;

		try {
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			const matches = (commandLine: string) =>
				plugin.processExecutableMatchesClusterLauncher(
					javaExecutable,
					commandLine,
					entry,
					version,
				);
			assert.strictEqual(matches(launch(4242, componentDir)), true);
			assert.strictEqual(
				matches(launch(4243, componentDir)),
				false,
				"a reused PID carries another app.pid",
			);
			assert.strictEqual(
				matches(launch(4242, join(tempDir, "other"))),
				false,
				"app.home must be this version's component dir",
			);
			assert.strictEqual(
				matches(
					`${javaExecutable} -cp x "-Dapp.pid=4242 -Dapp.home=${componentDir}" Main`,
				),
				false,
				"quoted text cannot forge the launch identity",
			);
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
	});

	test("requires a supported interpreter and exact component script entrypoint", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentBin = join(
			installDir,
			`camunda-zeebe-${version}`,
			"bin",
			"camunda",
		);
		const entry = { path: join(installDir, "camunda.process") };
		const windows = process.platform === "win32";
		const interpreter = windows
			? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")
			: "/bin/sh";
		const scriptPath = windows ? `${componentBin}.bat` : componentBin;
		const commandLine = windows
			? [interpreter, "/d", "/s", "/c", `"${scriptPath}"`]
			: [interpreter, componentBin];

		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreter,
				commandLine,
				entry,
				version,
			),
			true,
		);
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				process.execPath,
				[componentBin, "-e", "setInterval(() => {}, 1e9)"],
				entry,
				version,
			),
			false,
			"a forged argv[0] must not make Node look like a component interpreter",
		);
		const originalPlatform = os.platform;
		try {
			os.platform = () => "win32";
			syncBuiltinESMExports();
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					"C:\\Windows\\System32\\cmd.exe",
					[
						"C:\\Windows\\System32\\cmd.exe",
						"/d",
						"/s",
						"/c",
						`"${componentBin}.bat"`,
					],
					entry,
					version,
				),
				true,
			);
			assert.strictEqual(
				plugin.processExecutableMatchesClusterLauncher(
					"C:\\Windows\\System32\\cmd.exe",
					[
						"C:\\Windows\\System32\\cmd.exe",
						"/d",
						"/s",
						"/c",
						`"${componentBin}-unrelated.bat"`,
					],
					entry,
					version,
				),
				false,
			);
		} finally {
			os.platform = originalPlatform;
			syncBuiltinESMExports();
		}
		assert.strictEqual(
			plugin.processExecutableMatchesClusterLauncher(
				interpreter,
				[interpreter, `${componentBin}-unrelated`],
				entry,
				version,
			),
			false,
		);
	});

	test("does not treat a JVM property as a Java classpath", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const entry = { path: join(installDir, "camunda.process") };
		const mainClass = "io.camunda.application.StandaloneCamunda";
		const classpathProperty = `-Dloader.path=${join(componentDir, "lib")}`;

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				["java", "-cp", classpathProperty, mainClass],
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${classpathProperty} ${mainClass}`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -Dmessage="value -cp ${join(componentDir, "lib")}" -cp /opt/unrelated/app.jar ${mainClass}`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp ${join(componentDir, "lib")} -Dmessage="value ${mainClass}" com.example.Worker`,
				entry,
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					join(componentDir, "lib"),
					`-Dmessage=value ${mainClass}`,
					"com.example.Worker",
				],
				entry,
				version,
			),
			false,
		);
	});

	test("ignores JVM properties after the classpath when checking ownership", () => {
		const version = "8.10.1";
		const installDir = join(tempDir, `c8run-${version}`, `c8run-${version}`);
		const componentDir = join(installDir, `camunda-zeebe-${version}`);
		const connectorsComponentDir = join(installDir, `connectors-${version}`);
		const mainClass =
			"org.springframework.boot.loader.launch.PropertiesLauncher";

		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(componentDir, "lib")} ${mainClass}`,
				{ path: join(installDir, "camunda.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(installDir, "*")} ${mainClass}`,
				{ path: join(installDir, "connectors.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(componentDir, "bin", "camunda")} ${mainClass}`,
				{ path: join(installDir, "camunda.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				`java -cp /opt/unrelated/app.jar -Dloader.path=${join(connectorsComponentDir, "bin", "connectors")} ${mainClass}`,
				{ path: join(installDir, "connectors.process") },
				version,
			),
			false,
		);
		assert.strictEqual(
			plugin.commandLineIncludesClusterLauncher(
				[
					"java",
					"-cp",
					"",
					`-Dloader.path=${join(componentDir, "lib")}`,
					mainClass,
				],
				{ path: join(installDir, "camunda.process") },
				version,
			),
			false,
		);
	});

	test("stops Connectors and Camunda processes from launcher/classpath metadata", {
		skip: process.platform === "win32",
	}, async () => {
		const version = "8.10.1";
		const stalePid = 999_999_999;
		assert.equal(plugin.isPidAlive(stalePid), false);

		for (const fixture of [
			{ id: "connectors", component: "connectors", kind: "connectors" },
			{ id: "camunda-batch", component: "camunda", kind: "batch" },
			{ id: "camunda-java", component: "camunda", kind: "camunda-classpath" },
		] as const) {
			const cacheDir = join(tempDir, fixture.id);
			const installDir = join(cacheDir, `c8run-${version}`, `c8run-${version}`);
			const pidfile = join(installDir, `${fixture.component}.process`);
			const stopMarker = join(cacheDir, "stop-called");
			mkdirSync(installDir, { recursive: true });
			const componentDir = join(installDir, `camunda-zeebe-${version}`);
			const camundaClasspath = join(componentDir, "lib", "*");

			const commandLineArgs =
				fixture.kind === "connectors"
					? [
							"-XX:-UseBASE64Intrinsics",
							"-cp",
							`${join(installDir, "*")}${delimiter}${join(installDir, "custom_connectors", "*")}`,
							"org.springframework.boot.loader.launch.PropertiesLauncher",
							`--spring.config.additional-location=${join(installDir, "connectors-application.properties")}`,
						]
					: fixture.kind === "batch"
						? [join(componentDir, "bin", "camunda.bat")]
						: [
								"-cp",
								camundaClasspath,
								"io.camunda.application.StandaloneCamunda",
							];
			const processTitle =
				fixture.kind === "batch"
					? join(componentDir, "bin", "camunda.bat")
					: `java ${commandLineArgs.join(" ")}`;
			if (fixture.kind === "camunda-classpath") {
				mkdirSync(join(componentDir, "lib"), { recursive: true });
			}
			const child = spawn(
				process.execPath,
				[
					"-e",
					`process.title = ${JSON.stringify(processTitle)}; setInterval(() => {}, 1e9)`,
				],
				{ stdio: "ignore" },
			);
			let restoreProcessExecutablePaths: (() => void) | undefined;

			try {
				await new Promise<void>((resolveSpawn, rejectSpawn) => {
					child.once("spawn", () => resolveSpawn());
					child.once("error", rejectSpawn);
				});
				assert.ok(child.pid, `${fixture.id} must have a PID`);
				assert.ok(
					await pollUntil(
						async () => {
							const commandLine = execFileSync(
								"ps",
								["-o", "command=", "-p", String(child.pid)],
								{ encoding: "utf-8" },
							);
							return (
								child.exitCode === null &&
								child.signalCode === null &&
								commandLine.trim() === processTitle &&
								(!plugin.platformSupportsProcessSignature() ||
									plugin.processStartSignature(child.pid) !== null)
							);
						},
						5000,
						50,
					),
					`${fixture.id} command line must reach its simulated process title before stop`,
				);
				const executablePath =
					fixture.kind === "batch"
						? join(componentDir, "bin", "camunda")
						: join(cacheDir, "mock-java", "bin", "java");
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{ [child.pid]: executablePath },
					join(cacheDir, "mock-bin"),
				);
				const observedCommandLine = execFileSync(
					"ps",
					["-o", "command=", "-p", String(child.pid)],
					{ encoding: "utf-8" },
				).trim();
				assert.ok(
					plugin.commandLineIncludesClusterLauncher(
						observedCommandLine,
						{ path: pidfile },
						version,
					),
					`${fixture.id} command line must establish cluster ownership: ${observedCommandLine}`,
				);
				writeFileSync(pidfile, `${stalePid}\n${child.pid}`);
				assert.deepStrictEqual(plugin.collectPidfilePids(cacheDir), [
					stalePid,
					child.pid,
				]);
				writeFileSync(
					join(installDir, C8RUN_BINARY),
					`#!/bin/sh\ntouch "${stopMarker}"\nkill -TERM ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.05; done\nrm -f "${pidfile}"\nexit 0\n`,
					{ mode: 0o755 },
				);
				assert.strictEqual(
					plugin.findC8RunBinaryPath({ cacheDir, version }),
					join(installDir, C8RUN_BINARY),
				);

				assert.strictEqual(
					await plugin.stopC8Run({ cacheDir, version }, false, {
						timeoutMs: 5000,
					}),
					version,
				);
				assert.equal(
					existsSync(stopMarker),
					true,
					`${fixture.id} launcher must be invoked`,
				);
				assert.ok(
					await pollUntil(
						async () => child.exitCode !== null || child.signalCode !== null,
						5000,
						50,
					),
					`${fixture.id} process must be stopped`,
				);
				assert.equal(existsSync(pidfile), false);
			} finally {
				restoreProcessExecutablePaths?.();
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		await new Promise<void>((resolveSpawn, rejectSpawn) => {
			child.once("spawn", () => resolveSpawn());
			child.once("error", rejectSpawn);
		});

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
				[stoppedChild, survivor].map(
					(child) =>
						new Promise<void>((resolveSpawn, rejectSpawn) => {
							child.once("spawn", () => resolveSpawn());
							child.once("error", rejectSpawn);
						}),
				),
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
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				survivor.once("spawn", () => resolveSpawn());
				survivor.once("error", rejectSpawn);
			});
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
				true,
				"an unverified launcher must not let c8run consume the pidfile",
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
		const replacement = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				replacement.once("spawn", () => resolveSpawn());
				replacement.once("error", rejectSpawn);
			});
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
		const replacement = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				replacement.once("spawn", () => resolveSpawn());
				replacement.once("error", rejectSpawn);
			});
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
		test(`does not pass a pre-snapshot reused PID from a ${durableIdentity} identity to c8run`, {
			skip: process.platform === "win32",
		}, async () => {
			const replacement = spawn(
				process.execPath,
				["-e", "setInterval(() => {}, 1e9)"],
				{ stdio: "ignore" },
			);

			try {
				await new Promise<void>((resolveSpawn, rejectSpawn) => {
					replacement.once("spawn", () => resolveSpawn());
					replacement.once("error", rejectSpawn);
				});
				assert.ok(replacement.pid, "replacement process must have a PID");

				const pid = replacement.pid;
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
				writeFileSync(join(tempDir, "cluster.active"), "running");
				writeFileSync(join(tempDir, "cluster.version"), version);
				if (durableIdentity === "signatureless") {
					plugin.writeRunningClusterRecord(tempDir, {
						version,
						pids: [pid],
						signatures: {},
					});
				}

				assert.strictEqual(
					plugin.readRunningClusterRecord(tempDir)?.signatures?.[pid],
					undefined,
					"the reused PID must have no trusted signature from an earlier start",
				);
				assert.ok(
					plugin.processStartSignature(pid),
					"the reused PID must have a current process signature at the first snapshot",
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
					"c8run must not consume a pidfile whose live PID has no ownership proof",
				);
				assert.strictEqual(
					plugin.isPidAlive(pid),
					true,
					"the unrelated process that reused the PID must remain alive",
				);
				assert.strictEqual(existsSync(pidfile), true);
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
	}

	test("reconciles post-stop pidfile scans with the attempted process identity", {
		skip: process.platform === "win32",
	}, async () => {
		const replacement = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				replacement.once("spawn", () => resolveSpawn());
				replacement.once("error", rejectSpawn);
			});
			assert.ok(replacement.pid, "replacement process must have a PID");

			const mockBinDir = join(tempDir, "mock-bin");
			const reuseMarker = join(tempDir, "pid-reused");
			const installDir = join(tempDir, "c8run-8.10.1", "c8run-8.10.1");
			const pidfile = join(installDir, "camunda.process");
			mkdirSync(mockBinDir, { recursive: true });
			mkdirSync(installDir, { recursive: true });
			writeFileSync(
				join(mockBinDir, "ps"),
				`#!/bin/sh\nif [ "$2" = "command=" ]; then\n  printf '%s\\n' '${installDir}/camunda-zeebe-8.10.1/bin/camunda'\n  exit 0\nfi\nif [ -f "${reuseMarker}" ]; then\n  printf '%s\\n' 'Tue Jan 2 00:00:00 2020 /replacement'\nelse\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\nfi\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{
					[replacement.pid]: join(
						installDir,
						"camunda-zeebe-8.10.1",
						"bin",
						"camunda",
					),
				},
				mockBinDir,
			);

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
			restoreProcessExecutablePaths?.();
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
		const survivor = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				survivor.once("spawn", () => resolveSpawn());
				survivor.once("error", rejectSpawn);
			});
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
		const first = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const second = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await Promise.all(
				[first, second].map(
					(child) =>
						new Promise<void>((resolveSpawn, rejectSpawn) => {
							child.once("spawn", () => resolveSpawn());
							child.once("error", rejectSpawn);
						}),
				),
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
				`#!/bin/sh\nif [ "$2" = "command=" ]; then\n  if [ "$4" = "${first.pid}" ]; then\n    printf '%s\\n' '${firstInstallDir}/camunda-zeebe-8.10.1/bin/camunda'\n  else\n    printf '%s\\n' '${secondInstallDir}/camunda-zeebe-8.10.2/bin/camunda'\n  fi\n  exit 0\nfi\nif [ "$4" = "${second.pid}" ] && [ -f "${reuseMarker}" ]; then\n  printf '%s\\n' 'Tue Jan 2 00:00:00 2020 /replacement'\nelse\n  printf '%s\\n' 'Mon Jan 1 00:00:00 2020 /cluster'\nfi\n`,
				{ mode: 0o755 },
			);
			os.platform = () => "darwin";
			syncBuiltinESMExports();
			process.env.PATH = originalPath
				? `${mockBinDir}${delimiter}${originalPath}`
				: mockBinDir;
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{
					[first.pid]: join(
						firstInstallDir,
						"camunda-zeebe-8.10.1",
						"bin",
						"camunda",
					),
					[second.pid]: join(
						secondInstallDir,
						"camunda-zeebe-8.10.2",
						"bin",
						"camunda",
					),
				},
				mockBinDir,
			);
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
			restoreProcessExecutablePaths?.();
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
		const staleProcess = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const survivor = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await Promise.all(
				[staleProcess, survivor].map(
					(child) =>
						new Promise<void>((resolveSpawn, rejectSpawn) => {
							child.once("spawn", () => resolveSpawn());
							child.once("error", rejectSpawn);
						}),
				),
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
		const first = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const second = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await Promise.all(
				[first, second].map(
					(child) =>
						new Promise<void>((resolveSpawn, rejectSpawn) => {
							child.once("spawn", () => resolveSpawn());
							child.once("error", rejectSpawn);
						}),
				),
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
		const survivor = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				survivor.once("spawn", () => resolveSpawn());
				survivor.once("error", rejectSpawn);
			});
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
			let restoreProcessExecutablePaths: (() => void) | undefined;
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});

			try {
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
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{
						[child.pid]: join(
							runningBinaryDir,
							"camunda-zeebe-8.10.5",
							"bin",
							"camunda",
						),
					},
					join(tempDir, "mock-bin"),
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
				restoreProcessExecutablePaths?.();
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
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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
		const survivor = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				survivor.once("spawn", () => resolveSpawn());
				survivor.once("error", rejectSpawn);
			});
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
		const orphan = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);

		try {
			await Promise.all(
				[survivor, stoppedByNextVersion, orphan].map(
					(child) =>
						new Promise<void>((resolveSpawn, rejectSpawn) => {
							child.once("spawn", () => resolveSpawn());
							child.once("error", rejectSpawn);
						}),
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
			let restoreProcessExecutablePaths: (() => void) | undefined;

			try {
				await Promise.all(
					[survivor, nextVersion].map(
						(child) =>
							new Promise<void>((resolveSpawn, rejectSpawn) => {
								child.once("spawn", () => resolveSpawn());
								child.once("error", rejectSpawn);
							}),
					),
				);
				assert.ok(survivor.pid, "first version process must have a PID");
				assert.ok(nextVersion.pid, "second version process must have a PID");
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{
						[survivor.pid]: join(
							firstVersionDir,
							"camunda-zeebe-8.10.1",
							"bin",
							"camunda",
						),
						[nextVersion.pid]: join(
							secondVersionDir,
							"camunda-zeebe-8.10.2",
							"bin",
							"camunda",
						),
					},
					join(tempDir, "mock-bin"),
				);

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
				restoreProcessExecutablePaths?.();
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
			let restoreProcessExecutablePaths: (() => void) | undefined;

			try {
				await Promise.all(
					[original, survivor, nextVersion].map(
						(child) =>
							new Promise<void>((resolveSpawn, rejectSpawn) => {
								child.once("spawn", () => resolveSpawn());
								child.once("error", rejectSpawn);
							}),
					),
				);
				assert.ok(original.pid, "first version process must have a PID");
				assert.ok(survivor.pid, "late pidfile process must have a PID");
				assert.ok(nextVersion.pid, "second version process must have a PID");
				restoreProcessExecutablePaths = mockProcessExecutablePaths(
					{
						[original.pid]: join(
							firstVersionDir,
							"camunda-zeebe-8.10.1",
							"bin",
							"camunda",
						),
						[nextVersion.pid]: join(
							secondVersionDir,
							"camunda-zeebe-8.10.2",
							"bin",
							"camunda",
						),
					},
					join(tempDir, "mock-bin"),
				);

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
				restoreProcessExecutablePaths?.();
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
		const unrelatedChild = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const clusterChild = spawnClusterLauncher(
			join(runningBinaryDir, "camunda-zeebe-8.10.5", "bin", "camunda"),
		);
		let restoreProcessExecutablePaths: (() => void) | undefined;

		try {
			await Promise.all(
				[unrelatedChild, clusterChild].map(
					(child) =>
						new Promise<void>((resolveSpawn, rejectSpawn) => {
							child.once("spawn", () => resolveSpawn());
							child.once("error", rejectSpawn);
						}),
				),
			);
			assert.ok(unrelatedChild.pid, "unrelated child must have a PID");
			assert.ok(clusterChild.pid, "cluster child must have a PID");
			restoreProcessExecutablePaths = mockProcessExecutablePaths(
				{
					[clusterChild.pid]: join(
						runningBinaryDir,
						"camunda-zeebe-8.10.5",
						"bin",
						"camunda",
					),
				},
				join(tempDir, "mock-bin"),
			);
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
			restoreProcessExecutablePaths?.();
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		await new Promise<void>((resolveSpawn, rejectSpawn) => {
			child.once("spawn", () => resolveSpawn());
			child.once("error", rejectSpawn);
		});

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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		const originalPlatform = os.platform;
		const originalPath = process.env.PATH;

		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		await new Promise<void>((resolveSpawn, rejectSpawn) => {
			child.once("spawn", () => resolveSpawn());
			child.once("error", rejectSpawn);
		});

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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		return new Promise<void>((resolveSpawn, rejectSpawn) => {
			child.once("spawn", () => resolveSpawn());
			child.once("error", rejectSpawn);
		})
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1e9)"],
			{ stdio: "ignore" },
		);
		try {
			await new Promise<void>((resolveSpawn, rejectSpawn) => {
				child.once("spawn", () => resolveSpawn());
				child.once("error", rejectSpawn);
			});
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

describe("Cluster Plugin – parseSecretsArgs", () => {
	test("returns the tail unchanged when there is no --c8-version", () => {
		const result = plugin.parseSecretsArgs(["set", "API_KEY"]);
		assert.deepStrictEqual(result, {
			version: null,
			passthrough: ["set", "API_KEY"],
		});
	});

	test("strips a leading --c8-version and its value", () => {
		const result = plugin.parseSecretsArgs(["--c8-version", "8.10", "list"]);
		assert.deepStrictEqual(result, { version: "8.10", passthrough: ["list"] });
	});

	test("strips a leading --c8-version=<value> form", () => {
		const result = plugin.parseSecretsArgs(["--c8-version=8.10", "list"]);
		assert.deepStrictEqual(result, { version: "8.10", passthrough: ["list"] });
	});

	test("throws when --c8-version=<value> has an empty value", () => {
		assert.throws(
			() => plugin.parseSecretsArgs(["--c8-version=", "list"]),
			/Missing value for --c8-version/,
		);
	});

	test("leaves a non-leading --c8-version untouched", () => {
		const result = plugin.parseSecretsArgs(["list", "--c8-version", "8.10"]);
		assert.deepStrictEqual(result, {
			version: null,
			passthrough: ["list", "--c8-version", "8.10"],
		});
	});

	test("forwards an unknown verb unchanged (no c8ctl-side allowlist)", () => {
		const result = plugin.parseSecretsArgs(["doctor"]);
		assert.deepStrictEqual(result, { version: null, passthrough: ["doctor"] });
	});

	test("throws on an empty tail", () => {
		assert.throws(
			() => plugin.parseSecretsArgs([]),
			/usage: c8ctl cluster secrets/,
		);
	});

	test("throws when --c8-version has no value", () => {
		assert.throws(
			() => plugin.parseSecretsArgs(["--c8-version"]),
			/Missing value for --c8-version/,
		);
	});

	test("throws when --c8-version's value looks like a flag", () => {
		assert.throws(
			() => plugin.parseSecretsArgs(["--c8-version", "--stdin"]),
			/Missing value for --c8-version/,
		);
	});
});

describe("Cluster Plugin – resolveSecretsPaths", () => {
	test("absolutizes a relative import file against cwd", () => {
		const result = plugin.resolveSecretsPaths(["import", "./secrets.env"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, [
			"import",
			resolve("/home/user/project", "./secrets.env"),
		]);
	});

	test("leaves '-' (stdin) untouched for import", () => {
		const result = plugin.resolveSecretsPaths(["import", "-"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, ["import", "-"]);
	});

	test("leaves an already-absolute import path untouched", () => {
		const result = plugin.resolveSecretsPaths(["import", "/already/abs.env"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, ["import", "/already/abs.env"]);
	});

	test("leaves non-import verbs untouched", () => {
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, ["list"]);
	});

	test("absolutizes a relative C8RUN_SECRETS_DIR without mutating the input env", () => {
		const env = { C8RUN_SECRETS_DIR: ".secrets" };
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user",
			env,
		});
		assert.strictEqual(
			result.env.C8RUN_SECRETS_DIR,
			resolve("/home/user", ".secrets"),
		);
		assert.strictEqual(
			env.C8RUN_SECRETS_DIR,
			".secrets",
			"input env must not be mutated",
		);
	});

	test("leaves an already-absolute C8RUN_SECRETS_DIR untouched", () => {
		const env = { C8RUN_SECRETS_DIR: "/abs/secrets" };
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user",
			env,
		});
		assert.strictEqual(result.env.C8RUN_SECRETS_DIR, "/abs/secrets");
	});

	test("returns the same env reference when there is nothing to resolve", () => {
		const env = {};
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user",
			env,
		});
		assert.strictEqual(result.env, env);
	});
});

describe("Cluster Plugin – selectSecretsVersion", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("an explicit version always wins", async () => {
		const result = await plugin.selectSecretsVersion(tempDir, {
			explicit: "8.9.0-alpha5",
		});
		assert.strictEqual(result, "8.9.0-alpha5");
	});

	test("rejects an invalid explicit version", async () => {
		await assert.rejects(
			() => plugin.selectSecretsVersion(tempDir, { explicit: "../evil" }),
			/Invalid version string/,
		);
	});

	test("prefers the currently running cluster's version over installed ones", async () => {
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.9.0-alpha5");
		mkdirSync(join(tempDir, "c8run-8.10"), { recursive: true });
		const runningDir = join(
			tempDir,
			"c8run-8.9.0-alpha5",
			"c8run-8.9.0-alpha5.1",
		);
		mkdirSync(runningDir, { recursive: true });
		writeFileSync(join(runningDir, "camunda.process"), String(process.pid));

		const result = await plugin.selectSecretsVersion(tempDir, {});
		assert.strictEqual(result, "8.9.0-alpha5");
	});

	test("falls back to the highest installed version when nothing is running", async () => {
		mkdirSync(join(tempDir, "c8run-8.8"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.10"), { recursive: true });

		const result = await plugin.selectSecretsVersion(tempDir, {});
		assert.strictEqual(result, "8.10");
	});

	test("returns null when nothing is running or installed", async () => {
		const result = await plugin.selectSecretsVersion(tempDir, {});
		assert.strictEqual(result, null);
	});
});

describe("Cluster Plugin – mapSecretsFailure", () => {
	test("returns null on a successful exit", () => {
		const result = plugin.mapSecretsFailure(
			0,
			"unsupported operation: secrets",
			"8.9",
		);
		assert.strictEqual(result, null);
	});

	test("maps c8run's unsupported-operation error to an upgrade hint", () => {
		const result = plugin.mapSecretsFailure(
			1,
			"unsupported operation: secrets\n",
			"8.9",
		);
		assert.ok(result?.includes("8.9"), "hint should name the resolved version");
		assert.ok(
			result?.includes("c8ctl cluster install 8.9"),
			"hint should suggest refreshing the install",
		);
	});

	test("leaves any other c8run failure untouched", () => {
		const result = plugin.mapSecretsFailure(
			1,
			'invalid secret name "1BAD"',
			"8.9",
		);
		assert.strictEqual(result, null);
	});
});

describe("Cluster Plugin – runClusterSecrets", () => {
	let tempDir: string;
	let captured: string[];
	let originalError: typeof console.error;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalError = console.error;
		console.error = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		console.error = originalError;
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	function installFakeBinary(version: string) {
		const binaryDir = join(tempDir, `c8run-${version}`, `c8run-${version}.1`);
		mkdirSync(binaryDir, { recursive: true });
		const binaryPath = join(binaryDir, C8RUN_BINARY);
		writeFileSync(binaryPath, "");
		return binaryPath;
	}

	/** Minimal stand-in for the ChildProcess spawn() returns: an EventEmitter with a stderr stream. */
	class FakeC8RunProcess extends EventEmitter {
		readonly stderr = new EventEmitter();
	}

	function makeFakeSpawn({
		exitCode = 0,
		stderrChunks = [],
	}: {
		exitCode?: number;
		stderrChunks?: string[];
	} = {}) {
		const calls: {
			command: string;
			args: string[];
			options: Record<string, unknown>;
		}[] = [];
		const spawnFn = (
			command: string,
			args: string[],
			options: Record<string, unknown>,
		) => {
			const proc = new FakeC8RunProcess();
			calls.push({ command, args, options });
			queueMicrotask(() => {
				for (const chunk of stderrChunks) {
					proc.stderr.emit("data", Buffer.from(chunk));
				}
				proc.emit("close", exitCode);
			});
			return proc;
		};
		return { spawnFn, calls };
	}

	test("spawns c8run secrets with the forwarded args, inherited stdio, and the binary's own cwd", async () => {
		const binaryPath = installFakeBinary("8.9");
		const { spawnFn, calls } = makeFakeSpawn();

		await plugin.runClusterSecrets(tempDir, ["set", "API_KEY", "--stdin"], {
			explicitVersion: "8.9",
			spawnFn,
			cwd: tempDir,
			env: {},
		});

		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].command, binaryPath);
		assert.deepStrictEqual(calls[0].args, [
			"secrets",
			"set",
			"API_KEY",
			"--stdin",
		]);
		assert.strictEqual(calls[0].options.cwd, dirname(binaryPath));
		assert.deepStrictEqual(calls[0].options.stdio, [
			"inherit",
			"inherit",
			"pipe",
		]);
	});

	test("propagates a non-zero exit code from c8run", async () => {
		installFakeBinary("8.9");
		const { spawnFn } = makeFakeSpawn({ exitCode: 3 });
		let exitCode: number | string | null | undefined;
		const restoreExit = mockProcessExit((code) => {
			exitCode = code;
		});

		try {
			await plugin
				.runClusterSecrets(tempDir, ["list"], {
					explicitVersion: "8.9",
					spawnFn,
					cwd: tempDir,
					env: {},
				})
				.catch(() => {});
		} finally {
			restoreExit();
		}

		assert.strictEqual(exitCode, 3);
	});

	test("maps c8run's unsupported-operation stderr to an upgrade hint", async () => {
		installFakeBinary("8.9");
		const { spawnFn } = makeFakeSpawn({
			exitCode: 1,
			stderrChunks: ["unsupported operation: secrets\n"],
		});
		const restoreExit = mockProcessExit();

		try {
			await plugin
				.runClusterSecrets(tempDir, ["list"], {
					explicitVersion: "8.9",
					spawnFn,
					cwd: tempDir,
					env: {},
				})
				.catch(() => {});
		} finally {
			restoreExit();
		}

		const output = captured.join("\n");
		assert.ok(output.includes('does not support "secrets"'));
		assert.ok(output.includes("c8ctl cluster install 8.9"));
	});

	test("exits 1 with an install hint when nothing is installed", async () => {
		const { spawnFn, calls } = makeFakeSpawn();
		const restoreExit = mockProcessExit();

		try {
			await plugin
				.runClusterSecrets(tempDir, ["list"], {
					spawnFn,
					cwd: tempDir,
					env: {},
				})
				.catch(() => {});
		} finally {
			restoreExit();
		}

		assert.strictEqual(
			calls.length,
			0,
			"should never spawn without a resolved version",
		);
		const output = captured.join("\n");
		assert.ok(output.includes("No c8run installed locally"));
	});
});
