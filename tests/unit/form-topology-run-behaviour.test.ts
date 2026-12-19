/**
 * CLI behavioural tests for form, topology, and run commands.
 *
 * These tests exercise the full dispatch path by spawning the CLI
 * as a subprocess with --dry-run. They verify that the dry-run preview
 * emits the correct method, endpoint, and body for each command.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8, c8WithOptions, parseJson } from "../utils/cli.ts";
import { asRecord, getUrl } from "../utils/guards.ts";

// ─── helpers ─────────────────────────────────────────────────────────────────

function assertDryRun(
	out: Record<string, unknown>,
	expected: { method: string; urlSuffix: string },
) {
	assert.strictEqual(out.dryRun, true);
	assert.strictEqual(out.method, expected.method);
	assert.ok(
		getUrl(out).endsWith(expected.urlSuffix),
		`Expected URL to end with "${expected.urlSuffix}", got "${out.url}"`,
	);
}

/**
 * The requests a multi-request dry-run lists, in the order they are sent.
 */
function previewRequests(
	out: Record<string, unknown>,
): Record<string, unknown>[] {
	assert.ok(
		Array.isArray(out.requests),
		`expected requests[], got ${JSON.stringify(out)}`,
	);
	return out.requests.map((r: unknown, i: number) =>
		asRecord(r, `requests[${i}]`),
	);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Topology
// ═══════════════════════════════════════════════════════════════════════════════

describe("CLI behavioural: get topology", () => {
	test("--dry-run emits GET to /topology", async () => {
		const result = await c8("get", "topology", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assertDryRun(parseJson(result), { method: "GET", urlSuffix: "/topology" });
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Forms
// ═══════════════════════════════════════════════════════════════════════════════

describe("CLI behavioural: get form", () => {
	test("--dry-run with --userTask emits GET to /user-tasks/<key>/form", async () => {
		const result = await c8("get", "form", "12345", "--userTask", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assertDryRun(parseJson(result), {
			method: "GET",
			urlSuffix: "/user-tasks/12345/form",
		});
	});

	test("--dry-run with --ut alias emits GET to /user-tasks/<key>/form", async () => {
		const result = await c8("get", "form", "99", "--ut", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assertDryRun(parseJson(result), {
			method: "GET",
			urlSuffix: "/user-tasks/99/form",
		});
	});

	test("--dry-run with --processDefinition emits GET to /process-definitions/<key>/form", async () => {
		const result = await c8(
			"get",
			"form",
			"67890",
			"--processDefinition",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assertDryRun(parseJson(result), {
			method: "GET",
			urlSuffix: "/process-definitions/67890/form",
		});
	});

	test("--dry-run with --pd alias emits GET to /process-definitions/<key>/form", async () => {
		const result = await c8("get", "form", "42", "--pd", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assertDryRun(parseJson(result), {
			method: "GET",
			urlSuffix: "/process-definitions/42/form",
		});
	});

	test("--dry-run without type flag lists both form lookups in order", async () => {
		const result = await c8("get", "form", "42", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);
		assert.strictEqual(out.dryRun, true);
		// The generic form lookup tries the user task first, then the process definition
		const [userTask, startForm] = previewRequests(out);
		assert.strictEqual(userTask.method, "GET");
		assert.ok(getUrl(userTask).endsWith("/user-tasks/42/form"));
		assert.strictEqual(startForm.method, "GET");
		assert.ok(getUrl(startForm).endsWith("/process-definitions/42/form"));
	});

	test("rejects missing key with exit code 1", async () => {
		const result = await c8("get", "form", "--dry-run");
		assert.strictEqual(result.status, 1);
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
//  Run
// ═══════════════════════════════════════════════════════════════════════════════

describe("CLI behavioural: run", () => {
	test("--dry-run lists the deployment, then the process instance", async () => {
		const result = await c8("run", "test.bpmn", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);
		assert.strictEqual(out.dryRun, true);
		// Both underlying API calls must appear, in the order they are sent.
		const [deployment, instance] = previewRequests(out);
		assert.strictEqual(deployment.method, "POST");
		assert.ok(getUrl(deployment).endsWith("/deployments"));
		assert.strictEqual(
			asRecord(deployment.body, "deployment body").path,
			"test.bpmn",
		);
		assert.strictEqual(instance.method, "POST");
		assert.ok(getUrl(instance).endsWith("/process-instances"));
	});

	test("--dry-run includes variables in the process instance body", async () => {
		const result = await c8(
			"run",
			"test.bpmn",
			"--dry-run",
			"--variables",
			'{"x":1}',
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const [, instance] = previewRequests(parseJson(result));
		const body = asRecord(instance.body, "process instance body");
		assert.strictEqual(body.variables, '{"x":1}');
	});

	test("--dry-run includes businessId in the process instance body", async () => {
		const result = await c8(
			"run",
			"test.bpmn",
			"--dry-run",
			"--businessId",
			"order-123",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const [, instance] = previewRequests(parseJson(result));
		const body = asRecord(instance.body, "process instance body");
		assert.strictEqual(body.businessId, "order-123");
	});

	test("shows usage when path is missing", async () => {
		const result = await c8WithOptions(
			{ env: { C8CTL_OUTPUT_MODE: "text" } },
			"run",
		);
		assert.strictEqual(result.status, 1);
		assert.ok(result.stdout.includes("Usage: c8ctl run"));
	});

	test("rejects unsupported file extension without --force", async () => {
		const result = await c8("run", "process.unsupported");
		assert.strictEqual(result.status, 1);
		assert.ok(
			result.stderr.includes("run requires a .bpmn file"),
			`Expected .bpmn-only error in stderr.\nActual stderr:\n${result.stderr}`,
		);
	});

	test("--force bypasses extension check (dry-run)", async () => {
		const result = await c8(
			"run",
			"process.unsupported",
			"--force",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);
		assert.strictEqual(out.dryRun, true);
		const [deployment] = previewRequests(out);
		const body = asRecord(deployment.body, "deployment body");
		assert.strictEqual(body.path, "process.unsupported");
	});
});
