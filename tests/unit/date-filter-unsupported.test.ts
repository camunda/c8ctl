/**
 * `--between` / `--dateField` on a list/search resource with no date field
 * must be rejected instead of silently returning unfiltered results.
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

/**
 * A bare `--between` / `--dateField` (last token, or followed by another
 * flag) is an invalid-input error, never a silently dropped filter (#1445).
 */
const BARE: string[][] = [
	["list", "profiles"],
	["list", "pd"],
	["search", "variable", "--dry-run"],
	["list", "pi", "--dry-run"],
	["list", "incident", "--dry-run"],
	["list", "jobs", "--dry-run"],
	["search", "message-subscription", "--dry-run"],
	["list", "users", "--dry-run"],
];

describe("CLI behavioural: bare --between/--dateField", () => {
	for (const flag of ["between", "dateField"]) {
		for (const cmd of BARE) {
			test(`${cmd.join(" ")} --${flag} (last token) is rejected`, async () => {
				const result = await c8(...cmd, `--${flag}`);
				assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
				assert.match(result.stderr, new RegExp(`--${flag}: needs a value`));
			});
		}
		test(`list pi --${flag} followed by another flag is rejected`, async () => {
			const result = await c8("list", "pi", `--${flag}`, "--dry-run");
			assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
			assert.match(result.stderr, new RegExp(`--${flag}: needs a value`));
			assert.strictEqual(result.stdout.trim(), "");
		});
	}
});
