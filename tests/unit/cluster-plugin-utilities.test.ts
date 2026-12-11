/** Unit tests for the cluster plugin (default-plugins/cluster) */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { C8RUN_BINARY, plugin } from "../utils/cluster-plugin-test-helpers.ts";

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
