/**
 * Integration tests for process instances
 * NOTE: These tests require a running Camunda 8 instance at http://localhost:8080
 *
 * All assertions and setup drive the CLI via the subprocess helper — no
 * direct imports from `src/commands/**`.
 */

import assert from "node:assert";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	ProcessDefinitionId,
	ProcessDefinitionKey,
} from "@camunda8/orchestration-cluster-api";
import { createClient } from "../../src/core/client.ts";
import { parseJson } from "../utils/cli.ts";
import { todayRange } from "../utils/date-helpers.ts";
import { makeTestEnv } from "../utils/mocks.ts";
import { pollUntil, pollUntilValue } from "../utils/polling.ts";
import { asyncSpawn } from "../utils/spawn.ts";

// Polling configuration for Elasticsearch consistency
const POLL_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 1000;
const camundaVersion = process.env.CAMUNDA_VERSION;
const businessIdSkip =
	camundaVersion?.startsWith("8.8") === true
		? `Business ID requires Camunda 8.9+ (CAMUNDA_VERSION=${camundaVersion})`
		: false;
const suspendResumeSkip =
	camundaVersion?.startsWith("8.8") === true ||
	camundaVersion?.startsWith("8.9") === true
		? `Process instance suspend/resume requires Camunda 8.10+ (CAMUNDA_VERSION=${camundaVersion})`
		: false;

const singleModifyMoveSkip =
	camundaVersion?.startsWith("8.8") === true
		? `Move instructions on a single process instance require Camunda 8.9+ (CAMUNDA_VERSION=${camundaVersion})`
		: false;

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const CLI = join(PROJECT_ROOT, "src", "index.ts");

type ProcessInstanceRow = {
	Key: string | number;
	"Business ID"?: string;
	"Process ID": string;
	State: string;
	Version: number;
	"Start Date": string;
	"Tenant ID": string;
};

function cli(dataDir: string, ...args: string[]) {
	return asyncSpawn("node", ["--experimental-strip-types", CLI, ...args], {
		cwd: PROJECT_ROOT,
		env: makeTestEnv({ C8CTL_DATA_DIR: dataDir }),
	});
}

/** Deploy a fixture and assert the command succeeded. */
async function deploy(dataDir: string, ...paths: string[]) {
	const result = await cli(dataDir, "deploy", ...paths);
	assert.strictEqual(
		result.status,
		0,
		`deploy setup failed (status ${result.status}). stderr: ${result.stderr}`,
	);
	return result;
}

function parseItems<T>(stdout: string): T[] {
	if (!stdout.trim()) return [];
	// biome-ignore lint/plugin: generic JSON parse helper; T supplied by caller
	return JSON.parse(stdout) as T[];
}

/** Read a process instance's `state` via `get pi <key>` (JSON output mode). */
async function getProcessInstanceStateViaCli(
	testDir: string,
	key: string,
): Promise<string | undefined> {
	const result = await cli(testDir, "get", "pi", key, "--fields", "state");
	if (result.status !== 0) return undefined;
	const data = parseJson(result);
	return typeof data.state === "string" ? data.state : undefined;
}

/**
 * Deploy a single-process BPMN fixture (JSON output mode) and return the
 * process definition key the deployment produced.
 */
async function deployAndGetDefinitionKey(
	dataDir: string,
	path: string,
): Promise<string> {
	const result = await deploy(dataDir, path);
	const rows = parseItems<{ Key: string | number }>(result.stdout);
	assert.strictEqual(rows.length, 1, `expected one deployed process: ${path}`);
	return String(rows[0].Key);
}

/** Read a process instance's `processDefinitionKey` via `get pi <key>`. */
async function getProcessDefinitionKeyViaCli(
	testDir: string,
	key: string,
): Promise<string | undefined> {
	const result = await cli(
		testDir,
		"get",
		"pi",
		key,
		"--fields",
		"processDefinitionKey",
	);
	if (result.status !== 0) return undefined;
	const value = parseJson(result).processDefinitionKey;
	return value === undefined || value === null ? undefined : String(value);
}

