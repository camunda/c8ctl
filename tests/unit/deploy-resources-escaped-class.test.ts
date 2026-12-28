/**
 * `deployResources` reads escaped bracket-class members (`[a\-z]`) as
 * `.c8ignore` and git do, so a pattern selects the same files whichever reads it.
 * Every selection is checked against `git check-ignore` on the same pattern.
 */

import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
	compileDeployResources,
	resolveDeployResources,
} from "../../src/utils/index.ts";

const FILES = ["ax.bpmn", "-x.bpmn", "zx.bpmn", "mx.bpmn"];
let workDir: string;
let n = 0;

before(() => {
	workDir = mkdtempSync(join(tmpdir(), "c8ctl-escaped-class-"));
});
after(() => {
	rmSync(workDir, { recursive: true, force: true });
});

function project(files: string[]): string {
	const root = join(workDir, `p${n++}`);
	mkdirSync(root, { recursive: true });
	for (const f of files) {
		mkdirSync(dirname(join(root, f)), { recursive: true });
		writeFileSync(join(root, f), "<definitions/>");
	}
	return root;
}

/** Files `git check-ignore` matches with `pattern` as the only rule. */
function gitMatches(pattern: string, files: string[]): string[] {
	const root = project([]);
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, ".gitignore"), `${pattern}\n`);
	// Exit 1 means nothing matched; stdout lists the matched paths.
	const out = spawnSync("git", ["check-ignore", "--no-index", "--", ...files], {
		cwd: root,
		encoding: "utf8",
	}).stdout;
	return out.split("\n").filter(Boolean).sort();
}

const cases = [
	"[a\\-z]x.bpmn",
	"[\\a-\\z]x.bpmn",
	"[!a\\-z]x.bpmn",
	"sub/[a\\-z]x.bpmn",
];

describe("deployResources: escaped bracket-class members match like git", () => {
	for (const pattern of cases) {
		test(`selects with ${pattern}`, async () => {
			const files = pattern.startsWith("sub/")
				? FILES.map((f) => `sub/${f}`)
				: FILES;
			const root = project(files);
			const expected = gitMatches(pattern, files);
			assert.ok(expected.length > 0);
			const got = (await resolveDeployResources(root, [pattern])).sort();
			assert.deepStrictEqual(got, expected);
		});
	}

	test("a deselecting escaped class removes the same files", async () => {
		const root = project(FILES);
		const got = await resolveDeployResources(root, [
			"*.bpmn",
			"![a\\-z]x.bpmn",
		]);
		const removed = gitMatches("[a\\-z]x.bpmn", FILES);
		assert.deepStrictEqual(
			got.sort(),
			FILES.filter((f) => !removed.includes(f)).sort(),
		);
		assert.deepStrictEqual(got, ["mx.bpmn"]);
	});
});

