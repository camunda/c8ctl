/**
 * The per-file test timeout preload: a file that does not finish in
 * time is stopped and reported by name; the setting is validated.
 */

import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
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
 * The watchdog finds a file's descendants with `ps`, or with `pgrep -P` when
 * `ps` cannot run (on macOS `ps` is setuid root, and a sandbox profile such as
 * `sandbox-exec` refuses to run setuid programs). Skip only when neither
 * tool can list processes here.
 */
function canRun(command: string, args: string[]): boolean {
	try {
		execFileSync(command, args, { stdio: "ignore" });
		return true;
	} catch (error) {
		// pgrep exits 1 when nothing matches: it still ran.
		return (
			command === "pgrep" &&
			typeof error === "object" &&
			error !== null &&
			"status" in error &&
			error.status === 1
		);
	}
}

function treeSkip(): string | false {
	if (process.platform === "win32") return false;
	if (canRun("ps", ["-A", "-o", "pid=,ppid="])) return false;
	if (canRun("pgrep", ["-P", String(process.pid)])) return false;
	return "neither `ps` nor `pgrep` can run here";
}

function pgrepSkip(): string | false {
	if (process.platform === "win32")
		return "the watchdog uses taskkill on Windows";
	if (canRun("pgrep", ["-P", String(process.pid)])) return false;
	return "`pgrep` cannot run here";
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
		extraEnv: Record<string, string> = {},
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
					env: {
						...env,
						C8CTL_TEST_FILE_TIMEOUT_MS: String(timeoutMs),
						...extraEnv,
					},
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

	function assertChildStopped(dir: string): void {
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
	}

	const CHILD_FIXTURE =
		'import { spawn } from "node:child_process";\n' +
		'import { writeFileSync } from "node:fs";\n' +
		'const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\n' +
		'writeFileSync("child.pid", String(c.pid));\n' +
		"const end = Date.now() + 30_000;\nwhile (Date.now() < end) {}\n";

	// The watchdog is armed before the fixture runs: leave room for startup
	// so the child exists before the file is stopped.
	const CHILD_TIMEOUT_MS = 5_000;

	test("a timed-out file's subprocesses are stopped too", {
		skip: treeSkip(),
	}, () => {
		runStuck(
			"child.test.mjs",
			CHILD_FIXTURE,
			assertChildStopped,
			CHILD_TIMEOUT_MS,
		);
	});

	test("subprocesses are stopped with pgrep when ps cannot run", {
		skip: pgrepSkip(),
	}, () => {
		// A `ps` that always fails stands in for a sandbox that denies it.
		const shim = mkdtempSync(join(tmpdir(), "c8ctl-ps-shim-"));
		try {
			writeFileSync(join(shim, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			runStuck(
				"child.test.mjs",
				CHILD_FIXTURE,
				assertChildStopped,
				CHILD_TIMEOUT_MS,
				{ PATH: [shim, process.env.PATH ?? ""].join(delimiter) },
			);
		} finally {
			rmSync(shim, { recursive: true, force: true });
		}
	});
});
