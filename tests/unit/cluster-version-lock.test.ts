/**
 * Cross-process version lock for the cluster plugin (#569): a start in its
 * spawn window must not have its install removed by a concurrent
 * install/delete/purge of the same version.
 */

import assert from "node:assert";
import { type ChildProcess, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

// @ts-expect-error — JS plugin has no declaration file
const plugin = await import("../../default-plugins/cluster/c8ctl-plugin.js");

/** Spawn a separate process that holds the version lock, like a concurrent start. */
async function holdLockInChild(
	lockPath: string,
): Promise<{ child: ChildProcess }> {
	const script = `
const fs = require('node:fs');
const fd = fs.openSync(${JSON.stringify(lockPath)}, 'wx');
fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, operation: 'cluster start' }));
fs.closeSync(fd);
process.stdout.write('locked\\n');
setInterval(() => {}, 1000);
`;
	const child = spawn(process.execPath, ["-e", script], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => reject(new Error(`holder exited ${code}`)));
		child.stdout?.on("data", (d: Buffer) => {
			if (d.toString().includes("locked")) resolve();
		});
	});
	return { child };
}

async function killAndWait(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = new Promise((r) => child.once("exit", r));
	child.kill("SIGKILL");
	await exited;
}

describe("Cluster Plugin – version lock (#569)", () => {
	let tempDir: string;
	let child: ChildProcess | undefined;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-lock-"));
	});

	afterEach(async () => {
		if (child) await killAndWait(child);
		child = undefined;
		rmSync(tempDir, { recursive: true, force: true });
	});

	test("acquire creates and release removes the lockfile", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			operation: "test",
		});
		const owner = JSON.parse(readFileSync(lockPath, "utf-8"));
		assert.strictEqual(owner.pid, process.pid);
		release();
		assert.strictEqual(existsSync(lockPath), false);
	});

	test("the lock is re-entrant within one process", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const outer = await plugin.acquireVersionLock(tempDir, "8.9");
		const inner = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		inner();
		assert.strictEqual(existsSync(lockPath), true);
		outer();
		assert.strictEqual(existsSync(lockPath), false);
	});

	test("purge refuses to remove an install while a concurrent start holds the lock", async () => {
		const versionDir = join(tempDir, "c8run-8.9", "c8run-8.9.5");
		mkdirSync(versionDir, { recursive: true });
		({ child } = await holdLockInChild(
			plugin.getVersionLockPath(tempDir, "8.9"),
		));

		// No pidfile or running record yet: the start is in its spawn window.
		assert.strictEqual(plugin.isVersionInstanceRunning(tempDir, "8.9"), false);
		assert.throws(
			() => plugin.purgeInstalledVersion({ cacheDir: tempDir, version: "8.9" }),
			/in use by another c8ctl process/,
		);
		assert.strictEqual(existsSync(versionDir), true);
	});

	test("a concurrent install waits and then fails while the lock is held", async () => {
		({ child } = await holdLockInChild(
			plugin.getVersionLockPath(tempDir, "8.9"),
		));
		await assert.rejects(
			plugin.acquireVersionLock(tempDir, "8.9", {
				operation: "cluster install",
				timeoutMs: 200,
				pollMs: 20,
			}),
			/c8run 8\.9 is in use by another c8ctl process \(PID \d+, cluster start\)/,
		);
	});

	test("a waiting operation proceeds once the holder releases", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		({ child } = await holdLockInChild(lockPath));
		const holder = child;
		const pending = plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 10_000,
			pollMs: 20,
		});
		rmSync(lockPath);
		const release = await pending;
		assert.strictEqual(
			JSON.parse(readFileSync(lockPath, "utf-8")).pid,
			process.pid,
		);
		release();
		await killAndWait(holder);
	});

	test("a lock left by a crashed holder is recovered", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		({ child } = await holdLockInChild(lockPath));
		await killAndWait(child);
		child = undefined;

		assert.strictEqual(plugin.versionLockHolder(tempDir, "8.9"), null);
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		assert.strictEqual(
			JSON.parse(readFileSync(lockPath, "utf-8")).pid,
			process.pid,
		);
		release();
	});

	test("an old unreadable lock is treated as stale, a fresh one is not", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		writeFileSync(lockPath, "");
		assert.notStrictEqual(plugin.versionLockHolder(tempDir, "8.9"), null);
		const old = new Date(Date.now() - 60_000);
		utimesSync(lockPath, old, old);
		assert.strictEqual(plugin.versionLockHolder(tempDir, "8.9"), null);
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		release();
	});

	test("locks are per version", async () => {
		({ child } = await holdLockInChild(
			plugin.getVersionLockPath(tempDir, "8.9"),
		));
		const release = await plugin.acquireVersionLock(tempDir, "8.8", {
			timeoutMs: 0,
		});
		release();
	});
});
