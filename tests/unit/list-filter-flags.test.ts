/**
 * `list pd`, `list pi` and `search pd` must apply the filter flags they
 * accept, or reject them (#1243).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8 } from "../utils/cli.ts";

async function dryRunFilter(...args: string[]) {
	const result = await c8(...args, "--dry-run");
	assert.strictEqual(result.status, 0, result.stderr);
	return JSON.parse(result.stdout).body.filter;
}

describe("filter flags of list pd, list pi and search pd (#1243)", () => {
	test("list pd sends --processDefinitionId, --name and --key", async () => {
		const filter = await dryRunFilter(
			"list",
			"pd",
			"--bpmnProcessId",
			"order-process",
			"--name",
			"Order",
			"--key",
			"2251799813685249",
			"--iid",
			"ORDER",
		);
		assert.strictEqual(filter.processDefinitionId, "order-process");
		assert.strictEqual(filter.name, "Order");
		assert.strictEqual(filter.processDefinitionKey, "2251799813685249");
		assert.strictEqual(filter.iid, undefined);
	});

	test("list pi sends --key, --processDefinitionKey and --parentProcessInstanceKey", async () => {
		const filter = await dryRunFilter(
			"list",
			"pi",
			"--key",
			"1",
			"--processDefinitionKey",
			"2",
			"--parentProcessInstanceKey",
			"3",
		);
		assert.strictEqual(filter.processInstanceKey, "1");
		assert.strictEqual(filter.processDefinitionKey, "2");
		assert.strictEqual(filter.parentProcessInstanceKey, "3");
	});

	for (const verb of ["list", "search"]) {
		test(`${verb} pd rejects --between and --dateField`, async () => {
			const result = await c8(
				verb,
				"pd",
				"--between",
				"2024-01-01..2024-12-31",
				"--dateField",
				"creationTime",
				"--dry-run",
			);
			assert.strictEqual(result.status, 1);
			assert.match(
				result.stderr,
				/--between and --dateField cannot be used with process definitions/,
			);
		});
	}
});
