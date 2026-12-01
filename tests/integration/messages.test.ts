/**
 * Integration tests for message correlation.
 * NOTE: These tests require a running Camunda 8 instance at http://localhost:8080
 *
 * All setup and assertions drive the CLI via the subprocess helper.
 */

import assert from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseJson } from "../utils/cli.ts";
import { isRecord } from "../utils/guards.ts";
import { makeTestEnv } from "../utils/mocks.ts";
import { pollUntil } from "../utils/polling.ts";
import { asyncSpawn } from "../utils/spawn.ts";

// Safety net for runner load, not a correctness signal: the message
// subscription opens asynchronously after the instance is created.
const POLL_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 1000;

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const CLI = join(PROJECT_ROOT, "src", "index.ts");
const FIXTURE = "tests/fixtures/simple-message-correlation.bpmn";

function cli(dataDir: string, ...args: string[]) {
	return asyncSpawn("node", ["--experimental-strip-types", CLI, ...args], {
		cwd: PROJECT_ROOT,
		env: makeTestEnv({ C8CTL_DATA_DIR: dataDir }),
	});
}

/** Extract the `key` from the JSON success line the CLI writes to stderr. */
function successKey(stderr: string): string {
	for (const line of stderr.trim().split("\n").reverse()) {
		try {
			const parsed: unknown = JSON.parse(line);
			if (isRecord(parsed) && parsed.key !== undefined) {
				return String(parsed.key);
			}
		} catch {
			// not a JSON line
		}
	}
	throw new Error(`no success key in stderr:\n${stderr}`);
}

describe("Message correlation Integration Tests (requires Camunda 8 at localhost:8080)", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = mkdtempSync(join(tmpdir(), "c8ctl-messages-test-"));
		await cli(testDir, "output", "json");
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true, force: true });
		}
	});

	test("correlate message returns the waiting process instance", async () => {
		const deployResult = await cli(testDir, "deploy", FIXTURE);
		assert.strictEqual(
			deployResult.status,
			0,
			`deploy failed: ${deployResult.stderr}`,
		);

		const orderId = `order-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		const createResult = await cli(
			testDir,
			"create",
			"pi",
			"--id",
			"simple-message-correlation",
			"--variables",
			JSON.stringify({ orderId }),
		);
		assert.strictEqual(
			createResult.status,
			0,
			`create failed: ${createResult.stderr}`,
		);
		const instanceKey = successKey(createResult.stderr);

		let correlated: Record<string, unknown> | undefined;
		const ok = await pollUntil(
			async () => {
				const result = await cli(
					testDir,
					"correlate",
					"msg",
					"msg_1",
					"--correlationKey",
					orderId,
				);
				if (result.status !== 0) return false;
				correlated = parseJson(result);
				return true;
			},
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(ok, "correlate should succeed once the subscription is open");
		assert.strictEqual(String(correlated?.processInstanceKey), instanceKey);
		assert.ok(correlated?.messageKey, "messageKey should be returned");
	});

	test("correlate message fails when no subscription matches", async () => {
		const result = await cli(
			testDir,
			"correlate",
			"msg",
			`no-such-message-${Date.now()}`,
			"--correlationKey",
			"nobody-waits",
		);
		assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
		assert.ok(
			result.stderr.includes("No process instance is waiting for message"),
			`stderr: ${result.stderr}`,
		);
	});
});
