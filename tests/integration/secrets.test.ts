/**
 * Integration tests for secrets
 * NOTE: These tests require a running Camunda 8 instance at http://localhost:8080
 */

import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { makeTestEnv } from "../utils/mocks.ts";
import { asyncSpawn } from "../utils/spawn.ts";

const camundaVersion = process.env.CAMUNDA_VERSION;
// The gateway has no /v2/secrets endpoints before 8.10.
const secretsSkip =
	camundaVersion?.startsWith("8.8") === true ||
	camundaVersion?.startsWith("8.9") === true
		? `Secrets require Camunda 8.10+ (CAMUNDA_VERSION=${camundaVersion})`
		: false;

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const CLI = join(PROJECT_ROOT, "src", "index.ts");

describe("Secrets Integration Tests (requires Camunda 8 at localhost:8080)", {
	skip: secretsSkip,
}, () => {
	let dataDir: string;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-secrets-int-"));
	});

	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true });
	});

	test("list secrets lists secret references", async () => {
		const result = await asyncSpawn(
			"node",
			["--experimental-strip-types", CLI, "--json", "list", "secrets"],
			{ cwd: PROJECT_ROOT, env: makeTestEnv({ C8CTL_DATA_DIR: dataDir }) },
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		// An empty list prints only an info message to stderr.
		const output: unknown = result.stdout.trim()
			? JSON.parse(result.stdout)
			: [];
		assert.ok(Array.isArray(output), `stdout: ${result.stdout}`);
		for (const { Reference } of output) {
			assert.match(Reference, /^camunda\.secrets\./);
		}
	});
});
