/**
 * Skip-count ratchet: every `{ skip }` / `{ todo }` option and
 * `.skip(` / `.todo(` call in a test file must be on the committed allow-list
 * `tests/unit/skip-sites.json`, which can only shrink.
 *
 *   1. A file not on the list must have no skip sites.
 *   2. A listed file must have exactly its listed count: adding a skip fails,
 *      and removing one fails until the entry is lowered (or dropped at zero).
 *
 * Modelled on `no-plugin-ignore-boundary.test.ts`. A genuinely needed new skip
 * (e.g. a platform the behaviour does not exist on) is added to the list in
 * the same PR, where review sees it.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { countSkipSites, scanSkipSites } from "../utils/skip-sites.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ALLOWED: Record<string, number> = JSON.parse(
	readFileSync(join(ROOT, "tests", "unit", "skip-sites.json"), "utf8"),
);

describe("skip-count ratchet", () => {
	const counts = scanSkipSites(ROOT);

	test("counts options and calls, not comments", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test("a", { skip: true }, () => {});',
					'test.skip("b", () => {});',
					"t.todo('c'); describe(\"d\", { todo: 'x' });",
					"// test.skip in a comment",
					"/** { skip: true } in JSDoc */",
					"const skipped = 1;",
				].join("\n"),
			),
			4,
		);
	});

	test("counts getter and method options", () => {
		assert.strictEqual(
			countSkipSites('test("x", { get skip() { return true } }, () => {});'),
			1,
		);
		assert.strictEqual(
			countSkipSites('test("x", { get todo() { return true } }, () => {});'),
			1,
		);
		assert.strictEqual(
			countSkipSites('test("x", { skip() { return true } }, () => {});'),
			1,
		);
		assert.strictEqual(
			countSkipSites('test("x", { "todo"() { return true } }, () => {});'),
			1,
		);
	});

	test("counts shorthand options", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test("a", { skip }, () => {});',
					'describe("b", { timeout: 5, todo }, () => {});',
					'test("c", { skip, timeout: 5 }, () => {});',
				].join("\n"),
			),
			3,
		);
	});

	test("ignores strings, templates, regexes and block comments", () => {
		assert.strictEqual(
			countSkipSites(
				[
					"const a = 'test.skip(\"x\")';",
					'const b = "{ skip: true }";',
					`const c = \`t.todo( \${'{ todo }'} { skip } \`;`,
					"const d = /\\.skip\\(/;",
					'/* test.skip("y")',
					"   { todo: true } */",
					`const e = \`\${it("z", { skip: true })}\`;`,
				].join("\n"),
			),
			1,
		);
	});

	test("counts quoted option names, not quoted values", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test("a", { "skip": true }, () => {});',
					"it('b', { 'todo': 'later' });",
					'test("c", { skip: false, name: "skip" });',
					'const list = ["skip", "todo"];',
					'test("d", () => { const mode = disabled ? "skip" : "run"; });',
					"test('e', () => { const m = a ? b : 'todo' ; });",
				].join("\n"),
			),
			3,
		);
	});

	test("ignores ternary values and regex literals after return", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test("a", () => { const label = condition ? "skip" : "run"; });',
					"test('b', () => { const label = condition ? skip : run; });",
					"test('c', () => { return /skip:\\s*true/.test(value); });",
				].join("\n"),
			),
			0,
		);
	});

	test("ignores skip options passed straight to listed production helpers", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { createLineForwarder } from "../../default-plugins/setup/helpers.ts";',
					'import { createLineForwarder as forward } from "./../../default-plugins/setup/helpers.ts";',
					"const a = createLineForwarder({ write, skip: isProgressLine });",
					"forward((({ write, skip })));",
				].join("\n"),
			),
			0,
		);
	});

	test("counts skip options passed to unlisted production and built-in imports", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { filterOutput } from "../../src/utils/index.ts";',
					'import { withTenantDefault } from "../../src/services/operations.ts";',
					'import * as setup from "../../default-plugins/setup/helpers.ts";',
					'import util, { format } from "node:util";',
					'import { deserialize, serialize } from "node:v8";',
					'import { test } from "node:test";',
					"const lines = filterOutput(out, { skip: isProgressLine });",
					'test("a", withTenantDefault("op", { skip: true }, undefined), fn);',
					'test("b", util._extend({}, { skip: true }), fn);',
					'test("c", deserialize(serialize({ skip: true })), fn);',
					"setup.createLineForwarder({ write, skip });",
					"format({ todo: 1 });",
				].join("\n"),
			),
			6,
		);
	});

	test("trusts a listed helper only from its own module", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { createLineForwarder } from "../default-plugins/setup/helpers.ts";',
					"createLineForwarder({ write, skip });",
				].join("\n"),
				"tests/unit/x.test.ts",
			),
			1,
		);
		assert.strictEqual(
			countSkipSites(
				[
					'import { createLineForwarder } from "../default-plugins/setup/helpers.ts";',
					"createLineForwarder({ write, skip });",
				].join("\n"),
				"tests/x.test.ts",
			),
			0,
		);
	});

	test("counts every other skip option, wherever it goes", () => {
		assert.strictEqual(
			countSkipSites(
				[
					"const lines = filterOutput(out, { skip: isProgressLine });",
					"helper({ todo });",
					't.test("x", { skip: true });',
					'describe("y", { timeout: 5, nested: { a: 1 }, skip }, () => {});',
					"const posixOnly = { skip: isWin };",
					'test("z", { ...(reason && { skip: reason }) }, () => {});',
					'test("a", Object.assign({}, { skip: true }), () => {});',
					'it("b", merge(base, wrap({ todo: true })), () => {});',
					"function opts() { return { skip: isWin }; }",
				].join("\n"),
			),
			9,
		);
	});

	test("counts options for runner imports, aliases and wrappers", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import nodeTest from "node:test";',
					'import * as runner from "node:test";',
					'import { test as t2 } from "test";',
					'import { wrap } from "../utils/wrap.ts";',
					'import { vi } from "some-runner";',
					'nodeTest("a", { skip: true }, () => {});',
					'runner.test("b", { todo: true }, () => {});',
					't2("c", { skip: 1 }, () => {});',
					'wrap("d", { skip: 1 }, () => {});',
					'vi("e", { skip: 1 }, () => {});',
					"const run = nodeTest;",
					'run("f", { skip: true }, () => {});',
					"function ltest(name, options, fn) { nodeTest(name, options, fn); }",
					'ltest("g", { todo: true }, () => {});',
				].join("\n"),
			),
			7,
		);
	});

	test("does not trust production imports that are reassigned or shadowed", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { test as nodeTest } from "node:test";',
					'import { createLineForwarder as helper, createLineForwarder as other } from "../../default-plugins/setup/helpers.ts";',
					"let a = helper;",
					"a = nodeTest;",
					'a("x", { skip: true });',
					"helper = nodeTest;",
					'helper("y", { skip: true });',
					"function f(other) { other({ todo: true }); }",
					"{ const other = nodeTest; other({ skip: 1 }); }",
				].join("\n"),
			),
			4,
		);
	});

	test("does not trust a helper name shadowed by a loop or catch binding", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { createLineForwarder as forward } from "../../default-plugins/setup/helpers.ts";',
					'for (const forward of [test]) { forward("x", { skip: true }, fn); }',
					'for (let forward = test; ; ) { forward("y", { todo: true }, fn); }',
					'for (const forward in runners) { forward("z", { skip: true }, fn); }',
					'try {} catch (forward) { forward("w", { skip: true }, fn); }',
				].join("\n"),
			),
			4,
		);
	});

	test("counts computed keys and members named by string constants", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'const option = "skip";',
					"const mode = `todo`;",
					'const other = "timeout";',
					'test("a", { [option]: true }, fn);',
					'test("b", { [mode]: true }, fn);',
					'test[option]("c", fn);',
					'test("d", { [other]: 5 }, fn);',
				].join("\n"),
			),
			3,
		);
	});

	test("counts skip options passed to runner modifiers", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test.only("a", { skip: true }, () => {});',
					'it.only("b", { todo: true }, () => {});',
					'describe.only("c", { skip }, () => {});',
					'suite . only("d", { skip: 1 }, () => {});',
				].join("\n"),
			),
			4,
		);
	});

	test("counts skip and todo calls using literal element access", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test["skip"]("a", () => {});',
					"t['todo']('b');",
					'test[`skip`]("c", () => {});',
					'test["only"]("d", { skip: true }, () => {});',
				].join("\n"),
			),
			4,
		);
	});

	test("counts skip and todo members called through wrappers or aliases", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'(test.skip)("a", fn);',
					'test.skip!("b", fn);',
					'(test.todo as typeof test)("c", fn);',
					'test.skip.call(null, "d", fn);',
					'test["todo"].apply(null, ["e", fn]);',
					"const s = test.skip;",
					's("f", fn);',
					"const { skip: s2 } = test;",
					'const { ["todo"]: t2 } = describe;',
				].join("\n"),
			),
			8,
		);
	});

	test("counts skips through aliased runner imports, not in regexes or strings (#1435)", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { test as t, describe as d } from "node:test";',
					'import { it as check } from "node:test";',
					't.skip("a", fn);',
					'd.todo("b");',
					't("c", { skip: true }, fn);',
					'check["skip"]("d", fn);',
					"const r = /\\.skip\\(/;",
					'const s = "t.skip(";',
					'const re = new RegExp("\\\\.todo");',
					't("e", () => { assert.match(out, /test\\.skip|\\{ todo: true \\}/); });',
				].join("\n"),
			),
			4,
		);
	});

	test("counts named imports and re-exports of skip and todo", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { skip, todo as later } from "node:test";',
					'import test, { "skip" as s } from "node:test";',
					'export { todo } from "node:test";',
					'import { type skip as SkipType } from "./types.ts";',
					'import type { todo as TodoType } from "./types.ts";',
					'skip("a", fn); later("b"); s("c", fn);',
				].join("\n"),
			),
			4,
		);
	});

	test("counts a skip option whose value reads a skip member once", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { createLineForwarder } from "../../default-plugins/setup/helpers.ts";',
					'test("a", { skip: scenario.skip }, fn);',
					'test("b", { todo: (scenario["todo"]) }, fn);',
					"createLineForwarder({ skip: test.skip });",
				].join("\n"),
				"tests/unit/x.test.ts",
			),
			3,
		);
	});

	test("counts trusted helper options when its result flows into another call", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { createLineForwarder } from "../../default-plugins/setup/helpers.ts";',
					'test("direct", createLineForwarder({ skip: isProgressLine }), fn);',
					'test("wrapped", (((createLineForwarder({ skip: isProgressLine })))), fn);',
					"const options = createLineForwarder({ skip: isProgressLine });",
					'test("aliased", options, fn);',
					"let assigned;",
					"assigned = createLineForwarder({ skip: isProgressLine });",
					'test("assigned", assigned, fn);',
					"function getOptions() { return createLineForwarder({ skip: isProgressLine }); }",
					'test("returned", getOptions(), fn);',
				].join("\n"),
			),
			5,
		);
	});

	test("counts parenthesized computed skip/todo keys and member access", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test("a", { [("skip")]: true }, fn);',
					'test("b", { [(("todo"))]: true }, fn);',
					'test[("skip")]("c", fn);',
					'it[(("todo") as string)]("d", fn);',
				].join("\n"),
			),
			4,
		);
	});

	test("no skip sites outside the allow-list", () => {
		const offenders = Object.keys(counts)
			.filter((file) => !(file in ALLOWED))
			.map((file) => `${file}: ${counts[file]}`);
		assert.deepStrictEqual(
			offenders,
			[],
			"New skip sites in files not on tests/unit/skip-sites.json. Make the test run, " +
				`or add the file to the allow-list with a reason in review:\n  ${offenders.join("\n  ")}`,
		);
	});

	test("no file exceeds its allowed count", () => {
		const over = Object.entries(counts)
			.filter(([file, n]) => file in ALLOWED && n > ALLOWED[file])
			.map(([file, n]) => `${file}: ${n} > allowed ${ALLOWED[file]}`);
		assert.deepStrictEqual(
			over,
			[],
			`These files added skip sites:\n  ${over.join("\n  ")}`,
		);
	});

	test("the allow-list has no stale entries (ratchet only tightens)", () => {
		const stale = Object.entries(ALLOWED)
			.filter(([file, n]) => (counts[file] ?? 0) < n)
			.map(([file, n]) => `${file}: listed ${n}, found ${counts[file] ?? 0}`);
		assert.deepStrictEqual(
			stale,
			[],
			"Skip sites were removed: lower (or drop) these entries in " +
				`tests/unit/skip-sites.json:\n  ${stale.join("\n  ")}`,
		);
	});
});