describe("Process Instance Integration Tests (requires Camunda 8 at localhost:8080)", () => {
	let testDir: string;
	let originalEnv: NodeJS.ProcessEnv;
	const client = createClient();

	beforeEach(async () => {
		testDir = mkdtempSync(join(tmpdir(), "c8ctl-process-instances-test-"));
		originalEnv = { ...process.env };
		process.env.C8CTL_DATA_DIR = testDir;
		// Set JSON output mode for CLI-based tests that parse stdout
		await cli(testDir, "output", "json");
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true, force: true });
		}
		process.env = originalEnv;
	});

	test("create process instance returns key", async () => {
		// First deploy a process to ensure it exists
		await deploy(testDir, "tests/fixtures/simple.bpmn");

		// Create process instance using the SDK client directly
		const result = await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});

		// Verify instance key is returned
		assert.ok(result, "Result should be returned");
		assert.ok(
			result.processInstanceKey,
			"Process instance key should be returned",
		);
		assert.ok(
			typeof result.processInstanceKey === "number" ||
				typeof result.processInstanceKey === "string",
			"Process instance key should be a number or string",
		);
	});

	test("list process instances filters by process definition via CLI", async () => {
		await deploy(testDir, "tests/fixtures/simple.bpmn");
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});

		// Use CLI to list and verify it runs without error
		const result = await cli(
			testDir,
			"list",
			"pi",
			"--id",
			"simple-process",
			"--state=any",
		);
		assert.strictEqual(
			result.status,
			0,
			`CLI should succeed. stderr: ${result.stderr}`,
		);
	});

	test("Business ID is searchable and visible across process instance reads", {
		skip: businessIdSkip,
	}, async () => {
		const businessId = `order-${Date.now()}`;
		await deploy(testDir, "tests/fixtures/simple.bpmn");

		const createResult = await cli(
			testDir,
			"create",
			"pi",
			"--id",
			"simple-process",
			"--businessId",
			businessId,
		);
		assert.strictEqual(
			createResult.status,
			0,
			`create should succeed. stderr: ${createResult.stderr}`,
		);

		let searchItems: ProcessInstanceRow[] = [];
		const indexed = await pollUntil(
			async () => {
				const result = await cli(
					testDir,
					"search",
					"pi",
					"--businessId",
					businessId,
					"--fields",
					"Key,businessId",
				);
				if (result.status !== 0) return false;
				searchItems = parseItems<ProcessInstanceRow>(result.stdout);
				return searchItems.length === 1;
			},
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(indexed, "created instance should be searchable by Business ID");
		assert.strictEqual(searchItems[0]?.["Business ID"], businessId);

		const key = String(searchItems[0]?.Key);
		const getResult = await cli(
			testDir,
			"get",
			"pi",
			key,
			"--fields",
			"businessId",
		);
		assert.strictEqual(getResult.status, 0, `get failed: ${getResult.stderr}`);
		assert.deepStrictEqual(JSON.parse(getResult.stdout), { businessId });

		const listResult = await cli(
			testDir,
			"list",
			"pi",
			"--state=any",
			"--businessId",
			businessId,
			"--fields",
			"businessId",
		);
		assert.strictEqual(
			listResult.status,
			0,
			`list failed: ${listResult.stderr}`,
		);
		assert.deepStrictEqual(parseItems<ProcessInstanceRow>(listResult.stdout), [
			{ "Business ID": businessId },
		]);
	});

	test("list process instances respects --limit via CLI", async () => {
		await deploy(testDir, "tests/fixtures/simple.bpmn");
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});

		const result = await cli(
			testDir,
			"list",
			"pi",
			"--state=any",
			"--limit",
			"2",
		);
		assert.strictEqual(
			result.status,
			0,
			`CLI should succeed. stderr: ${result.stderr}`,
		);
		const items = parseItems<ProcessInstanceRow>(result.stdout);
		assert.ok(
			items.length <= 2,
			`--limit 2 should return at most 2 items, got ${items.length}`,
		);
	});

	test("list process instances filters by version via CLI", async () => {
		const uniqueId = `version-test-${Date.now()}`;
		const baseBpmn = readFileSync("tests/fixtures/simple.bpmn", "utf8").replace(
			'id="simple-process"',
			`id="${uniqueId}"`,
		);

		// Deploy v1
		const v1Path = join(testDir, "v1.bpmn");
		writeFileSync(v1Path, baseBpmn);
		await deploy(testDir, v1Path);
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists(uniqueId),
		});

		// Deploy v2 with a minimal change (different task name)
		const v2Bpmn = baseBpmn.replace(
			'name="Do Something"',
			'name="Do Something v2"',
		);
		const v2Path = join(testDir, "v2.bpmn");
		writeFileSync(v2Path, v2Bpmn);
		await deploy(testDir, v2Path);
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists(uniqueId),
		});

		// Wait for both versions to be indexed via CLI
		const v1Indexed = await pollUntil(
			async () => {
				const result = await cli(
					testDir,
					"search",
					"pi",
					"--id",
					uniqueId,
					"--version",
					"1",
				);
				return (
					result.status === 0 &&
					parseItems<ProcessInstanceRow>(result.stdout).length > 0
				);
			},
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(v1Indexed, "Version 1 instances should be indexed");

		const v2Indexed = await pollUntil(
			async () => {
				const result = await cli(
					testDir,
					"search",
					"pi",
					"--id",
					uniqueId,
					"--version",
					"2",
				);
				return (
					result.status === 0 &&
					parseItems<ProcessInstanceRow>(result.stdout).length > 0
				);
			},
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(v2Indexed, "Version 2 instances should be indexed");

		// Verify version filtering is exclusive
		const v1Result = await cli(
			testDir,
			"search",
			"pi",
			"--id",
			uniqueId,
			"--version",
			"1",
		);
		const v1Items = parseItems<ProcessInstanceRow>(v1Result.stdout);
		assert.ok(v1Items.length > 0, "Should find v1 instances");
		assert.ok(
			v1Items.every((pi) => Number(pi.Version) === 1),
			"All version 1 results should be version 1",
		);

		const v2Result = await cli(
			testDir,
			"search",
			"pi",
			"--id",
			uniqueId,
			"--version",
			"2",
		);
		const v2Items = parseItems<ProcessInstanceRow>(v2Result.stdout);
		assert.ok(v2Items.length > 0, "Should find v2 instances");
		assert.ok(
			v2Items.every((pi) => Number(pi.Version) === 2),
			"All version 2 results should be version 2",
		);
	});

	test("list process instances --limit via CLI produces correct output", async () => {
		await deploy(testDir, "tests/fixtures/simple.bpmn");
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});

		const result = await cli(
			testDir,
			"list",
			"pi",
			"--state=any",
			"--limit",
			"1",
		);
		assert.strictEqual(
			result.status,
			0,
			`CLI should succeed. stderr: ${result.stderr}`,
		);

		// JSON mode: output should be parseable array with at most 1 item
		const items = parseItems<ProcessInstanceRow>(result.stdout);
		assert.ok(
			items.length <= 1,
			`--limit 1 should produce at most 1 item, got ${items.length}`,
		);
	});

	test("cancel process instance CLI handles errors gracefully", async () => {
		// Deploy and create an instance
		await deploy(testDir, "tests/fixtures/simple.bpmn");
		const result = await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});

		assert.ok(result, "Create result should exist");
		const instanceKey = result.processInstanceKey.toString();

		// Reset to text mode for this test (cancel output is not JSON)
		await cli(testDir, "output", "text");

		// Run CLI command - simple-process completes instantly, so cancel will fail
		// We test that the CLI handles this gracefully (exits with error, not crash)
		const cancelResult = await cli(testDir, "cancel", "pi", instanceKey);

		if (cancelResult.status === 0) {
			// If it succeeded, the process was still running (unlikely for simple-process)
			assert.ok(true, "Process instance cancellation succeeded");
		} else {
			// CLI should exit with non-zero code when process already completed
			const combinedOutput = `${cancelResult.stdout}\n${cancelResult.stderr}`;
			const hasErrorMessage =
				combinedOutput.includes("Failed") ||
				combinedOutput.includes("NOT_FOUND") ||
				combinedOutput.includes("✗");
			assert.ok(
				hasErrorMessage,
				`CLI should output error message for already completed process. Got: ${combinedOutput}`,
			);
		}
	});

	test("suspend process instance CLI suspends a running instance", {
		skip: suspendResumeSkip,
	}, async () => {
		await deploy(testDir, "tests/fixtures/simple-user-task.bpmn");
		const created = await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-user-task"),
		});
		const instanceKey = created.processInstanceKey.toString();

		await cli(testDir, "output", "json");

		const suspendResult = await cli(testDir, "suspend", "pi", instanceKey);
		assert.strictEqual(
			suspendResult.status,
			0,
			`suspend should succeed. stderr: ${suspendResult.stderr}`,
		);

		const suspended = await pollUntil(
			async () =>
				(await getProcessInstanceStateViaCli(testDir, instanceKey)) ===
				"SUSPENDED",
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(
			suspended,
			"process instance should transition to SUSPENDED after suspend",
		);
	});

	test("resume process instance CLI resumes a suspended instance", {
		skip: suspendResumeSkip,
	}, async () => {
		await deploy(testDir, "tests/fixtures/simple-user-task.bpmn");
		const created = await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-user-task"),
		});
		const instanceKey = created.processInstanceKey.toString();

		await cli(testDir, "output", "json");

		const suspendResult = await cli(testDir, "suspend", "pi", instanceKey);
		assert.strictEqual(
			suspendResult.status,
			0,
			`suspend setup failed. stderr: ${suspendResult.stderr}`,
		);
		const suspended = await pollUntil(
			async () =>
				(await getProcessInstanceStateViaCli(testDir, instanceKey)) ===
				"SUSPENDED",
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(suspended, "setup should reach SUSPENDED before resuming");

		const resumeResult = await cli(testDir, "resume", "pi", instanceKey);
		assert.strictEqual(
			resumeResult.status,
			0,
			`resume should succeed. stderr: ${resumeResult.stderr}`,
		);

		const resumed = await pollUntil(
			async () =>
				(await getProcessInstanceStateViaCli(testDir, instanceKey)) ===
				"ACTIVE",
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(
			resumed,
			"process instance should transition back to ACTIVE after resume",
		);
	});

	test("create with awaitCompletion returns completed result with variables", async () => {
		// Deploy a simple process first
		await deploy(testDir, "tests/fixtures/simple.bpmn");

		// Test with awaitCompletion flag using the SDK client directly
		const result = await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
			awaitCompletion: true,
		});

		// Verify the result contains the expected properties
		assert.ok(result, "Result should be returned");
		assert.ok(result.processInstanceKey, "Should have process instance key");
		assert.ok(
			"variables" in result,
			"Result should have variables property when awaitCompletion is true",
		);
	});

	test("create with awaitCompletion CLI output includes completed and variables", async () => {
		// Deploy a simple process first
		await deploy(testDir, "tests/fixtures/simple.bpmn");

		// Reset to text mode for this test which checks text output
		await cli(testDir, "output", "text");

		// Execute the CLI command and capture output
		const result = await cli(
			testDir,
			"create",
			"pi",
			"--id",
			"simple-process",
			"--awaitCompletion",
		);

		// Verify the output indicates successful completion
		const output = `${result.stdout}\n${result.stderr}`;
		assert.ok(
			output.includes("completed"),
			`Output should indicate process completed. Got: ${output}`,
		);
		// Verify that variables are present in the output (JSON response should contain "variables")
		assert.ok(
			output.includes("variables"),
			`Output should contain variables when awaitCompletion is true. Got: ${output}`,
		);

		// Also test the 'await pi' command which is an alias for 'create pi --awaitCompletion'
		const aliasResult = await cli(
			testDir,
			"await",
			"pi",
			"--id",
			"simple-process",
		);

		// Verify the alias works the same way
		const aliasOutput = `${aliasResult.stdout}\n${aliasResult.stderr}`;
		assert.ok(
			aliasOutput.includes("completed"),
			`Output with await alias should indicate process completed. Got: ${aliasOutput}`,
		);
		assert.ok(
			aliasOutput.includes("variables"),
			`Output with await alias should contain variables. Got: ${aliasOutput}`,
		);
	});

	test("list pi --between spanning today finds recently created instance via CLI", async () => {
		await deploy(testDir, "tests/fixtures/simple.bpmn");
		await client.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists("simple-process"),
		});

		const found = await pollUntil(
			async () => {
				const result = await cli(
					testDir,
					"list",
					"pi",
					"--id",
					"simple-process",
					"--state",
					"COMPLETED",
					"--between",
					todayRange(),
				);
				return (
					result.status === 0 &&
					parseItems<ProcessInstanceRow>(result.stdout).length > 0
				);
			},
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);

		assert.ok(
			found,
			"--between spanning today should find recently completed process instances",
		);
	});

	test("list pi --between in far past returns no instances via CLI", async () => {
		await deploy(testDir, "tests/fixtures/simple.bpmn");

		const result = await cli(
			testDir,
			"list",
			"pi",
			"--id",
			"simple-process",
			"--state",
			"COMPLETED",
			"--between",
			"2000-01-01..2000-01-02",
		);
		assert.strictEqual(
			result.status,
			0,
			`CLI should succeed. stderr: ${result.stderr}`,
		);
		const items = parseItems<ProcessInstanceRow>(result.stdout);
		assert.strictEqual(
			items.length,
			0,
			"--between with past date range should return no instances",
		);
	});

	/**
	 * Deploy the migration source (v1), start an instance on it, then deploy
	 * the target (v2). Each call yields fresh definition keys because v1 and
	 * v2 differ, so a batch by source key only touches this test's instance.
	 */
	async function setUpMigration() {
		const sourceKey = await deployAndGetDefinitionKey(
			testDir,
			"tests/fixtures/migration/migration-v1.bpmn",
		);
		const created = await client.createProcessInstance({
			processDefinitionKey: ProcessDefinitionKey.assumeExists(sourceKey),
		});
		const targetKey = await deployAndGetDefinitionKey(
			testDir,
			"tests/fixtures/migration/migration-v2.bpmn",
		);
		return {
			sourceKey,
			instanceKey: created.processInstanceKey.toString(),
			targetKey,
		};
	}

	test("migrate pi moves a running instance to a new process definition version", async () => {
		const { instanceKey, targetKey } = await setUpMigration();

		const migrateResult = await cli(
			testDir,
			"migrate",
			"pi",
			instanceKey,
			"--targetProcessDefinitionKey",
			targetKey,
			"--map",
			"Task_Review=Task_ReviewV2",
		);
		assert.strictEqual(
			migrateResult.status,
			0,
			`migrate should succeed. stderr: ${migrateResult.stderr}`,
		);

		const migrated = await pollUntil(
			async () =>
				(await getProcessDefinitionKeyViaCli(testDir, instanceKey)) ===
				targetKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(
			migrated,
			`process instance ${instanceKey} should report target definition ${targetKey} after migrate`,
		);
	});

	test("migrate pi surfaces the cluster's rejection of an unknown source element", async () => {
		const { instanceKey, targetKey } = await setUpMigration();

		const migrateResult = await cli(
			testDir,
			"migrate",
			"pi",
			instanceKey,
			"--targetProcessDefinitionKey",
			targetKey,
			"--map",
			"Task_DoesNotExist=Task_ReviewV2",
		);
		assert.strictEqual(migrateResult.status, 1);
		assert.ok(
			migrateResult.stderr.includes("Task_DoesNotExist"),
			`error should name the unknown element. stderr: ${migrateResult.stderr}`,
		);
	});

	test("migrate pi --processDefinitionKey migrates active instances in a batch", async () => {
		const { sourceKey, instanceKey, targetKey } = await setUpMigration();

		// The batch selects instances through the search index, so wait until
		// the new instance is visible there before starting it.
		const indexed = await pollUntil(
			async () =>
				(await getProcessDefinitionKeyViaCli(testDir, instanceKey)) ===
				sourceKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(indexed, "setup: instance should be searchable before batch");

		const migrateResult = await cli(
			testDir,
			"migrate",
			"pi",
			"--processDefinitionKey",
			sourceKey,
			"--targetProcessDefinitionKey",
			targetKey,
			"--map",
			"Task_Review=Task_ReviewV2",
		);
		assert.strictEqual(
			migrateResult.status,
			0,
			`batch migrate should succeed. stderr: ${migrateResult.stderr}`,
		);
		// JSON mode: the success line carries the batch operation key as `key`.
		const success = JSON.parse(
			`${migrateResult.stdout}${migrateResult.stderr}`
				.split("\n")
				.find((line) => line.includes('"status":"success"')) ?? "{}",
		);
		assert.match(
			String(success.key),
			/^\d+$/,
			`batch migrate should report the batch operation key. stderr: ${migrateResult.stderr}`,
		);

		const migrated = await pollUntil(
			async () =>
				(await getProcessDefinitionKeyViaCli(testDir, instanceKey)) ===
				targetKey,
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(
			migrated,
			`process instance ${instanceKey} should report target definition ${targetKey} after batch migrate`,
		);
	});

	/** Deploy a modification fixture and start one instance waiting at Task_A. */
	async function setUpModification(
		fixture = "tests/fixtures/modification/modification.bpmn",
	) {
		const definitionKey = await deployAndGetDefinitionKey(testDir, fixture);
		const created = await client.createProcessInstance({
			processDefinitionKey: ProcessDefinitionKey.assumeExists(definitionKey),
		});
		return {
			definitionKey,
			instanceKey: created.processInstanceKey.toString(),
		};
	}

	/** Whether the instance has an open (CREATED) user task at `elementId`. */
	async function hasOpenUserTask(
		instanceKey: string,
		elementId: string,
	): Promise<boolean> {
		const result = await cli(
			testDir,
			"search",
			"ut",
			`--processInstanceKey=${instanceKey}`,
			`--elementId=${elementId}`,
			"--state=CREATED",
		);
		return result.status === 0 && parseItems(result.stdout).length > 0;
	}

	/** Poll until Task_B is open and Task_A is not: the token has moved. */
	async function pollUntilTokenAtTaskB(instanceKey: string): Promise<boolean> {
		return pollUntil(
			async () =>
				(await hasOpenUserTask(instanceKey, "Task_B")) &&
				!(await hasOpenUserTask(instanceKey, "Task_A")),
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
	}

	/** Read a variable's value via `search variables`, or undefined if unset. */
	async function getVariableRow(
		instanceKey: string,
		name: string,
	): Promise<{ Value: string; "Scope Key": string | number } | undefined> {
		const result = await cli(
			testDir,
			"search",
			"variables",
			`--processInstanceKey=${instanceKey}`,
			`--name=${name}`,
		);
		if (result.status !== 0) return undefined;
		return parseItems<{ Value: string; "Scope Key": string | number }>(
			result.stdout,
		)[0];
	}

	test("modify pi --move moves the token to another element", {
		skip: singleModifyMoveSkip,
	}, async () => {
		const { instanceKey } = await setUpModification();
		const atTaskA = await pollUntil(
			() => hasOpenUserTask(instanceKey, "Task_A"),
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(atTaskA, "setup: instance should wait at Task_A");

		const result = await cli(
			testDir,
			"modify",
			"pi",
			instanceKey,
			"--move",
			"Task_A=Task_B",
		);
		assert.strictEqual(
			result.status,
			0,
			`modify should succeed. stderr: ${result.stderr}`,
		);
		assert.ok(
			await pollUntilTokenAtTaskB(instanceKey),
			`process instance ${instanceKey} should wait at Task_B after the move`,
		);
	});

	test("modify pi --activate with --terminate by element instance key applies both", async () => {
		const { instanceKey } = await setUpModification();
		// Task_A's input mapping creates a local variable, so the variable's
		// scope key is Task_A's element instance key.
		const taskAInstanceKey = await pollUntilValue(
			async () => {
				const row = await getVariableRow(instanceKey, "taskAMarker");
				return row ? String(row["Scope Key"]) : undefined;
			},
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
			"Task_A element instance key",
		);

		const result = await cli(
			testDir,
			"modify",
			"pi",
			instanceKey,
			"--activate",
			"Task_B",
			"--terminate",
			taskAInstanceKey,
		);
		assert.strictEqual(
			result.status,
			0,
			`modify should succeed. stderr: ${result.stderr}`,
		);
		assert.ok(
			await pollUntilTokenAtTaskB(instanceKey),
			`process instance ${instanceKey} should wait only at Task_B`,
		);
	});

	test("modify pi --instructions applies variable instructions from a file", {
		skip: singleModifyMoveSkip,
	}, async () => {
		const { instanceKey } = await setUpModification();
		const atTaskA = await pollUntil(
			() => hasOpenUserTask(instanceKey, "Task_A"),
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(atTaskA, "setup: instance should wait at Task_A");

		const instructionsFile = join(testDir, "instructions.json");
		writeFileSync(
			instructionsFile,
			JSON.stringify({
				moveInstructions: [
					{
						sourceElementInstruction: {
							sourceType: "byId",
							sourceElementId: "Task_A",
						},
						targetElementId: "Task_B",
						variableInstructions: [{ variables: { modifiedBy: "c8ctl" } }],
					},
				],
			}),
		);

		const result = await cli(
			testDir,
			"modify",
			"pi",
			instanceKey,
			"--instructions",
			`@${instructionsFile}`,
		);
		assert.strictEqual(
			result.status,
			0,
			`modify should succeed. stderr: ${result.stderr}`,
		);
		assert.ok(
			await pollUntilTokenAtTaskB(instanceKey),
			`process instance ${instanceKey} should wait at Task_B after the move`,
		);
		const variableSet = await pollUntil(
			async () =>
				(await getVariableRow(instanceKey, "modifiedBy"))?.Value === '"c8ctl"',
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(variableSet, "the move's variable instruction should be applied");
	});

	test("modify pi surfaces the cluster's rejection of an unsupported activation", async () => {
		const { instanceKey } = await setUpModification();

		const result = await cli(
			testDir,
			"modify",
			"pi",
			instanceKey,
			"--activate",
			"StartEvent_1",
		);
		assert.strictEqual(result.status, 1);
		assert.ok(
			result.stderr.includes("StartEvent_1"),
			`error should name the rejected element. stderr: ${result.stderr}`,
		);
	});

	test("modify pi --processDefinitionKey moves tokens of active instances in a batch", async () => {
		const { definitionKey, instanceKey } = await setUpModification(
			"tests/fixtures/modification/modification-batch.bpmn",
		);
		// The batch selects instances through the search index, so wait until
		// the new instance is visible there before starting it. User tasks are
		// indexed separately from process instances, so check both.
		const indexed = await pollUntil(
			async () =>
				(await getProcessDefinitionKeyViaCli(testDir, instanceKey)) ===
					definitionKey && (await hasOpenUserTask(instanceKey, "Task_A")),
			POLL_TIMEOUT_MS,
			POLL_INTERVAL_MS,
		);
		assert.ok(indexed, "setup: instance should be searchable before batch");

		const result = await cli(
			testDir,
			"modify",
			"pi",
			"--processDefinitionKey",
			definitionKey,
			"--move",
			"Task_A=Task_B",
		);
		assert.strictEqual(
			result.status,
			0,
			`batch modify should succeed. stderr: ${result.stderr}`,
		);
		// JSON mode: the success line carries the batch operation key as `key`.
		const success = JSON.parse(
			`${result.stdout}${result.stderr}`
				.split("\n")
				.find((line) => line.includes('"status":"success"')) ?? "{}",
		);
		assert.match(
			String(success.key),
			/^\d+$/,
			`batch modify should report the batch operation key. stderr: ${result.stderr}`,
		);
		assert.ok(
			await pollUntilTokenAtTaskB(instanceKey),
			`process instance ${instanceKey} should wait at Task_B after the batch move`,
		);
	});
});
