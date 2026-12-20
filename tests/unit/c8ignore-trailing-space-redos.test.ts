/**
 * Trimming a `.c8ignore` line's trailing spaces runs in linear time: a long
 * run of spaces (with or without an escaping backslash) must not trigger
 * regex backtracking (CodeQL js/polynomial-redos).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { parsePattern } from "../../src/utils/shared/ignore.ts";

describe(".c8ignore trailing-space trimming", () => {
	const spaces = " ".repeat(200_000);

	for (const [name, line, expected] of [
		["plain", `a${spaces}`, "a"],
		["spaces then text", `${spaces}a${spaces}`, `${spaces}a`],
		["escaped space", `a\\${spaces}`, "a\\ "],
		["escaped backslash", `a\\\\${spaces}`, "a\\\\"],
		["only spaces", spaces, null],
	] as const) {
		test(`${name} trims in linear time`, () => {
			const start = performance.now();
			const parsed = parsePattern(line);
			assert.ok(performance.now() - start < 1000);
			if (expected === null) assert.strictEqual(parsed, null);
			else assert.strictEqual(parsed?.globs[0], expected);
		});
	}
});
