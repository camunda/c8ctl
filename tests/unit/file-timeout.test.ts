/**
 * The per-file test timeout preload (#1426): a file that does not finish in
 * time is stopped and reported by name; the setting is validated.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import {
	DEFAULT_FILE_TIMEOUT_MS,
	fileTimeoutMs,
} from "../utils/file-timeout.ts";

const PRELOAD = resolve(import.meta.dirname, "..", "utils", "file-timeout.ts");

describe("per-file test timeout", () => {
	test("C8CTL_TEST_FILE_TIMEOUT_MS is parsed and validated", () => {
		assert.strictEqual(fileTimeoutMs(undefined), DEFAULT_FILE_TIMEOUT_MS);
		assert.strictEqual(fileTimeoutMs(""), DEFAULT_FILE_TIMEOUT_MS);
		assert.strictEqual(fileTimeoutMs("0"), 0);
		assert.strictEqual(fileTimeoutMs("1500"), 1500);
		assert.throws(() => fileTimeoutMs("1.5"), /whole number/);
		assert.throws(() => fileTimeoutMs("-1"), /whole number/);
		assert.throws(() => fileTimeoutMs("soon"), /whole number/);
	});

	test("a file that runs past the timeout fails with its name", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-file-timeout-"));
		try {
			const file = join(dir, "stuck.test.mjs");
			writeFileSync(
				file,
				'import { test } from "node:test";\n' +
					'test("first", () => {});\n' +
					"await new Promise((r) => setTimeout(r, 30_000));\n",
			);
			// A nested `node --test` must not think it is a test subprocess.
			const { NODE_TEST_CONTEXT: _, ...env } = process.env;
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--import", PRELOAD, "--test", file],
				{
					cwd: dir,
					encoding: "utf8",
					env: { ...env, C8CTL_TEST_FILE_TIMEOUT_MS: "500" },
					timeout: 25_000,
				},
			);
			assert.strictEqual(result.status, 1, result.stdout + result.stderr);
			assert.match(
				result.stdout + result.stderr,
				/Test file \S*stuck\.test\.mjs did not finish within 0\.5 s/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
