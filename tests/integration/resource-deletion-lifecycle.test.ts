/**
 * Resource deletion lifecycle against a real cluster.
 *
 * The unit tests use a capturing server, so they cannot tell what the
 * engine does. These tests run in the CI integration matrix (one real
 * Camunda cluster per version) and settle two questions the API reference
 * and the help text depend on:
 *
 * - Does deleting a process definition drain its running instances (they
 *   keep running, the definition is DRAINING) or cancel them?
 * - Which resource types does `--deleteHistory` clean up? The upstream spec
 *   says process definitions and decision requirements definitions; forms
 *   ignore the flag. `deleteHistory` was added in 8.9.
 *
 * NOTE: These tests require a running Camunda 8 instance at
 * http://localhost:8080 (see AGENTS.md: integration tests are opt-in).
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeTestEnv } from "../utils/mocks.ts";
import { pollUntil } from "../utils/polling.ts";
import { asyncSpawn } from "../utils/spawn.ts";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const CLI = join(PROJECT_ROOT, "src", "index.ts");
const POLL_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 2_000;

const camundaVersion = process.env.CAMUNDA_VERSION;
const deleteHistorySkip =
	camundaVersion?.startsWith("8.8") === true
		? `deleteHistory requires Camunda 8.9+ (CAMUNDA_VERSION=${camundaVersion})`
		: false;

const RUN_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

let dataDir = "";
let fixtureDir = "";

function cli(...args: string[]) {
	return asyncSpawn("node", ["--experimental-strip-types", CLI, ...args], {
		cwd: PROJECT_ROOT,
		env: makeTestEnv({ C8CTL_DATA_DIR: dataDir }),
	});
}

/**
 * Assert that creating an instance was rejected because the definition is
 * gone, not because of an infrastructure failure (auth, connection, a
 * signal-killed CLI). The engine answers with NOT_FOUND (404) for a deleted
 * definition's BPMN process id.
 */
function assertDefinitionRejected(
	result: { status: number | null; stdout: string; stderr: string },
	message: string,
): void {
	const output = `${result.stdout}\n${result.stderr}`;
	assert.strictEqual(
		result.status,
		1,
		`${message}: expected exit 1, got ${result.status}\n${output}`,
	);
	assert.doesNotMatch(
		output,
		/\b(401|403)\b|unauthori[sz]ed|forbidden|ECONNREFUSED|ENOTFOUND|connection[- ]failed|fetch failed/i,
		`${message}: failed for an infrastructure reason\n${output}`,
	);
	assert.match(
		output,
		/NOT_FOUND|not[- ]found|\b404\b/i,
		`${message}: expected a definition not-found rejection\n${output}`,
	);
}

function parseJson(output: string): unknown {
	try {
		return JSON.parse(output);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return assert.fail(`Expected JSON output (${message}), got:\n${output}`);
	}
}

function field(value: unknown, name: string): unknown {
	return typeof value === "object" && value !== null
		? Reflect.get(value, name)
		: undefined;
}

/** The created key from the JSON success line on stderr. */
function createdKey(stderr: string): string | undefined {
	for (const line of stderr.split("\n").filter(Boolean)) {
		try {
			const data: unknown = JSON.parse(line);
			if (field(data, "status") === "success" && field(data, "key")) {
				return String(field(data, "key"));
			}
		} catch {
			/* not JSON */
		}
	}
	return undefined;
}

/** Deploy one file and return the key of its row of the given type. */
async function deployKey(file: string, type: string): Promise<string> {
	const result = await cli("deploy", file);
	assert.strictEqual(result.status, 0, `deploy failed: ${result.stderr}`);
	const rows = parseJson(result.stdout);
	assert.ok(Array.isArray(rows), `deploy output: ${result.stdout}`);
	const row = rows.find((r) => field(r, "Type") === type);
	const key = field(row, "Key");
	assert.ok(key, `no ${type} row in deploy output: ${result.stdout}`);
	return String(key);
}

async function processInstanceState(key: string): Promise<string | undefined> {
	const result = await cli("get", "pi", key, "--fields", "state");
	if (result.status !== 0) return undefined;
	const state = field(parseJson(result.stdout), "state");
	return typeof state === "string" ? state : undefined;
}

