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
});