describe("deployResources: escaped classes in directory segments", () => {
	const DIR_FILES = ["ax/m.bpmn", "-x/m.bpmn", "zx/m.bpmn", "mx/m.bpmn"];

	test("selects through a directory class like git", async () => {
		const root = project(DIR_FILES);
		const expected = gitMatches("[a\\-z]x/*.bpmn", DIR_FILES);
		assert.deepStrictEqual(expected, ["-x/m.bpmn", "ax/m.bpmn", "zx/m.bpmn"]);
		const got = (
			await resolveDeployResources(root, ["[a\\-z]x/*.bpmn"])
		).sort();
		assert.deepStrictEqual(got, expected);
	});

	test("deselects through a directory class", async () => {
		const root = project(DIR_FILES);
		const got = (
			await resolveDeployResources(root, ["**/*.bpmn", "![a\\-z]x/"])
		).sort();
		assert.deepStrictEqual(got, ["mx/m.bpmn"]);
	});

	test("braces inside a directory class are members, not alternatives", async () => {
		const files = [",/main.bpmn", "a/main.bpmn", "~/main.bpmn"];
		const root = project(files);
		const got = (
			await resolveDeployResources(root, ["[{a,b}-\\~]/main.bpmn"])
		).sort();
		assert.ok(got.includes(",/main.bpmn"), `got ${got.join(" ")}`);
		assert.deepStrictEqual(got, gitMatches("[{a,b}-\\~]/main.bpmn", files));
	});

	test("a class inside a brace alternative does not prune a selected folder", async () => {
		const pattern = "{other,[{a,b}-\\~]}/main.bpmn";
		const files = [
			"-/main.bpmn",
			",/main.bpmn",
			"a/main.bpmn",
			"other/main.bpmn",
		];
		const selector = compileDeployResources([pattern]);
		const expected = files.filter((f) => selector.selects(f)).sort();
		// The class is one alternative, read as git reads it: `,` and `a`
		// are members, `-` is not (it is outside the range `}-~`).
		assert.deepStrictEqual(expected, [
			",/main.bpmn",
			"a/main.bpmn",
			"other/main.bpmn",
		]);
		for (const f of expected) {
			assert.ok(selector.couldSelectUnder(dirname(f)), `prunes ${f}`);
		}
		const got = (
			await resolveDeployResources(project(files), [pattern])
		).sort();
		assert.deepStrictEqual(got, expected);
	});

	for (const [pattern, files] of [
		[
			"{other,[a,b\\-]}/main.bpmn",
			["b-]/main.bpmn", "-/main.bpmn", "other/main.bpmn"],
		],
		[
			// Normalization turns `[\\+-0]` into a class holding a `,`.
			"{other,[\\+-0]}/main.bpmn",
			[".0-]/main.bpmn", "+/main.bpmn", "other/main.bpmn"],
		],
		[
			"{other,[a\\,b]}/main.bpmn",
			[
				"[a/main.bpmn",
				"b]/main.bpmn",
				",/main.bpmn",
				"a/main.bpmn",
				"other/main.bpmn",
			],
		],
	] as const) {
		test(`pruning keeps every folder ${pattern} selects`, async () => {
			const selector = compileDeployResources([pattern]);
			const expected = files.filter((f) => selector.selects(f)).sort();
			assert.ok(expected.length > 1, `expected ${expected.join(" ")}`);
			for (const f of expected) {
				assert.ok(selector.couldSelectUnder(dirname(f)), `prunes ${f}`);
				assert.ok(
					!compileDeployResources(["**/*.bpmn", "!*/", pattern]).excludesFolder(
						dirname(f),
					),
					`excludes ${f}`,
				);
			}
			const got = (
				await resolveDeployResources(project([...files]), [pattern])
			).sort();
			assert.deepStrictEqual(got, expected);
		});
	}
});

describe("deployResources: brace groups with classes still prune", () => {
	test("a class with a comma in a brace group prunes like selection", () => {
		// Brace groups are expanded before matching, so the class keeps its
		// `,` and the group reaches only the folders it can select.
		const selector = compileDeployResources(["resources/{x,[a,b]}/main.bpmn"]);
		assert.ok(selector.couldSelectUnder("resources/b"));
		assert.ok(selector.couldSelectUnder("resources/,"));
		assert.ok(!selector.couldSelectUnder("resources/b]"));
		assert.ok(!selector.couldSelectUnder("resources/.hidden"));
		assert.ok(!selector.couldSelectUnder(".git"));
		assert.ok(!selector.couldSelectUnder("vendor"));
		assert.ok(
			compileDeployResources([
				"**/*.bpmn",
				"!.git/",
				"resources/{x,[a,b]}/main.bpmn",
			]).excludesFolder(".git"),
		);
	});

	test("a plain class in a brace group prunes precisely", () => {
		const selector = compileDeployResources(["{a,[bc]}/**"]);
		assert.ok(selector.couldSelectUnder("a"));
		assert.ok(selector.couldSelectUnder("c"));
		assert.ok(!selector.couldSelectUnder("vendor"));
		assert.ok(
			compileDeployResources([
				"**/*.bpmn",
				"!vendor/",
				"{a,[bc]}/**",
			]).excludesFolder("vendor"),
		);
	});

	test("a brace inside a class prunes like selection", () => {
		const selector = compileDeployResources(["resources/[{}]/main.bpmn"]);
		assert.ok(selector.couldSelectUnder("resources/{"));
		assert.ok(selector.couldSelectUnder("resources/}"));
		assert.ok(!selector.selects("resources/x/main.bpmn"));
		assert.ok(!selector.couldSelectUnder("resources/x"));
		assert.ok(!selector.couldSelectUnder("vendor"));
		assert.ok(!selector.couldSelectUnder(".git"));
		assert.ok(
			compileDeployResources([
				"**/*.bpmn",
				"!vendor/",
				"resources/[{}]/main.bpmn",
			]).excludesFolder("vendor"),
		);
	});

	test("an unreadable folder outside the fixed prefix is not walked", {
		skip: process.platform === "win32" || process.getuid?.() === 0,
	}, async () => {
		const root = project(["resources/{/main.bpmn", "vendor/a.bpmn"]);
		chmodSync(join(root, "vendor"), 0o000);
		try {
			const got = await resolveDeployResources(root, [
				"resources/[{}]/main.bpmn",
			]);
			assert.deepStrictEqual(got, ["resources/{/main.bpmn"]);
		} finally {
			chmodSync(join(root, "vendor"), 0o755);
		}
	});
});
