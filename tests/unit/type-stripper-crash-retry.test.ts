/**
 * The test CLI helper restarts a child that crashed inside Node 22's
 * WebAssembly type stripper (#1604). Pin the detector so it matches only that
 * Node-internal crash, never a real CLI failure.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { isTypeStripperCrash } from "../utils/cli.ts";

const crashStderr = `node:internal/assert:17
  throw new ERR_INTERNAL_ASSERTION(message);
        ^

Error [ERR_INTERNAL_ASSERTION]: memory access out of bounds
    at Function.fail (node:internal/assert:17:9)
    at parseTypeScript (node:internal/modules/typescript:74:16)
    at processTypeScriptCode (node:internal/modules/typescript:133:42) {
  code: 'ERR_INTERNAL_ASSERTION'
}

Node.js v22.24.0
`;

const result = (stderr: string, status: number | null = 1) => ({
	stdout: "",
	stderr,
	status,
	signal: null,
	timedOut: false,
});

describe("isTypeStripperCrash", () => {
	test("matches the stripper's internal assertion", () => {
		assert.strictEqual(isTypeStripperCrash(result(crashStderr)), true);
	});

	test("ignores a CLI error", () => {
		assert.strictEqual(
			isTypeStripperCrash(
				result(
					"Failed to get form: Cannot specify both --userTask and --processDefinition",
				),
			),
			false,
		);
	});

	test("ignores a genuine syntax error from the stripper", () => {
		assert.strictEqual(
			isTypeStripperCrash(
				result(
					"SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]: x\n    at parseTypeScript (node:internal/modules/typescript:70:3)",
				),
			),
			false,
		);
	});

	test("ignores a successful run", () => {
		assert.strictEqual(isTypeStripperCrash(result(crashStderr, 0)), false);
	});
});