/** Complete the instance's open user task through the CLI. */
async function completeUserTask(piKey: string): Promise<void> {
	let taskKey: string | undefined;
	const found = await pollUntil(
		async () => {
			const result = await cli(
				"search",
				"ut",
				`--processInstanceKey=${piKey}`,
				"--state=CREATED",
			);
			if (result.status !== 0 || !result.stdout.trim()) return false;
			const rows = parseJson(result.stdout);
			const key = Array.isArray(rows) ? field(rows[0], "Key") : undefined;
			if (key === undefined || key === null) return false;
			taskKey = String(key);
			return true;
		},
		POLL_TIMEOUT_MS,
		POLL_INTERVAL_MS,
	);
	assert.ok(found && taskKey, `no open user task for instance ${piKey}`);
	const completed = await cli("complete", "ut", taskKey);
	assert.strictEqual(completed.status, 0, completed.stderr);
}

/** Start an instance of a deployed user-task process and wait for ACTIVE. */
async function startActiveInstance(processId: string): Promise<string> {
	const created = await cli("create", "pi", `--id=${processId}`);
	assert.strictEqual(created.status, 0, created.stderr);
	const piKey = createdKey(created.stderr);
	assert.ok(piKey, `no instance key in: ${created.stderr}`);
	const active = await pollUntil(
		async () => (await processInstanceState(piKey)) === "ACTIVE",
		POLL_TIMEOUT_MS,
		POLL_INTERVAL_MS,
	);
	assert.ok(active, "instance should be ACTIVE before the delete");
	return piKey;
}

/** The stable error `code` from the CLI's JSON error line on stderr. */
function errorCode(stderr: string): string | undefined {
	for (const line of stderr.split("\n").filter(Boolean)) {
		try {
			const code = field(JSON.parse(line), "code");
			if (typeof code === "string") return code;
		} catch {
			/* not JSON */
		}
	}
	return undefined;
}

/**
 * Whether `get <args>` finds the resource. Only the CLI's typed
 * `not-found` error counts as absence; any other failure (connection,
 * auth, ...) fails the test instead of passing as a removal.
 */
async function exists(...args: string[]): Promise<boolean> {
	return found("get", ...args);
}

/** Like `exists`, but for any command (e.g. `cluster-api ... get`). */
async function found(...args: string[]): Promise<boolean> {
	const result = await cli(...args);
	if (result.status === 0) return true;
	if (errorCode(result.stderr) === "not-found") return false;
	return assert.fail(`${args.join(" ")} failed: ${result.stderr}`);
}

/**
 * Poll until `args` reports a typed not-found. A failing call fails the
 * test instead of passing as a removal (pollUntil swallows errors).
 */
async function waitUntilGone(timeoutMs: number, ...args: string[]) {
	let pollError: unknown;
	const gone = await pollUntil(
		async () => {
			try {
				return !(await found(...args));
			} catch (error) {
				pollError ??= error;
				return true;
			}
		},
		timeoutMs,
		POLL_INTERVAL_MS,
	);
	if (pollError) throw pollError;
	return gone;
}

/**
 * Poll until `args` succeeds. The history GETs are eventually consistent,
 * so a resource must be seen indexed before it is deleted; otherwise a
 * not-yet-indexed resource would pass a later removal check by itself.
 * A failing call fails the test (pollUntil swallows errors).
 */
async function waitUntilIndexed(timeoutMs: number, ...args: string[]) {
	let pollError: unknown;
	const seen = await pollUntil(
		async () => {
			try {
				return await found(...args);
			} catch (error) {
				pollError ??= error;
				return true;
			}
		},
		timeoutMs,
		POLL_INTERVAL_MS,
	);
	if (pollError) throw pollError;
	assert.ok(seen, `${args.join(" ")} should be indexed before the delete`);
}

/**
 * Wait until the instance completed. The 8.9+ CI clusters run a
 * two-second history TTL, so a completed instance can be cleaned up
 * between polls: after it was seen ACTIVE, a typed not-found also
 * means it ran to the end.
 */
async function waitForCompletion(piKey: string): Promise<boolean> {
	return pollUntil(
		async () => {
			if (!(await exists("pi", piKey))) return true;
			return (await processInstanceState(piKey)) === "COMPLETED";
		},
		POLL_TIMEOUT_MS,
		POLL_INTERVAL_MS,
	);
}

