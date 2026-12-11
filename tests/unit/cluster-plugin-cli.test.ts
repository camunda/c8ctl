/** Unit tests for the cluster plugin (default-plugins/cluster) */

import assert from "node:assert";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { C8RUN_BINARY, plugin } from "../utils/cluster-plugin-test-helpers.ts";
import { mockProcessExit } from "../utils/mocks.ts";
import { pollUntil } from "../utils/polling.ts";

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
