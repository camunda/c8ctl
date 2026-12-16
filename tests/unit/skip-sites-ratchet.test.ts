/**
 * Skip-count ratchet (#668): every `{ skip }` / `{ todo }` option and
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

	test("ignores skip options passed to non-runner calls", () => {
		assert.strictEqual(
			countSkipSites(
				[
					"const lines = filterOutput(out, { skip: isProgressLine });",
					"helper({ todo });",
					't.test("x", { skip: true });',
					'describe("y", { timeout: 5, nested: { a: 1 }, skip }, () => {});',
					"const posixOnly = { skip: isWin };",
					'test("z", { ...(reason && { skip: reason }) }, () => {});',
				].join("\n"),
			),
			4,
		);
	});

	test("counts options passed through test wrapper functions", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'import { test as nodeTest } from "node:test";',
					"function ltest(name, options, fn) { nodeTest(name, options, fn); }",
					"const wrapped = (name, options, fn) => ltest(name, options, fn);",
					'ltest("a", { skip: true }, () => {});',
					'wrapped("b", { todo: true }, () => {});',
				].join("\n"),
			),
			2,
		);
	});

	test("counts skip options composed into runner options by other calls", () => {
		assert.strictEqual(
			countSkipSites(
				[
					'test("a", Object.assign({}, { skip: true }), () => {});',
					'it("b", merge(base, wrap({ todo: true })), () => {});',
					"const opts = Object.assign({}, { skip: isWin });",
					'test("c", opts, () => {});',
					"const inner = merge({ todo });",
					"const outer = { ...inner, timeout: 5 };",
					'describe("d", outer, () => {});',
					"let later;",
					"later = Object.assign({}, { skip: 1 });",
					'test("e", later, () => {});',
					'test("f", cond ? merge({ skip: true }) : {}, () => {});',
					"const lines = filterOutput(out, { skip: isProgressLine });",
					'test("g", () => { assert.ok(lines); helper({ skip: x }); });',
				].join("\n"),
			),
			6,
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
