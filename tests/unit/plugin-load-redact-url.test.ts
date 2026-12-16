/**
 * `load plugin --from <url>` never prints the password from the source URL:
 * not in its progress line on stdout, and not in npm's error text.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

describe("load plugin --from redacts URL credentials", () => {
	let dataDir: string;
	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-redact-"));
	});
	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true });
	});

	test("the password appears on neither stdout nor stderr", () => {
		const secret = "s3cretPassw0rd";
		const result = spawnSync(
			"node",
			[
				"--experimental-strip-types",
				join(process.cwd(), "src/index.ts"),
				"load",
				"plugin",
				"--from",
				`https://user:${secret}@127.0.0.1:9/p.tgz`,
			],
			{
				encoding: "utf-8",
				stdio: "pipe",
				timeout: DEFAULT_CLI_TIMEOUT,
				env: {
					...process.env,
					C8CTL_DATA_DIR: dataDir,
					npm_config_fetch_retries: "0",
					npm_config_offline: "true",
				},
			},
		);
		assert.notStrictEqual(result.status, 0);
		assert.ok(!result.stdout.includes(secret), result.stdout);
		assert.ok(!result.stderr.includes(secret), result.stderr);
		assert.match(
			result.stdout,
			/Loading plugin from: https:\/\/\*\*\*@127\.0\.0\.1:9\/p\.tgz/,
		);
		assert.match(
			result.stderr,
			/Command failed: npm(?:\.cmd)? "?install"? "?https:\/\/\*\*\*@127\.0\.0\.1:9\/p\.tgz/,
		);
	});
});
