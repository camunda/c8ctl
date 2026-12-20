/**
 * The per-file test timeout preload: a file that does not finish in
 * time is stopped and reported by name; the setting is validated.
 */

import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	DEFAULT_FILE_TIMEOUT_MS,
	fileTimeoutMs,
	MAX_FILE_TIMEOUT_MS,
} from "../utils/file-timeout.ts";

// `--import` takes a URL; a bare Windows drive-letter path is rejected.
const PRELOAD = pathToFileURL(
	resolve(import.meta.dirname, "..", "utils", "file-timeout.ts"),
).href;

/**
 * The watchdog finds a file's descendants with `ps`. On macOS `ps` is
 * setuid root, and a sandbox profile (`sandbox-exec`, as agent sandboxes
 * use) refuses to run setuid programs, so the tree cannot be listed or
 * stopped there (#1610).
 */
function psSkip(): string | false {
	if (process.platform === "win32") return false;
	try {
		execFileSync("ps", ["-A", "-o", "pid=,ppid="], { stdio: "ignore" });
		return false;
	} catch {
		return "`ps` cannot run here (a sandbox denies setuid programs)";
	}
}

describe("per-file test timeout", () => {
	test("C8CTL_TEST_FILE_TIMEOUT_MS is parsed and validated", () => {
		assert.strictEqual(fileTimeoutMs(undefined), DEFAULT_FILE_TIMEOUT_MS);
		assert.strictEqual(fileTimeoutMs(""), DEFAULT_FILE_TIMEOUT_MS);
		assert.strictEqual(fileTimeoutMs("0"), 0);
		assert.strictEqual(fileTimeoutMs("1500"), 1500);
		assert.throws(() => fileTimeoutMs("1.5"), /whole number/);
		assert.throws(() => fileTimeoutMs("-1"), /whole number/);
		assert.throws(() => fileTimeoutMs("soon"), /whole number/);
		assert.strictEqual(
			fileTimeoutMs(String(MAX_FILE_TIMEOUT_MS)),
			MAX_FILE_TIMEOUT_MS,
		);
		assert.throws(
			() => fileTimeoutMs(String(MAX_FILE_TIMEOUT_MS + 1)),
			/at most 2147483647 ms/,
		);
		assert.throws(() => fileTimeoutMs("Infinity"), /whole number/);
		assert.throws(() => fileTimeoutMs("1e400"), /whole number/);
	});

	function runStuck(
		name: string,
		body: string,
		after?: (dir: string) => void,
		timeoutMs = 500,
	) {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-file-timeout-"));
		try {
			const file = join(dir, name);
			writeFileSync(
				file,
				'import { test } from "node:test";\n' +
					'test("first", () => {});\n' +
					body,
			);
			// A nested `node --test` must not think it is a test subprocess.
			const { NODE_TEST_CONTEXT: _, ...env } = process.env;
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--import", PRELOAD, "--test", file],
				{
					cwd: dir,
					encoding: "utf8",
					env: { ...env, C8CTL_TEST_FILE_TIMEOUT_MS: String(timeoutMs) },
					timeout: 25_000,
				},
			);
			assert.strictEqual(result.status, 1, result.stdout + result.stderr);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes(
					`${name} did not finish within ${timeoutMs / 1000} s`,
				) && output.includes("Test file "),
				output,
			);
			after?.(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("a file that waits past the timeout fails with its name", () => {
		runStuck(
			"stuck.test.mjs",
			"await new Promise((r) => setTimeout(r, 30_000));\n",
		);
	});

	test("a file blocked synchronously past the timeout fails with its name", () => {
		runStuck(
			"blocked.test.mjs",
			"const end = Date.now() + 30_000;\nwhile (Date.now() < end) {}\n",
		);
	});

	test("a timed-out file's subprocesses are stopped too", {
		skip: psSkip(),
	}, () => {
		runStuck(
			"child.test.mjs",
			'import { spawn } from "node:child_process";\n' +
				'import { writeFileSync } from "node:fs";\n' +
				'const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\n' +
				'writeFileSync("child.pid", String(c.pid));\n' +
				"const end = Date.now() + 30_000;\nwhile (Date.now() < end) {}\n",
			(dir) => {
				const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
				assert.ok(pid > 0);
				// A killed child whose parent died may linger as a zombie when
				// no init reaps it (Linux containers): that counts as stopped.
				const running = (): boolean => {
					try {
						process.kill(pid, 0);
					} catch {
						return false;
					}
					try {
						const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
						return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
					} catch {
						return true;
					}
				};
				let alive = true;
				const deadline = Date.now() + 5_000;
				while (alive && Date.now() < deadline) alive = running();
				if (alive) process.kill(pid, "SIGKILL");
				assert.strictEqual(alive, false, "child process outlived the file");
			},
			// The watchdog is armed before this fixture runs: leave room for
			// startup so the child exists before the file is stopped.
			5_000,
		);
	});
});
