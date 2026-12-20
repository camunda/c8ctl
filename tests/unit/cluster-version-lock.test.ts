/**
 * Cross-process version lock for the cluster plugin: a start in its
 * spawn window must not have its install removed by a concurrent
 * install/delete/purge of the same version.
 */

import assert from "node:assert";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";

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

describe("Cluster Plugin – version lock", () => {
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

	test("install --from refuses to (re)link while a start holds the lock", async () => {
		const build = join(tempDir, "src", "c8run");
		mkdirSync(build, { recursive: true });
		writeFileSync(
			join(build, process.platform === "win32" ? "c8run.exe" : "c8run"),
			"",
		);
		({ child } = await holdLockInChild(
			plugin.getVersionLockPath(tempDir, "8.10.0"),
		));
		const result = await c8WithEnv(
			{ C8RUN_CACHE_DIR: tempDir, C8CTL_CLUSTER_LOCK_WAIT_MS: "200" },
			"cluster",
			"install",
			"--from",
			build,
			"--as",
			"8.10.0",
		);
		assert.notStrictEqual(result.status, 0);
		assert.match(
			result.stdout + result.stderr,
			/in use by another c8ctl process/,
		);
		assert.strictEqual(existsSync(join(tempDir, "c8run-8.10.0")), false);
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

	test("a dead holder's lock stays reserved while its launcher is alive", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		({ child } = await holdLockInChild(join(tempDir, "launcher.lock")));
		const launcherPid = child.pid;
		// A holder PID that is certainly gone (exited child).
		const dead = spawn(process.execPath, ["-e", ""]);
		await new Promise((r) => dead.once("exit", r));
		writeFileSync(
			lockPath,
			JSON.stringify({
				pid: dead.pid,
				operation: "cluster start",
				launcher: { pid: launcherPid },
			}),
		);
		assert.notStrictEqual(plugin.versionLockHolder(tempDir, "8.9"), null);
		await assert.rejects(
			plugin.acquireVersionLock(tempDir, "8.9", { timeoutMs: 0 }),
			/in use/,
		);
		assert.strictEqual(plugin.tryAcquireVersionLockSync(tempDir, "8.9"), null);

		await killAndWait(child);
		child = undefined;
		assert.strictEqual(plugin.versionLockHolder(tempDir, "8.9"), null);
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		release();
	});

	test("recordVersionLockLauncher stores the launcher in a held lock only", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		assert.strictEqual(
			plugin.recordVersionLockLauncher(tempDir, "8.9", process.pid),
			false,
		);
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		assert.strictEqual(
			plugin.recordVersionLockLauncher(tempDir, "8.9", process.pid),
			true,
		);
		const owner = JSON.parse(readFileSync(lockPath, "utf-8"));
		assert.strictEqual(owner.pid, process.pid);
		assert.strictEqual(owner.launcher.pid, process.pid);
		release();
		assert.strictEqual(existsSync(lockPath), false);
	});

	test("an exiting holder keeps the lock while its recorded child is alive", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{
				stdio: "ignore",
			},
		);
		try {
			assert.ok(Number.isInteger(child.pid));
			await plugin.acquireVersionLock(tempDir, "8.9", { timeoutMs: 0 });
			assert.ok(plugin.recordVersionLockLauncher(tempDir, "8.9", child.pid));
			plugin.releaseHeldVersionLocksOnExit();
			assert.strictEqual(existsSync(lockPath), true);
		} finally {
			child.kill("SIGKILL");
			await once(child, "exit");
		}
		rmSync(lockPath, { force: true });
		await plugin.acquireVersionLock(tempDir, "8.9", { timeoutMs: 0 });
		assert.ok(plugin.recordVersionLockLauncher(tempDir, "8.9", child.pid));
		plugin.releaseHeldVersionLocksOnExit();
		assert.strictEqual(existsSync(lockPath), false);
	});

	test("the archive extractor is recorded in the held version lock", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		const archive = join(tempDir, "not-an-archive.tar.gz");
		writeFileSync(archive, "garbage");
		// The extraction fails, but the extractor was spawned and must be recorded.
		await assert.rejects(
			plugin._extractArchive(archive, join(tempDir, "out"), {
				lock: { cacheDir: tempDir, version: "8.9" },
			}),
		);
		const owner = JSON.parse(readFileSync(lockPath, "utf-8"));
		assert.strictEqual(owner.pid, process.pid);
		assert.ok(Number.isInteger(owner.launcher?.pid));
		assert.notStrictEqual(owner.launcher.pid, process.pid);
		release();
	});

	test("a lock is never visible without its content", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		let seen: string | undefined = "unset";
		const acquired = plugin.createLockFile(lockPath, '{"nonce":"mine"}', {
			_beforePublish: () => {
				// A stale-lock recoverer looking now must find no lock at all,
				// never an empty one it could judge stale and delete.
				seen = existsSync(lockPath)
					? readFileSync(lockPath, "utf-8")
					: undefined;
			},
		});
		assert.strictEqual(seen, undefined);
		assert.strictEqual(acquired, true);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), '{"nonce":"mine"}');
		assert.deepStrictEqual(
			readdirSync(tempDir, { recursive: true }).filter((f) =>
				String(f).endsWith(".new"),
			),
			[],
		);
	});

	test("a writer that loses the publish race does not acquire the lock", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const other = JSON.stringify({ pid: process.pid, nonce: "other" });
		const acquired = plugin.createLockFile(lockPath, '{"nonce":"mine"}', {
			_beforePublish: () => writeFileSync(lockPath, other),
		});
		assert.strictEqual(acquired, false);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), other);
	});

	test("createLockFile acquires a free lock and refuses an existing one", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		assert.strictEqual(plugin.createLockFile(lockPath, "a"), true);
		assert.strictEqual(plugin.createLockFile(lockPath, "b"), false);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), "a");
	});

	test("a failed launcher record leaves the lock held by this process", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const release = await plugin.acquireVersionLock(tempDir, "8.9", {
			timeoutMs: 0,
		});
		const tmpPath = `${lockPath}.${process.pid}.tmp`;
		mkdirSync(tmpPath); // makes the temp-file write fail
		assert.throws(() =>
			plugin.recordVersionLockLauncher(tempDir, "8.9", process.pid),
		);
		rmSync(tmpPath, { recursive: true });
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

	test("stale recovery never deletes a live replacement lock", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		// A stale lock that contender A has read...
		const staleRaw = JSON.stringify({ pid: 2 ** 22 + 1 });
		writeFileSync(lockPath, staleRaw);
		// ...then B replaces it with a live lock before A recovers.
		rmSync(lockPath);
		({ child } = await holdLockInChild(lockPath));
		const liveRaw = readFileSync(lockPath, "utf-8");
		plugin.removeStaleLock(lockPath, staleRaw);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), liveRaw);
		assert.strictEqual(existsSync(`${lockPath}.recover`), false);
		// A third contender still cannot take it.
		await assert.rejects(
			plugin.acquireVersionLock(tempDir, "8.9", { timeoutMs: 50, pollMs: 10 }),
			/in use by another c8ctl process/,
		);
	});

	test("a guard left by a dead recoverer is never freed; acquisition fails closed", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const guardPath = `${lockPath}.recover`;
		const deadRaw = JSON.stringify({ pid: 2 ** 22 + 1 });
		writeFileSync(lockPath, deadRaw);
		writeFileSync(guardPath, deadRaw);
		assert.deepStrictEqual(plugin.removeStaleLock(lockPath, deadRaw), {
			staleGuard: guardPath,
		});
		assert.strictEqual(readFileSync(guardPath, "utf-8"), deadRaw);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), deadRaw);
		// Fails well before the 30 s deadline (no spin until it) and names the
		// crash, not a live owner. The bound stays far below the deadline but
		// leaves room for a loaded Windows runner, where the liveness probe of
		// the dead pid alone can take seconds.
		const started = Date.now();
		await assert.rejects(
			plugin.acquireVersionLock(tempDir, "8.9", {
				timeoutMs: 30_000,
				pollMs: 10,
			}),
			(error: Error) =>
				error.message.includes(guardPath) &&
				error.message.includes("crashed") &&
				!error.message.includes("in use by"),
		);
		assert.ok(Date.now() - started < 15_000);
		assert.strictEqual(readFileSync(guardPath, "utf-8"), deadRaw);
	});

	test("a live guard is left alone", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		const guardPath = `${lockPath}.recover`;
		const deadRaw = JSON.stringify({ pid: 2 ** 22 + 1 });
		const liveRaw = JSON.stringify({ pid: process.pid });
		writeFileSync(lockPath, deadRaw);
		writeFileSync(guardPath, liveRaw);
		assert.deepStrictEqual(plugin.removeStaleLock(lockPath, deadRaw), {});
		assert.strictEqual(readFileSync(guardPath, "utf-8"), liveRaw);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), deadRaw);
	});

	test("many contenders racing over a stale lock: exactly one wins", async () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.9");
		writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 1 }));
		const script = `
const p = await import(${JSON.stringify(new URL("../../default-plugins/cluster/c8ctl-plugin.js", import.meta.url).href)});
try { await p.acquireVersionLock(${JSON.stringify(tempDir)}, '8.9', { timeoutMs: 1500, pollMs: 5 }); console.log('won'); setInterval(() => {}, 60000); }
catch { console.log('lost'); process.exit(0); }
`;
		const kids = Array.from({ length: 6 }, () =>
			spawn(process.execPath, ["--input-type=module", "-e", script], {
				stdio: ["ignore", "pipe", "inherit"],
			}),
		);
		const outs = await Promise.all(
			kids.map(
				(k) =>
					new Promise<string>((resolve) => {
						let out = "";
						k.stdout?.on("data", (d: Buffer) => {
							out += d.toString();
							if (/won|lost/.test(out)) resolve(out.trim());
						});
					}),
			),
		);
		await Promise.all(kids.map(killAndWait));
		assert.strictEqual(
			outs.filter((o) => o === "won").length,
			1,
			outs.join(","),
		);
	});

	test("the cache sweep leaves a locked version's backup alone", async () => {
		const backup = join(tempDir, `.replaced-c8run-8.9-${2 ** 22 + 1}`);
		mkdirSync(backup, { recursive: true });
		({ child } = await holdLockInChild(
			plugin.getVersionLockPath(tempDir, "8.9"),
		));
		plugin.sweepStaleInstallDirs(tempDir);
		assert.strictEqual(existsSync(backup), true);
		assert.strictEqual(existsSync(join(tempDir, "c8run-8.9")), false);
	});

	test("the cache sweep holds the version lock while restoring, then frees it", () => {
		const backup = join(tempDir, `.replaced-c8run-8.8-${2 ** 22 + 1}`);
		mkdirSync(backup, { recursive: true });
		plugin.sweepStaleInstallDirs(tempDir);
		assert.strictEqual(existsSync(join(tempDir, "c8run-8.8")), true);
		assert.strictEqual(
			existsSync(plugin.getVersionLockPath(tempDir, "8.8")),
			false,
		);
	});

	test("tryAcquireVersionLockSync refuses a live holder", async () => {
		({ child } = await holdLockInChild(
			plugin.getVersionLockPath(tempDir, "8.7"),
		));
		assert.strictEqual(plugin.tryAcquireVersionLockSync(tempDir, "8.7"), null);
	});

	test("a recover guard that is freed while being checked is a retry, not a crash", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.6");
		const guardPath = `${lockPath}.recover`;
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 3 }));
		// A guard that looks stale (dead pid) at the first read, then is freed
		// by its recoverer before the re-read.
		writeFileSync(guardPath, JSON.stringify({ pid: 2 ** 22 + 5 }));
		assert.deepStrictEqual(
			plugin.removeStaleLock(lockPath, "x", {
				_beforeGuardRecheck: () => rmSync(guardPath, { force: true }),
			}),
			{},
		);
	});

	test("a recover guard replaced while being checked is a retry, not a crash", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.6");
		const guardPath = `${lockPath}.recover`;
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 3 }));
		writeFileSync(guardPath, JSON.stringify({ pid: 2 ** 22 + 5 }));
		assert.deepStrictEqual(
			plugin.removeStaleLock(lockPath, "x", {
				_beforeGuardRecheck: () =>
					writeFileSync(guardPath, JSON.stringify({ pid: process.pid })),
			}),
			{},
		);
	});

	test("a dead recover guard that stays put is reported, not freed", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.6");
		const guardPath = `${lockPath}.recover`;
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 3 }));
		writeFileSync(guardPath, JSON.stringify({ pid: 2 ** 22 + 5 }));
		assert.deepStrictEqual(plugin.removeStaleLock(lockPath, "x"), {
			staleGuard: guardPath,
		});
		assert.strictEqual(existsSync(guardPath), true);
	});

	test("a paused live recoverer's guard is never reported as crashed, however old (fake clock)", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.5");
		const guardPath = `${lockPath}.recover`;
		const deadRaw = JSON.stringify({ pid: 2 ** 22 + 3 });
		writeFileSync(lockPath, deadRaw);
		// A live recoverer (this process) that is paused while holding the
		// guard, and one paused before older versions wrote its content.
		const liveRaw = JSON.stringify({ pid: process.pid });
		mock.timers.enable({ apis: ["Date"], now: Date.now() });
		try {
			for (const guardRaw of [liveRaw, ""]) {
				writeFileSync(guardPath, guardRaw);
				mock.timers.tick(24 * 60 * 60 * 1000);
				assert.deepStrictEqual(plugin.removeStaleLock(lockPath, deadRaw), {});
				assert.strictEqual(readFileSync(guardPath, "utf-8"), guardRaw);
				assert.strictEqual(readFileSync(lockPath, "utf-8"), deadRaw);
			}
		} finally {
			mock.timers.reset();
		}
	});

	test("a guard freed by a finishing recoverer is retaken and the stale lock recovered (fake clock)", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.5");
		const guardPath = `${lockPath}.recover`;
		const deadRaw = JSON.stringify({ pid: 2 ** 22 + 3 });
		writeFileSync(lockPath, deadRaw);
		writeFileSync(guardPath, JSON.stringify({ pid: 2 ** 22 + 5 }));
		mock.timers.enable({ apis: ["Date"], now: Date.now() });
		try {
			assert.deepStrictEqual(
				plugin.removeStaleLock(lockPath, deadRaw, {
					_beforeGuardRecheck: () => {
						mock.timers.tick(60_000);
						rmSync(guardPath, { force: true });
					},
				}),
				{},
			);
		} finally {
			mock.timers.reset();
		}
		assert.strictEqual(existsSync(lockPath), false);
		assert.strictEqual(existsSync(guardPath), false);
	});

	test("guard acquisition retries are bounded when the guard keeps being replaced", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.5");
		const guardPath = `${lockPath}.recover`;
		const deadRaw = JSON.stringify({ pid: 2 ** 22 + 3 });
		writeFileSync(lockPath, deadRaw);
		let n = 0;
		const guardRaw = () => JSON.stringify({ pid: 2 ** 22 + 5, n });
		writeFileSync(guardPath, guardRaw());
		let creates = 0;
		assert.deepStrictEqual(
			plugin.removeStaleLock(lockPath, deadRaw, {
				_beforeGuardCreate: () => {
					creates += 1;
				},
				_beforeGuardRecheck: () => {
					n += 1;
					writeFileSync(guardPath, guardRaw());
				},
			}),
			{},
		);
		assert.ok(creates >= 2 && creates <= 5, `attempts: ${creates}`);
		assert.strictEqual(readFileSync(lockPath, "utf-8"), deadRaw);
	});

	test("a live recoverer's guard freed during the liveness check is retaken and the stale lock recovered", () => {
		const lockPath = plugin.getVersionLockPath(tempDir, "8.4");
		const guardPath = `${lockPath}.recover`;
		const deadRaw = JSON.stringify({ pid: 2 ** 22 + 3 });
		writeFileSync(lockPath, deadRaw);
		writeFileSync(guardPath, JSON.stringify({ pid: process.pid }));
		assert.deepStrictEqual(
			plugin.removeStaleLock(lockPath, deadRaw, {
				_beforeGuardRecheck: () => rmSync(guardPath, { force: true }),
			}),
			{},
		);
		assert.strictEqual(existsSync(lockPath), false);
		assert.strictEqual(existsSync(guardPath), false);
	});

	for (const subcommand of ["delete", "purge"]) {
		test(`CLI: cluster ${subcommand} leaves a starting version untouched`, async () => {
			const version = "8.9.5";
			// A start paused before publishing its running record: it holds the
			// lock, and the install (here an interrupted-install backup) is on disk.
			const backup = join(tempDir, `.replaced-c8run-${version}-${2 ** 22 + 1}`);
			const data = join(backup, "camunda-data");
			mkdirSync(data, { recursive: true });
			writeFileSync(join(data, "marker"), "data");
			({ child } = await holdLockInChild(
				plugin.getVersionLockPath(tempDir, version),
			));
			const res = await c8WithEnv(
				{ C8RUN_CACHE_DIR: tempDir, C8CTL_CLUSTER_LOCK_WAIT_MS: "200" },
				"cluster",
				subcommand,
				version,
			);
			assert.notStrictEqual(res.status, 0, res.stdout);
			assert.match(res.stderr + res.stdout, /in use by another c8ctl process/);
			assert.strictEqual(readFileSync(join(data, "marker"), "utf-8"), "data");
			assert.strictEqual(existsSync(join(tempDir, `c8run-${version}`)), false);
		});
	}
});
