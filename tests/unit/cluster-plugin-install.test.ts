/**
 * Unit tests for the cluster plugin: install, purge, delete and binary paths
 */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	installNetworkGuard,
	plugin,
	withUnreachableDownloadCenter,
} from "../utils/cluster-plugin.ts";
import { mockProcessExit } from "../utils/mocks.ts";

installNetworkGuard();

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

	for (const [label, response] of [
		["the remote reports an ETag", { etag: '"etag-remote"' }],
		[
			"the remote reports only Last-Modified",
			{ lm: "Sat, 12 Dec 2026 10:00:00 GMT" },
		],
		["the remote reports no version signal", {}],
		["the update check fails (offline)", null],
	] as const) {
		test(`keeps an older cached build without an ETag file and its runtime data when ${label}`, async () => {
			const config = {
				cacheDir: tempDir,
				version: "8.8",
				isRolling: true,
				checkForUpdates: true,
			};
			// A build cached before c8ctl stored ETags: binary plus runtime data.
			const installDir = join(tempDir, "c8run-8.8");
			const binaryDir = join(installDir, "c8run-8.8.1");
			const dataFile = join(binaryDir, "camunda-data", "segment.log");
			const journalFile = join(
				binaryDir,
				"camunda-zeebe-8.8.1",
				"data",
				"raft-partition",
				"journal.log",
			);
			mkdirSync(dirname(dataFile), { recursive: true });
			mkdirSync(dirname(journalFile), { recursive: true });
			writeFileSync(join(binaryDir, C8RUN_BINARY), "");
			writeFileSync(dataFile, "process data");
			writeFileSync(journalFile, "journal");
			assert.strictEqual(plugin.readStoredETag(config), null);

			const requests: string[] = [];
			const originalFetch = globalThis.fetch;
			Object.defineProperty(globalThis, "fetch", {
				value: async (_url: string, init?: { method?: string }) => {
					requests.push(init?.method ?? "GET");
					if (response === null) throw new Error("getaddrinfo ENOTFOUND");
					return {
						ok: true,
						headers: {
							get: (h: string) =>
								h === "etag"
									? "etag" in response
										? response.etag
										: null
									: h === "last-modified"
										? "lm" in response
											? response.lm
											: null
										: null,
						},
					};
				},
				writable: true,
				configurable: true,
			});

			try {
				await plugin.ensureC8RunInstalled(config);
			} finally {
				Object.defineProperty(globalThis, "fetch", {
					value: originalFetch,
					writable: true,
					configurable: true,
				});
			}

			assert.deepStrictEqual(
				requests,
				["HEAD"],
				"only the update check, no download",
			);
			assert.strictEqual(readFileSync(dataFile, "utf-8"), "process data");
			assert.strictEqual(readFileSync(journalFile, "utf-8"), "journal");
			assert.ok(existsSync(join(binaryDir, C8RUN_BINARY)), "binary kept");
			const expected =
				response === null
					? null
					: "etag" in response
						? response.etag
						: "lm" in response
							? response.lm
							: null;
			assert.strictEqual(
				plugin.readStoredETag(config),
				expected,
				"records the remote version signal (if any) for the next check",
			);
		});
	}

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

	test("refuses purge when the legacy marker and the record name different versions", async () => {
		const binaryDir = makeFakeInstall(tempDir, "8.10.1", "c8run-8.10.1");
		writeFileSync(join(binaryDir, "camunda.process"), String(process.pid));
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", active: true });
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.10.1");

		const restoreExit = mockProcessExit(() => {});
		try {
			await plugin.purgeClusterData(tempDir, "8.10.1").catch(() => {});
			assert.ok(
				captured.join("\n").includes("two different versions"),
				"Should refuse while the running version is ambiguous",
			);
			assert.ok(existsSync(join(binaryDir, "camunda-data")));
			assert.ok(existsSync(join(tempDir, "cluster.version")));
			assert.strictEqual(
				plugin.readRunningClusterRecord(tempDir)?.version,
				"8.9",
			);
		} finally {
			restoreExit();
		}
	});

	test("a marker that could not be deleted is not re-imported after migration", () => {
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", port: 8081 });
		// A directory cannot be removed by rmSync without `recursive`, standing
		// in for a locked marker file that survives the migration.
		mkdirSync(join(tempDir, "cluster.active"));
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir)?.active, true);
		assert.ok(existsSync(join(tempDir, "cluster.active")));
		// A failed start marks the record inactive.
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			port: 8081,
			startupFailed: true,
		});
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
	});

	test("a failed migration-note write imports nothing, so a failed start stays inactive", () => {
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.9");
		// A directory stands in for a migration note that cannot be written.
		mkdirSync(join(tempDir, "cluster.legacy-migrated"));
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		assert.ok(existsSync(join(tempDir, "cluster.active")));
		// A failed start records its version without the active flag.
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			port: 8081,
			startupFailed: true,
		});
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		assert.notStrictEqual(
			JSON.parse(readFileSync(join(tempDir, "cluster.pids"), "utf-8")).active,
			true,
		);
	});

	test("a failed migration-note write does not restore active after a partial stop", () => {
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", port: 8081 });
		writeFileSync(join(tempDir, "cluster.active"), "");
		mkdirSync(join(tempDir, "cluster.legacy-migrated"));
		assert.strictEqual(plugin.readRunningClusterRecord(tempDir), null);
		// A partial stop keeps a surviving PID but clears the active flag.
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.9",
			port: 8081,
			pids: [process.pid],
		});
		assert.notStrictEqual(
			plugin.readRunningClusterRecord(tempDir)?.active,
			true,
		);
	});

	test("a failed record write rolls back the migration note", () => {
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.9");
		// A directory stands in for a record that cannot be replaced.
		mkdirSync(join(tempDir, "cluster.pids"));
		plugin.readRunningClusterRecord(tempDir);
		assert.ok(!existsSync(join(tempDir, "cluster.legacy-migrated")));
		assert.ok(existsSync(join(tempDir, "cluster.active")));
		assert.ok(existsSync(join(tempDir, "cluster.version")));
	});

	test("an undeletable migration leftover does not break reading the record", () => {
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", active: true });
		// A directory stands in for a locked cluster.legacy-migrated file.
		mkdirSync(join(tempDir, "cluster.legacy-migrated"));
		assert.strictEqual(
			plugin.readRunningClusterRecord(tempDir)?.version,
			"8.9",
		);
		assert.strictEqual(
			plugin.readRunningClusterRecord(tempDir)?.version,
			"8.9",
		);
	});

	test("already-migrated leftover markers are not a version conflict", () => {
		const markers = ["cluster.active", "cluster.version", "cluster.port"].map(
			(name) => join(tempDir, name),
		);
		writeFileSync(markers[1], "8.9");
		// Record the markers as migrated, the way a migration that could not
		// delete them does (same identity: inode, size, mtime, birthtime).
		const identity = JSON.stringify(
			markers.map((file) => {
				if (!existsSync(file)) return null;
				const { ino, size, mtimeMs, birthtimeMs } = statSync(file);
				return [ino, size, mtimeMs, birthtimeMs];
			}),
		);
		writeFileSync(join(tempDir, "cluster.legacy-migrated"), identity);
		plugin.writeRunningClusterRecord(tempDir, {
			version: "8.10.1",
			active: true,
		});
		assert.strictEqual(plugin.hasConflictingLegacyMarker(tempDir), false);
		// Without the migration note the same marker is a real conflict.
		rmSync(join(tempDir, "cluster.legacy-migrated"));
		assert.strictEqual(plugin.hasConflictingLegacyMarker(tempDir), true);
	});

	test("an unreadable migration note still reports a conflicting marker", () => {
		writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", active: true });
		// A directory stands in for an unreadable cluster.legacy-migrated file.
		mkdirSync(join(tempDir, "cluster.legacy-migrated"));
		assert.strictEqual(plugin.hasConflictingLegacyMarker(tempDir), true);
	});

	test("an unreadable version marker reports a conflict when the record owns a cluster", () => {
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", active: true });
		// A directory stands in for an unreadable cluster.version file.
		mkdirSync(join(tempDir, "cluster.version"));
		assert.strictEqual(plugin.hasConflictingLegacyMarker(tempDir), true);
	});

	test("an unreadable version marker is no conflict when no record owns a cluster", () => {
		mkdirSync(join(tempDir, "cluster.version"));
		assert.strictEqual(plugin.hasConflictingLegacyMarker(tempDir), false);
	});

	test("a marker naming another version replaces a record that owns no cluster", () => {
		plugin.writeRunningClusterRecord(tempDir, { version: "8.9", port: 8081 });
		writeFileSync(join(tempDir, "cluster.active"), "");
		writeFileSync(join(tempDir, "cluster.version"), "8.10.1");
		writeFileSync(join(tempDir, "cluster.port"), "9091");
		const record = plugin.readRunningClusterRecord(tempDir);
		assert.strictEqual(record?.version, "8.10.1");
		assert.strictEqual(record?.port, 9091);
		assert.strictEqual(record?.active, true);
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
