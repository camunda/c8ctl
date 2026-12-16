/**
 * `--between` / `--dateField` on a list/search resource with no date field
 * must be rejected instead of silently returning unfiltered results (#1248).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8, parseJson } from "../utils/cli.ts";

const UNSUPPORTED: [string, string][] = [
	["list", "users"],
	["search", "users"],
	["list", "roles"],
	["search", "groups"],
	["list", "tenants"],
	["search", "authorizations"],
	["list", "mapping-rules"],
	["list", "cluster-variables"],
	["search", "cluster-variables"],
];

describe("CLI behavioural: --between/--dateField on resources without dates", () => {
	for (const [verb, resource] of UNSUPPORTED) {
		test(`${verb} ${resource} --between is rejected`, async () => {
			const result = await c8(
				verb,
				resource,
				"--between=2024-01-01..2024-12-31",
				"--dry-run",
			);
			assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
			assert.match(result.stderr, /--between is not supported/);
		});
	}

	test("search users --dateField is rejected", async () => {
		const result = await c8("search", "users", "--dateField=x", "--dry-run");
		assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
		assert.match(result.stderr, /--dateField is not supported/);
	});

	test("list process-instances --between still filters", async () => {
		const result = await c8(
			"list",
			"pi",
			"--between=2024-01-01..2024-12-31",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(JSON.stringify(parseJson(result)), /startDate/);
	});
});
