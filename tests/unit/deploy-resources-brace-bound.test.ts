/**
 * Brace expansion in `deployResources` is bounded: a pattern expanding to
 * too many alternatives fails with `invalid-config` instead of exhausting
 * memory, and a pattern with nothing to rewrite never expands.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	expandBraces,
	MAX_BRACE_ALTERNATIVES,
	matchesParsedPattern,
	parsePattern,
} from "../../src/utils/shared/ignore.ts";

const huge = `${"{a,b}".repeat(20)}.bpmn`;

describe("bounded brace expansion", () => {
	test("expandBraces throws invalid-config past the bound", () => {
		assert.throws(
			() => expandBraces(huge),
			(err: { code?: string }) => err.code === "invalid-config",
		);
	});

	test("expandBraces allows up to the bound", () => {
		assert.strictEqual(
			expandBraces("{a,b}".repeat(10)).length,
			MAX_BRACE_ALTERNATIVES,
		);
	});

	test("a class-free pattern past the bound throws invalid-config", () => {
		const parsed = parsePattern(huge);
		assert.ok(parsed);
		assert.throws(
			() => matchesParsedPattern("a.bpmn", parsed),
			(err: { code?: string }) => err.code === "invalid-config",
		);
	});

	test("a pattern with a class past the bound throws invalid-config", () => {
		const parsed = parsePattern(`[ab]${huge}`);
		assert.ok(parsed);
		assert.throws(
			() => matchesParsedPattern("a.bpmn", parsed),
			(err: { code?: string }) => err.code === "invalid-config",
		);
	});

	test("a long chain of groups throws invalid-config, not a RangeError", () => {
		assert.throws(
			() => expandBraces(`${"{a,b}".repeat(50000)}.bpmn`),
			(err: { code?: string }) => err.code === "invalid-config",
		);
	});

	test("a long chain of single-option groups does not overflow the stack", () => {
		const glob = `${"{a}".repeat(50000)}.bpmn`;
		assert.deepStrictEqual(expandBraces(glob), [glob]);
	});

	test("a single group with more options than the bound throws invalid-config", () => {
		const options = Array.from(
			{ length: MAX_BRACE_ALTERNATIVES + 1 },
			(_, i) => `f${i}`,
		);
		assert.throws(
			() => expandBraces(`{${options.join(",")}}.bpmn`),
			(err: { code?: string; message?: string }) =>
				err.code === "invalid-config" &&
				/brace alternatives/.test(err.message ?? ""),
		);
	});

	test("a single group with exactly the bound of options expands", () => {
		const options = Array.from(
			{ length: MAX_BRACE_ALTERNATIVES },
			(_, i) => `f${i}`,
		);
		assert.strictEqual(
			expandBraces(`{${options.join(",")}}.bpmn`).length,
			MAX_BRACE_ALTERNATIVES,
		);
	});

	test("a numeric range is passed through unexpanded", () => {
		for (const glob of ["v{1..3}.bpmn", "{1..100000}/*.bpmn"]) {
			assert.deepStrictEqual(expandBraces(glob), [glob]);
		}
	});

	test("numeric ranges don't count toward the bound", () => {
		const glob = `{1..9}${"{a,b}".repeat(10)}.bpmn`;
		const out = expandBraces(glob);
		assert.strictEqual(out.length, MAX_BRACE_ALTERNATIVES);
		assert.ok(out.every((g) => g.startsWith("{1..9}")));
	});
});