function userTaskBpmn(processId: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" id="Definitions_${processId}" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="${processId}" isExecutable="true">
    <bpmn:startEvent id="start"><bpmn:outgoing>f1</bpmn:outgoing></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="task" />
    <bpmn:userTask id="task">
      <bpmn:extensionElements><zeebe:userTask /></bpmn:extensionElements>
      <bpmn:incoming>f1</bpmn:incoming><bpmn:outgoing>f2</bpmn:outgoing>
    </bpmn:userTask>
    <bpmn:sequenceFlow id="f2" sourceRef="task" targetRef="end" />
    <bpmn:endEvent id="end"><bpmn:incoming>f2</bpmn:incoming></bpmn:endEvent>
  </bpmn:process>
</bpmn:definitions>
`;
}

function dmn(id: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" id="${id}" name="${id}" namespace="http://camunda.org/schema/1.0/dmn">
  <decision id="${id}_decision" name="Decision">
    <decisionTable id="table">
      <input id="in"><inputExpression id="expr" typeRef="string"><text>x</text></inputExpression></input>
      <output id="out" name="y" typeRef="string" />
      <rule id="rule"><inputEntry id="ie"><text>-</text></inputEntry><outputEntry id="oe"><text>"ok"</text></outputEntry></rule>
    </decisionTable>
  </decision>
</definitions>
`;
}

function form(id: string): string {
	return JSON.stringify({
		id,
		type: "default",
		schemaVersion: 16,
		components: [{ key: "name", label: "Name", type: "textfield" }],
	});
}

function fixture(name: string, content: string): string {
	const path = join(fixtureDir, name);
	writeFileSync(path, content);
	return path;
}

