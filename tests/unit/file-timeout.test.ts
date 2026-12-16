/**
 * The per-file test timeout preload: a file that does not finish in
 * time is stopped and reported by name; the setting is validated.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	DEFAULT_FILE_TIMEOUT_MS,
	fileTimeoutMs,
} from "../utils/file-timeout.ts";

// `--import` takes a URL; a bare Windows drive-letter path is rejected.
const PRELOAD = pathToFileURL(
	resolve(import.meta.dirname, "..", "utils", "file-timeout.ts"),
).href;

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

	function runStuck(name: string, body: string) {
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
					env: { ...env, C8CTL_TEST_FILE_TIMEOUT_MS: "500" },
					timeout: 25_000,
				},
			);
			assert.strictEqual(result.status, 1, result.stdout + result.stderr);
			const escaped = name.replace(/\./g, "\\.");
			assert.match(
				result.stdout + result.stderr,
				new RegExp(`Test file \\S*${escaped} did not finish within 0\\.5 s`),
			);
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
});
