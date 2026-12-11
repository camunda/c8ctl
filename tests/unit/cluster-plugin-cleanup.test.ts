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
import {
	C8RUN_BINARY,
	plugin,
	withUnreachableDownloadCenter,
} from "../utils/cluster-plugin-test-helpers.ts";
import { mockProcessExit } from "../utils/mocks.ts";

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
