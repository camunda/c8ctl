/**
 * A macOS process inside a Seatbelt sandbox cannot exec setuid `/bin/ps`, so
 * it cannot read process start signatures (#1393). The identity checks stay
 * enforced there; `cluster start` instead records live PIDs with the
 * UNVERIFIED_SIGNATURE marker, which only such a host accepts on liveness.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { plugin } from "../utils/cluster-plugin.ts";

const pluginPath = fileURLToPath(
	new URL("../../default-plugins/cluster/c8ctl-plugin.js", import.meta.url),
);

function spawnError(code: string): NodeJS.ErrnoException {
	const error: NodeJS.ErrnoException = new Error(`spawnSync ps ${code}`);
	error.code = code;
	return error;
}

describe("platformSupportsProcessSignature", () => {
	test("is platform-only: a failed ps probe never disables identity checks", () => {
		for (const p of ["linux", "win32", "darwin", "freebsd", "openbsd"]) {
			assert.strictEqual(
				plugin.platformSupportsProcessSignature({ platform: p }),
				true,
				p,
			);
		}
		assert.strictEqual(
			plugin.platformSupportsProcessSignature({ platform: "aix" }),
			false,
		);
	});
});

describe("processSignatureQueryUnavailable", () => {
	test("linux, win32 and others never probe ps", () => {
		const probe = () => assert.fail("ps must not be probed");
		for (const p of ["linux", "win32", "aix"]) {
			assert.strictEqual(
				plugin.processSignatureQueryUnavailable({ platform: p, probe }),
				false,
				p,
			);
		}
	});

	test("darwin and BSD follow the ps probe", () => {
		for (const p of ["darwin", "freebsd", "openbsd"]) {
			for (const usable of [true, false]) {
				assert.strictEqual(
					plugin.processSignatureQueryUnavailable({
						platform: p,
						probe: () => usable,
					}),
					!usable,
					`${p} with ps usable=${usable}`,
				);
			}
		}
	});
});

describe("psSpawnFailed", () => {
	test("a program that could not start makes ps unavailable", () => {
		for (const code of ["EPERM", "EACCES", "ENOENT"]) {
			assert.strictEqual(plugin.psSpawnFailed(spawnError(code)), true, code);
		}
	});

	test("a run that started (even slow or failing) keeps ps available", () => {
		assert.strictEqual(plugin.psSpawnFailed(undefined), false);
		assert.strictEqual(plugin.psSpawnFailed(spawnError("ETIMEDOUT")), false);
	});
});

describe("UNVERIFIED_SIGNATURE records", () => {
	test("a revoked marker keeps its boot ID: never accepted, stale after a reboot", () => {
		const marker = plugin.unverifiedSignature({
			bootTime: "1700000000.123456",
		});
		const revoked = plugin.revokedUnverifiedSignature(marker);
		assert.strictEqual(
			revoked,
			`${plugin.UNVERIFIED_SIGNATURE}:revoked:boot=1700000000.123456`,
		);
		assert.ok(plugin.isUnverifiedSignature(revoked));
		assert.ok(plugin.isRevokedUnverifiedSignature(revoked));
		assert.ok(plugin.isRevokedUnverifiedSignature(plugin.UNVERIFIED_SIGNATURE));
		assert.ok(!plugin.isRevokedUnverifiedSignature(marker));
		assert.strictEqual(
			plugin.unverifiedSignatureAccepted(revoked, {
				bootTime: "1700000000.123456",
			}),
			false,
		);
		assert.strictEqual(
			plugin.unverifiedSignatureFromOtherBoot(revoked, {
				bootTime: "1800000000.000001",
			}),
			true,
		);
		assert.strictEqual(
			plugin.unverifiedSignatureFromOtherBoot(revoked, {
				bootTime: "1700000000.123456",
			}),
			false,
		);
		assert.strictEqual(
			plugin.revokedUnverifiedSignature(plugin.UNVERIFIED_SIGNATURE),
			plugin.UNVERIFIED_SIGNATURE,
		);
	});

	test("are never trusted on a host that can query signatures", {
		skip: plugin.processSignatureQueryUnavailable() && "host cannot run ps",
	}, () => {
		assert.strictEqual(
			plugin.recordedPidIsLive(process.pid, plugin.unverifiedSignature()),
			false,
		);
	});

	test("are only accepted within the exact boot that recorded them", () => {
		const bootTime = "1700000000.123456";
		const marker = plugin.unverifiedSignature({ bootTime });
		assert.ok(plugin.isUnverifiedSignature(marker));
		assert.ok(plugin.isUnverifiedSignature(plugin.UNVERIFIED_SIGNATURE));
		const unavailable = plugin.processSignatureQueryUnavailable();
		assert.strictEqual(
			plugin.unverifiedSignatureAccepted(marker, { bootTime }),
			unavailable,
		);
		// Any other boot, even one second or one microsecond apart, is rejected.
		for (const other of ["1700000001.123456", "1700000000.123457"]) {
			assert.strictEqual(
				plugin.unverifiedSignatureAccepted(marker, { bootTime: other }),
				false,
				other,
			);
			assert.strictEqual(
				plugin.unverifiedSignatureFromOtherBoot(marker, { bootTime: other }),
				true,
				other,
			);
		}
		// An unreadable boot ID fails closed, and is not proof of another boot.
		assert.strictEqual(
			plugin.unverifiedSignatureAccepted(marker, { bootTime: null }),
			false,
		);
		assert.strictEqual(
			plugin.unverifiedSignatureFromOtherBoot(marker, { bootTime: null }),
			false,
		);
		assert.strictEqual(
			plugin.unverifiedSignatureAccepted(plugin.UNVERIFIED_SIGNATURE, {
				bootTime,
			}),
			false,
		);
		assert.strictEqual(
			plugin.unverifiedSignatureAccepted(`${marker}x`, { bootTime }),
			false,
		);
		// Legacy wall-clock markers (integer seconds) are never accepted.
		assert.strictEqual(
			plugin.unverifiedSignatureAccepted(
				`${plugin.UNVERIFIED_SIGNATURE}:boot=1700000000`,
				{ bootTime },
			),
			false,
		);
	});

	test("without a readable boot ID the bare, never-accepted marker is recorded", () => {
		assert.strictEqual(
			plugin.unverifiedSignature({ bootTime: null }),
			plugin.UNVERIFIED_SIGNATURE,
		);
	});
});

describe("currentBootTime", () => {
	test("reads the exact kernel boot timestamp on macOS/BSD", () => {
		const read = () =>
			"{ sec = 1700000000, usec = 42 } Tue Nov 14 22:13:20 2023\n";
		assert.strictEqual(
			plugin.currentBootTime({ platform: "darwin", read }),
			"1700000000.42",
		);
		assert.strictEqual(
			plugin.currentBootTime({ platform: "freebsd", read }),
			"1700000000.42",
		);
	});

	test("is null when unreadable or not needed", () => {
		assert.strictEqual(
			plugin.currentBootTime({ platform: "darwin", read: () => null }),
			null,
		);
		assert.strictEqual(
			plugin.currentBootTime({ platform: "darwin", read: () => "garbage" }),
			null,
		);
		assert.strictEqual(
			plugin.currentBootTime({
				platform: "linux",
				read: () => "{ sec = 1, usec = 2 }",
			}),
			null,
		);
	});
});

describe("inside a macOS Seatbelt sandbox", () => {
	const canSandbox =
		platform() === "darwin" && existsSync("/usr/bin/sandbox-exec");

	test("ps cannot run; marked records are live, legacy unsigned ones are not", {
		skip: !canSandbox && "needs macOS sandbox-exec",
	}, () => {
		const script = `const p = await import(${JSON.stringify(pluginPath)}); console.log(JSON.stringify([p.processSignatureQueryUnavailable(), p.processStartSignature(process.pid), p.recordedPidIsLive(process.pid, p.unverifiedSignature()), p.recordedPidIsLive(process.pid, undefined), p.recordedPidIsLive(process.pid, "signed-elsewhere"), p.recordedPidIsLive(process.pid, p.UNVERIFIED_SIGNATURE), p.recordedPidIsLive(process.pid, p.unverifiedSignature({ bootTime: "1.0" }))]));`;
		const nodeArgs = [process.execPath, "--input-type=module", "-e", script];
		// Seatbelt cannot nest: when this test already runs sandboxed (ps is
		// unusable here), run the child directly — it inherits the sandbox.
		// Decide by the absolute system binary the child will run, not the
		// caller's PATH (which may lack ps on an unsandboxed runner).
		// Classify like the production probe: only a failure to START ps means
		// we are already sandboxed; a timeout or non-zero run does not.
		const systemPsRuns = !plugin.psSpawnFailed(
			spawnSync("/bin/ps", ["-o", "pid=", "-p", String(process.pid)], {
				stdio: "ignore",
				timeout: 3000,
			}).error,
		);
		const [command, ...args] = !systemPsRuns
			? nodeArgs
			: [
					"/usr/bin/sandbox-exec",
					"-p",
					"(version 1)(allow default)",
					...nodeArgs,
				];
		const result = spawnSync(command, args, {
			encoding: "utf-8",
			timeout: 20_000,
			// System-only PATH so the child resolves macOS's setuid /bin/ps,
			// not a wrapper earlier on the caller's PATH.
			env: { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
		});
		assert.strictEqual(result.status, 0, result.stderr);
		const lastLine = result.stdout.trim().split("\n").pop() ?? "";
		assert.deepStrictEqual(JSON.parse(lastLine), [
			true,
			null,
			true,
			false,
			false,
			false,
			false,
		]);
	});
});