describe("Resource deletion lifecycle", () => {
	before(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-deletion-lifecycle-"));
		fixtureDir = mkdtempSync(join(tmpdir(), "c8ctl-deletion-fixtures-"));
		const output = await cli("output", "json");
		assert.strictEqual(output.status, 0, output.stderr);
	});

	after(() => {
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(fixtureDir, { recursive: true, force: true });
	});

	test("deleting a process definition drains its running instances", async (t) => {
		const processId = `deletion-drain-${RUN_ID}`;
		const pdKey = await deployKey(
			fixture(`${processId}.bpmn`, userTaskBpmn(processId)),
			"Process",
		);

		const piKey = await startActiveInstance(processId);
		await waitUntilIndexed(POLL_TIMEOUT_MS, "get", "pd", pdKey);

		const deleted = await cli("delete", "pd", pdKey);
		assert.strictEqual(deleted.status, 0, deleted.stderr);

		// Give a cancelling engine time to terminate the instance, then
		// check it is still running (drain), as the help text says.
		let state: string | undefined;
		const terminated = await pollUntil(
			async () => {
				state = await processInstanceState(piKey);
				return state === "TERMINATED" || state === "CANCELED";
			},
			15_000,
			POLL_INTERVAL_MS,
		);
		t.diagnostic(
			`Camunda ${camundaVersion ?? "?"}: instance state after delete pd: ${state}`,
		);
		assert.ok(
			!terminated,
			`running instance should be drained, not cancelled (state ${state})`,
		);
		assert.strictEqual(state, "ACTIVE");

		// The definition can no longer start new instances.
		const another = await cli("create", "pi", `--id=${processId}`);
		assertDefinitionRejected(
			another,
			"a deleted definition should not start new instances",
		);

		// The drained instance still runs to completion. Without
		// --deleteHistory the definition's history is retained, so it stays
		// readable, but it still cannot start new instances.
		await completeUserTask(piKey);
		assert.ok(
			await waitForCompletion(piKey),
			"drained instance should complete",
		);
		assert.ok(
			await exists("pd", pdKey),
			"definition history should be retained without --deleteHistory",
		);
		const afterDrain = await cli("create", "pi", `--id=${processId}`);
		assertDefinitionRejected(
			afterDrain,
			"a drained, deleted definition should not start new instances",
		);
	});

	test("--deleteHistory on a process definition removes history after draining", {
		skip: deleteHistorySkip,
	}, async () => {
		const processId = `deletion-history-${RUN_ID}`;
		const pdKey = await deployKey(
			fixture(`${processId}.bpmn`, userTaskBpmn(processId)),
			"Process",
		);
		// Control: an identical definition deleted WITHOUT --deleteHistory.
		// The CI clusters' short history TTL can remove a completed
		// instance on its own, so instance removal alone does not prove
		// the flag works. Definition history is not TTL-cleaned: the
		// control must outlive the flagged definition.
		const controlId = `deletion-history-control-${RUN_ID}`;
		const controlPdKey = await deployKey(
			fixture(`${controlId}.bpmn`, userTaskBpmn(controlId)),
			"Process",
		);
		const piKey = await startActiveInstance(processId);
		const controlPiKey = await startActiveInstance(controlId);
		await waitUntilIndexed(POLL_TIMEOUT_MS, "get", "pd", pdKey);
		await waitUntilIndexed(POLL_TIMEOUT_MS, "get", "pi", piKey);
		await waitUntilIndexed(POLL_TIMEOUT_MS, "get", "pd", controlPdKey);
		await waitUntilIndexed(POLL_TIMEOUT_MS, "get", "pi", controlPiKey);

		const deleted = await cli("delete", "pd", pdKey, "--deleteHistory");
		assert.strictEqual(deleted.status, 0, deleted.stderr);
		const controlDeleted = await cli("delete", "pd", controlPdKey);
		assert.strictEqual(controlDeleted.status, 0, controlDeleted.stderr);

		// While draining, the running instance and its history remain.
		// pollUntil swallows callback errors, so capture them and rethrow:
		// a failing GET must not pass as "history still present".
		let pollError: unknown;
		const gone = await pollUntil(
			async () => {
				try {
					return !(await exists("pi", piKey));
				} catch (error) {
					pollError ??= error;
					return true;
				}
			},
			10_000,
			POLL_INTERVAL_MS,
		);
		if (pollError) throw pollError;
		assert.ok(!gone, "history should remain while the instance runs");
		assert.strictEqual(await processInstanceState(piKey), "ACTIVE");

		await completeUserTask(piKey);
		await completeUserTask(controlPiKey);
		assert.ok(
			await waitForCompletion(controlPiKey),
			"control instance should complete",
		);
		// Query the history after cleanup: both must be gone, not just
		// the cleanup accepted.
		assert.ok(
			await waitUntilGone(90_000, "get", "pi", piKey),
			"instance history should be removed after draining",
		);
		assert.ok(
			await waitUntilGone(90_000, "get", "pd", pdKey),
			"definition history should be removed after draining",
		);
		// The removal came from --deleteHistory, not from the TTL: the
		// control, drained at the same time without the flag, keeps its
		// definition history.
		assert.ok(
			await exists("pd", controlPdKey),
			"control definition history should be retained without --deleteHistory",
		);
	});

	test("--deleteHistory on a decision requirements definition deletes its history", {
		skip: deleteHistorySkip,
	}, async () => {
		const id = `deletion_drd_${RUN_ID}`;
		const key = await deployKey(
			fixture(`${id}.dmn`, dmn(id)),
			"Decision Requirements",
		);
		// Control: an identical DRD deleted without --deleteHistory.
		const controlId = `deletion_drd_control_${RUN_ID}`;
		const controlKey = await deployKey(
			fixture(`${controlId}.dmn`, dmn(controlId)),
			"Decision Requirements",
		);
		for (const k of [key, controlKey]) {
			await waitUntilIndexed(
				POLL_TIMEOUT_MS,
				"cluster-api",
				"decision-requirements",
				"get",
				k,
			);
		}
		const deleted = await cli("delete", "resource", key, "--deleteHistory");
		assert.strictEqual(deleted.status, 0, deleted.stderr);
		assert.match(deleted.stderr, /history cleanup batch operation \d+/);
		const controlDeleted = await cli("delete", "resource", controlKey);
		assert.strictEqual(controlDeleted.status, 0, controlDeleted.stderr);
		// The accepted batch is not enough: query the history afterwards.
		assert.ok(
			await waitUntilGone(
				90_000,
				"cluster-api",
				"decision-requirements",
				"get",
				key,
			),
			"decision requirements history should be deleted by the cleanup",
		);
		assert.ok(
			await found("cluster-api", "decision-requirements", "get", controlKey),
			"control DRD history should be retained without --deleteHistory",
		);
	});

	test("--deleteHistory on a form is ignored: deleted, no history cleanup", {
		skip: deleteHistorySkip,
	}, async () => {
		const id = `deletion-form-${RUN_ID}`;
		const key = await deployKey(fixture(`${id}.form`, form(id)), "Form");
		// No GET by form key exists: GET /resources/{key} never returns a
		// form, so neither "indexed" nor "gone" can be observed through it.
		// The deletion is checked through the command's own result.
		const deleted = await cli("delete", "resource", key, "--deleteHistory");
		assert.strictEqual(deleted.status, 0, deleted.stderr);
		assert.match(deleted.stderr, /deleted/);
		assert.doesNotMatch(deleted.stderr, /history cleanup/);
	});
});
