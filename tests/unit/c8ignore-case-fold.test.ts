/**
 * Negated `.c8ignore` classes keep their exclusions where `path.matchesGlob`
 * folds case (Windows, macOS). Folding is simulated on every platform by
 * lower-casing what reaches `matchesGlob`, so the guard runs everywhere.
 */

import assert from "node:assert";
import nodePath from "node:path";
import { after, before, describe, test } from "node:test";
import {
	matchesGlobDot,
	matchesParsedPattern,
	parsePattern,
} from "../../src/utils/shared/ignore.ts";

const original = nodePath.matchesGlob;

before(() => {
	nodePath.matchesGlob = (path: string, pattern: string) =>
		original(path.toLowerCase(), pattern.toLowerCase());
});
after(() => {
	nodePath.matchesGlob = original;
});

describe("negated classes under case folding", () => {
	const cases: Array<[string, string, boolean]> = [
		["[!a-z]x.bpmn", "ax.bpmn", false],
		["[!a-z]x.bpmn", "1x.bpmn", true],
		["[^a-z]x.bpmn", "zx.bpmn", false],
		["[!A-Z]x.bpmn", "ax.bpmn", false],
		["[![:lower:]]x.bpmn", "bx.bpmn", false],
		["[!a]x.bpmn", ".x.bpmn", true],
		["[!.]x", ".x", false],
		["[!b-y]x", "ax", true],
		["[é]??x", "あx", false],
		["[!é]??x", "あx", true],
		["[é]?x", "éx", true],
		["[!é]?x", "éx", false],
		["é?x", "あ?x", false],
		["?é", "xé", true],
	];
	for (const [pattern, path, expected] of cases) {
		test(`${pattern} ${expected ? "matches" : "does not match"} ${path}`, () => {
			assert.strictEqual(matchesGlobDot(path, pattern), expected);
		});
	}
});

describe("negated classes holding a backslash under case folding", () => {
	const cases: Array<[string, string, boolean]> = [
		["[!a[:punct:]\\\\]a.bpmn", "Aa.bpmn", false],
		["[!a[:punct:]\\\\]a.bpmn", "aa.bpmn", false],
		["[!a[:punct:]\\\\]a.bpmn", "ba.bpmn", true],
		["[!A\\\\]x", "ax", false],
	];
	for (const [pattern, path, expected] of cases) {
		test(`${pattern} ${expected ? "matches" : "does not match"} ${path}`, () => {
			assert.strictEqual(matchesGlobDot(path, pattern), expected);
		});
	}
});

describe("deployResources negated classes holding a backslash under case folding", () => {
	const cases: Array<[string, string, boolean]> = [
		["[!a[:punct:]\\\\]a.bpmn", "Aa.bpmn", false],
		["[!a[:punct:]\\\\]a.bpmn", "ba.bpmn", true],
		["[!a\\\\]x", "Ax", false],
	];
	for (const [pattern, path, expected] of cases) {
		test(`${pattern} ${expected ? "selects" : "does not select"} ${path}`, () => {
			const parsed = parsePattern(pattern);
			assert.ok(parsed);
			assert.strictEqual(matchesParsedPattern(path, parsed), expected);
		});
	}
});
