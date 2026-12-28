/**
 * A fixed corpus of tricky brace patterns, pinned to the expansion
 * `path.matchesGlob` performs and checked against it on the running Node
 * version (CI runs this file on every supported Node line).
 *
 * The seeded fuzz test in `deploy-resources-brace-class-pruning.test.ts`
 * covers random patterns; this corpus names the cases that matter most:
 * numeric and alphabetic ranges, parent (`..`) and current (`.`)
 * segments, unbalanced groups, empty alternatives and `\` separators.
 * When a Node release changes its bundled matcher, a pinned expansion or
 * a parity check here fails with the pattern that drifted.
 */

import assert from "node:assert";
import { matchesGlob } from "node:path";
import { describe, test } from "node:test";
import {
	compileDeployResources,
	nativeBraceExpand,
} from "../../src/utils/index.ts";

const NODE = process.version;

/** Each pattern and the alternatives the native matcher tries for it. */
const CORPUS: ReadonlyArray<readonly [string, readonly string[]]> = [
	// Ranges stay as written: the matcher expands them per segment.
	["a/{1..3}/b", ["a/{1..3}/b"]],
	["{1..3}", ["{1..3}"]],
	["{a..c}/x", ["{a..c}/x"]],
	["{01..10..3}", ["{01..10..3}"]],
	["{-2..2}", ["{-2..2}"]],
	["{a,b}/{1..2}", ["a/{1..2}", "b/{1..2}"]],
	// A range beside a comma is a plain list, not a range.
	["{a..c,z}", ["a..c", "z"]],
	// Parent and current segments.
	["x/{a,b}/../y", ["x/a/../y", "x/b/../y"]],
	["{..,a}/b", ["../b", "a/b"]],
	["../{a,b}", ["../a", "../b"]],
	["{a,b}/..", ["a/..", "b/.."]],
	["./{a,b}/c", ["./a/c", "./b/c"]],
	// Unbalanced groups.
	["{a", ["{a"]],
	["a}", ["a}"]],
	["{a,b", ["{a,b"]],
	["{a{b,c}", ["{ab", "{ac"]],
	["{a,b}}", ["a}", "b}"]],
	["}{a,b}", ["}a", "}b"]],
	["{}", ["{}"]],
	["{}a,b", ["{}a,b"]],
	["{a}", ["{a}"]],
	["{a}b,c}", ["a}b", "c"]],
	["{{a,b}}", ["{a}", "{b}"]],
	["{a,{b,c}}d", ["ad", "bd", "cd"]],
	["{x,[a{]}", ["{x,[a{]}"]],
	// Empty alternatives.
	["{,a}", ["a"]],
	["{a,}", ["a"]],
	["{,}", []],
	["a{,}b", ["ab", "ab"]],
	// `${...}` is literal; `\` is a separator, not an escape.
	[`$${"{"}a,b}`, [`$${"{"}a,b}`]],
	["\\{a,b}", ["/a", "/b"]],
	["{a\\,b}", ["a/", "b"]],
	// Classes do not protect commas from the expansion.
	["{[a,b]}", ["[a", "b]"]],
	["{a,b}{c,d}", ["ac", "ad", "bc", "bd"]],
];

/** Paths each pattern is matched against, beside its own alternatives. */
const NAMES = [
	"a",
	"b",
	"c",
	"z",
	"ab",
	"ac",
	"ad",
	"bd",
	"cd",
	"1",
	"2",
	"3",
	"a/1",
	"a/2",
	"b/2",
	"a/1/b",
	"a/2/b",
	"a/4/b",
	"a/x",
	"b/x",
	"d/x",
	"01",
	"04",
	"07",
	"10",
	"-2",
	"0",
	"x/a/../y",
	"x/y",
	"../a",
	"../b",
	"a/b",
	"a/..",
	"./a/c",
	"a/c",
	"{a",
	"a}",
	"{a,b",
	"{ab",
	"a}b",
	"{a}",
	"{}",
	"{}a,b",
	"[a",
	"b]",
	"a..c",
	`$${"{"}a,b}`,
	"$a",
];

