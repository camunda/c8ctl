/**
 * `platformSupportsProcessSignature()` must report false where the host cannot
 * read process start signatures, so callers take the liveness-only path at
 * once instead of treating every live PID as unknown (#1393). On macOS that is
 * any process inside a Seatbelt sandbox: `/bin/ps` is setuid root, and a
 * sandboxed process cannot exec a setuid binary.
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
	test("linux and win32 always fingerprint, without probing ps", () => {
		const probe = () => assert.fail("ps must not be probed");
		for (const p of ["linux", "win32"]) {
			assert.strictEqual(
				plugin.platformSupportsProcessSignature({ platform: p, probe }),
				true,
				p,
			);
		}
	});

	test("darwin and BSD follow the ps probe", () => {
		for (const p of ["darwin", "freebsd", "openbsd"]) {
			for (const usable of [true, false]) {
				assert.strictEqual(
					plugin.platformSupportsProcessSignature({
						platform: p,
						probe: () => usable,
					}),
					usable,
					`${p} with ps usable=${usable}`,
				);
			}
		}
	});

	test("other platforms never fingerprint", () => {
		assert.strictEqual(
			plugin.platformSupportsProcessSignature({
				platform: "aix",
				probe: () => true,
			}),
			false,
		);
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

describe("inside a macOS Seatbelt sandbox", () => {
	const canSandbox =
		platform() === "darwin" && existsSync("/usr/bin/sandbox-exec");

	test("ps cannot run, so signatures are reported unsupported", {
		skip: !canSandbox && "needs macOS sandbox-exec",
	}, () => {
		const script = `const p = await import(${JSON.stringify(pluginPath)}); console.log(JSON.stringify([p.platformSupportsProcessSignature(), p.processStartSignature(process.pid)]));`;
		const result = spawnSync(
			"/usr/bin/sandbox-exec",
			[
				"-p",
				"(version 1)(allow default)",
				process.execPath,
				"--input-type=module",
				"-e",
				script,
			],
			{ encoding: "utf-8", timeout: 20_000 },
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const lastLine = result.stdout.trim().split("\n").pop() ?? "";
		assert.deepStrictEqual(JSON.parse(lastLine), [false, null]);
	});
});
