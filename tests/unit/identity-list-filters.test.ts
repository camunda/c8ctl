/**
 * Regression for #1250: `list <identity resource>` applies its filter flags
 * the same way `search` does, instead of dropping them.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8, parseJson } from "../utils/cli.ts";
import { asRecord } from "../utils/guards.ts";

const cases: Array<[string, string[], Record<string, string>]> = [
	["users", ["--username", "zzz"], { username: "zzz" }],
	["roles", ["--roleId", "r1"], { roleId: "r1" }],
	["groups", ["--groupId", "g1"], { groupId: "g1" }],
	["tenants", ["--name", "t"], { name: "t" }],
	["authorizations", ["--ownerId", "alice"], { ownerId: "alice" }],
	["mapping-rules", ["--claimName", "c"], { claimName: "c" }],
];

describe("CLI behavioral: list identity resources with filters", () => {
	for (const [resource, flags, expected] of cases) {
		test(`list ${resource} sends its filter flags`, async () => {
			const result = await c8("list", resource, "--dry-run", ...flags);
			assert.strictEqual(result.status, 0, result.stderr);
			const body = asRecord(parseJson(result).body, "dry-run body");
			assert.deepStrictEqual(body.filter, expected);
		});
	}
});
