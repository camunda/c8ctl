/**
 * CLI behavioural tests for deleting process definitions and resources.
 *
 * These tests spawn the CLI as a subprocess with --dry-run. They check the
 * endpoint, the request body and the local selector validation without a
 * running cluster.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8, parseJson } from "../utils/cli.ts";
import { asRecord, getUrl } from "../utils/guards.ts";

describe("CLI behavioural: delete process-definition", () => {
	test("--dry-run by key posts the resource deletion", async () => {
		const result = await c8("delete", "pd", "--dry-run", "2251799813685249");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);
		assert.strictEqual(out.dryRun, true);
		assert.strictEqual(out.method, "POST");
		assert.ok(
			getUrl(out).endsWith("/resources/2251799813685249/deletion"),
			getUrl(out),
		);
		assert.strictEqual(out.body, undefined);
	});

	test("--dry-run by key with --deleteHistory sends deleteHistory", async () => {
		const result = await c8(
			"delete",
			"pd",
			"--dry-run",
			"2251799813685249",
			"--deleteHistory",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const body = asRecord(parseJson(result).body, "dry-run body");
		assert.strictEqual(body.deleteHistory, true);
	});

	test("--dry-run by ID shows the search and the per-version deletion", async () => {
		const result = await c8(
			"delete",
			"pd",
			"--dry-run",
			"--processDefinitionId",
			"order-process",
			"--version",
			"2",
			"--tenantId",
			"t1",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);
		assert.ok(Array.isArray(out.requests));
		const [search, deletion] = out.requests.map((r: unknown) =>
			asRecord(r, "request"),
		);
		assert.ok(getUrl(search).endsWith("/process-definitions/search"));
		const filter = asRecord(asRecord(search.body, "body").filter, "filter");
		assert.strictEqual(filter.processDefinitionId, "order-process");
		assert.strictEqual(filter.version, 2);
		assert.strictEqual(filter.tenantId, "t1");
		assert.ok(getUrl(deletion).includes("/resources/"));
		assert.ok(getUrl(deletion).endsWith("/deletion"));
	});

	test("rejects a key together with --processDefinitionId", async () => {
		const result = await c8(
			"delete",
			"pd",
			"--dry-run",
			"2251799813685249",
			"--processDefinitionId",
			"order-process",
		);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /not both/);
	});

	test("rejects --version with a key", async () => {
		const result = await c8(
			"delete",
			"pd",
			"--dry-run",
			"2251799813685249",
			"--version",
			"2",
		);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /only apply with --processDefinitionId/);
	});

	test("requires a key or --processDefinitionId", async () => {
		const result = await c8("delete", "pd", "--dry-run");
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /--processDefinitionId required/);
	});
});

describe("CLI behavioural: delete resource", () => {
	test("--dry-run posts the resource deletion", async () => {
		const result = await c8("delete", "resource", "--dry-run", "123456");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);
		assert.strictEqual(out.method, "POST");
		assert.ok(getUrl(out).endsWith("/resources/123456/deletion"));
	});
});