describe(`brace expansion parity corpus (Node ${NODE})`, () => {
	for (const [pattern, expected] of CORPUS) {
		test(`${JSON.stringify(pattern)} expands as path.matchesGlob does`, () => {
			const alternatives = nativeBraceExpand(pattern);
			assert.deepStrictEqual(alternatives, expected);
			for (const name of [...NAMES, ...alternatives]) {
				assert.strictEqual(
					alternatives.some((alt) => matchesGlob(name, alt)),
					matchesGlob(name, pattern),
					`${JSON.stringify(pattern)} on ${JSON.stringify(name)} (Node ${NODE})`,
				);
			}
		});
	}
});

/**
 * Ranges expand to themselves, so the parity check above compares the
 * matcher with itself. Pin what each range must and must not match.
 */
const RANGE_MATCHES: ReadonlyArray<
	readonly [string, readonly string[], readonly string[]]
> = [
	["{1..3}", ["1", "2", "3"], ["0", "4", "10"]],
	["a/{1..3}/b", ["a/1/b", "a/3/b"], ["a/4/b", "a/0/b"]],
	["{a..c}/x", ["a/x", "b/x", "c/x"], ["d/x", "z/x"]],
	["{01..10..3}", ["01", "04", "07", "10"], ["02", "1", "4", "13"]],
	["{-2..2}", ["-2", "-1", "0", "1", "2"], ["-3", "3"]],
];

describe(`ranges match what they name (Node ${NODE})`, () => {
	for (const [pattern, hits, misses] of RANGE_MATCHES) {
		test(`${pattern} matches its range only`, () => {
			for (const name of hits) {
				assert.ok(matchesGlob(name, pattern), `${pattern} on ${name}`);
			}
			for (const name of misses) {
				assert.ok(!matchesGlob(name, pattern), `${pattern} on ${name}`);
			}
		});
	}

	test("a selector selects range members and rejects the rest", () => {
		const selector = compileDeployResources([
			"{a..c}/main.bpmn",
			"n/{01..10..3}/main.bpmn",
		]);
		for (const f of ["a", "b", "c", "n/01", "n/04", "n/07", "n/10"]) {
			assert.ok(selector.selects(`${f}/main.bpmn`), f);
			assert.ok(selector.couldSelectUnder(f), f);
		}
		for (const f of ["d", "z", "n/02", "n/13"]) {
			assert.strictEqual(selector.selects(`${f}/main.bpmn`), false, f);
		}
	});
});

describe(`range and parent-segment pruning is sound (Node ${NODE})`, () => {
	const folders = [
		"a",
		"a/1",
		"a/2",
		"a/3",
		"a/4",
		"b",
		"b/1",
		"c",
		"x",
		"x/a",
		"x/y",
		"y",
		"z",
		"01",
		"04",
		"10",
	];
	for (const pattern of [
		"a/{1..3}/main.bpmn",
		"{a..c}/main.bpmn",
		"{a,b}/{1..2}/main.bpmn",
		"{01..10..3}/main.bpmn",
		"{a..c,z}/main.bpmn",
		"x/{a,b}/../y/main.bpmn",
		"{a,b}/../x/main.bpmn",
		"{a,x}/**/main.bpmn",
	]) {
		test(`${pattern}: every folder that holds a selected file is walked`, () => {
			const selector = compileDeployResources([pattern]);
			for (const folder of folders) {
				const below = [
					`${folder}/main.bpmn`,
					...folders.map((f) => `${folder}/${f}/main.bpmn`),
				];
				if (below.some((f) => selector.selects(f))) {
					assert.ok(
						selector.couldSelectUnder(folder),
						`prunes ${folder} (Node ${NODE})`,
					);
				}
			}
		});
	}

	test("a range reaches the folders it names", () => {
		const selector = compileDeployResources(["a/{1..3}/main.bpmn"]);
		for (const folder of ["a", "a/1", "a/2", "a/3"]) {
			assert.ok(
				selector.selects(`${folder === "a" ? "a/1" : folder}/main.bpmn`),
			);
			assert.ok(selector.couldSelectUnder(folder), folder);
		}
		assert.strictEqual(selector.selects("a/4/main.bpmn"), false);
	});
});
