/**
 * Folder pruning for brace groups holding a bracket class with a `,`,
 * `{` or `}`.
 *
 * The native matcher expands brace groups without regard to classes, so
 * `{x,[a,b]}` selects `x`, `[a` and `b]`. Pruning mirrors that expansion
 * exactly instead of widening such a group to any folder: it walks every
 * folder selection can use and no other, so an excluded or unreadable
 * folder outside the pattern's reach is never entered.
 */

import assert from "node:assert";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	compileDeployResources,
	nativeBraceExpand,
	resolveDeployResources,
} from "../../src/utils/index.ts";

/** A deterministic pseudo-random generator (mulberry32). */
function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("nativeBraceExpand", () => {
	test("splits groups on class members as the matcher does", () => {
		assert.deepStrictEqual(nativeBraceExpand("{x,[a,b]}"), ["x", "[a", "b]"]);
		assert.deepStrictEqual(nativeBraceExpand("[{a,b}-~]"), ["[a-~]", "[b-~]"]);
		// The `{` in the class leaves the outer group unbalanced: literal.
		assert.deepStrictEqual(nativeBraceExpand("{x,[a{]}"), ["{x,[a{]}"]);
		assert.deepStrictEqual(nativeBraceExpand("{a,b}/{1..3}"), [
			"a/{1..3}",
			"b/{1..3}",
		]);
		assert.deepStrictEqual(nativeBraceExpand(`$${"{"}a,b}`), [`$${"{"}a,b}`]);
		// `matchesGlob` reads `\` as a separator, so it escapes nothing.
		assert.deepStrictEqual(nativeBraceExpand("a\\{b,c}"), ["a/b", "a/c"]);
	});

	test("selects what path.matchesGlob selects", () => {
		// `matchesGlob` on an alternative expands it again, so only
		// alternatives that expand to themselves are compared one by one.
		const alphabet = [
			"{",
			"}",
			",",
			"[",
			"]",
			"a",
			"b",
			"x",
			"-",
			"/",
			"$",
			".",
			"{}",
			"*",
		];
		const names = [
			"a",
			"b",
			"x",
			"{",
			"}",
			",",
			"[",
			"]",
			"-",
			"a/b",
			"x/a",
			"[a",
			"b]",
			"{x",
			"a}",
			"[a{]",
			"a,b",
			"$",
			"}}",
		];
		const next = random(1566);
		let compared = 0;
		for (let n = 0; n < 5000; n++) {
			let glob = "";
			const length = 2 + Math.floor(next() * 9);
			for (let i = 0; i < length; i++) {
				glob += alphabet[Math.floor(next() * alphabet.length)];
			}
			const alternatives = nativeBraceExpand(glob);
			const stable = alternatives.every((alt) => {
				const again = nativeBraceExpand(alt);
				return again.length === 1 && again[0] === alt;
			});
			if (!stable) continue;
			compared++;
			for (const name of [...names, ...alternatives]) {
				assert.strictEqual(
					alternatives.some((alt) => matchesGlob(name, alt)),
					matchesGlob(name, glob),
					`${JSON.stringify(glob)} on ${JSON.stringify(name)} (${JSON.stringify(alternatives)})`,
				);
			}
		}
		assert.ok(compared > 4000, `compared only ${compared} globs`);
	});
});

describe("deployResources: brace groups with ambiguous classes prune precisely", () => {
	const folders = [
		"resources",
		"resources/x",
		"resources/[a",
		"resources/b]",
		"resources/a",
		"resources/b",
		"resources/]",
		"resources/,",
		"resources/{",
		"resources/}",
		"resources/.hidden",
		"resources/other",
		"resources/other/deep",
		"vendor",
		"x",
		"a",
		"[a",
		"b]",
		"{x,[a{]}",
		"{x,[a}]}",
		"{x",
		"{",
		"}",
		"]}",
		",",
		"-",
		".git",
	];

	for (const pattern of [
		"resources/{x,[a,b]}/main.bpmn",
		"resources/[{}]/main.bpmn",
		"{x,[a{]}/main.bpmn",
		"{x,[a}]}/main.bpmn",
		"[{]x/main.bpmn",
		"[{a,b}-\\~]/main.bpmn",
		"{other,[{a,b}-\\~]}/main.bpmn",
		"{other,[a,b\\-]}/main.bpmn",
		"{other,[\\+-0]}/main.bpmn",
		"{other,[a\\,b]}/main.bpmn",
		"{x,[a,b]}/**/main.bpmn",
		"resources/{x/[a,b],y}/main.bpmn",
		"resources/[{]a,b[}]/main.bpmn",
		"[{],[}]/main.bpmn",
	]) {
		test(`${pattern}: a folder is walked exactly when it could hold a selected file`, () => {
			const selector = compileDeployResources([pattern]);
			for (const folder of folders) {
				// Selection is the reference: could some file below `folder`
				// (the names here, one or two levels down) be selected?
				const below = [
					`${folder}/main.bpmn`,
					...folders
						.filter((f) => !f.includes("/"))
						.flatMap((name) => [
							`${folder}/${name}/main.bpmn`,
							`${folder}/${name}/x/main.bpmn`,
						]),
				];
				const selected = below.some((f) => selector.selects(f));
				if (selected) {
					assert.ok(selector.couldSelectUnder(folder), `prunes ${folder}`);
					assert.ok(
						selector.provablySelectsUnder(folder),
						`does not provably reach ${folder}`,
					);
				}
			}
		});
	}

	test("a class with a comma reaches only the folders its alternatives name", () => {
		// Selection reads the class as git does (`,` is a member), so the
		// folders `[a` and `b]` the bare matcher would split it into are not
		// reached, nor any other.
		const selector = compileDeployResources(["resources/{x,[a,b]}/main.bpmn"]);
		for (const folder of ["resources/x", "resources/a", "resources/,"]) {
			assert.ok(selector.couldSelectUnder(folder), folder);
		}
		for (const folder of [
			"resources/[a",
			"resources/b]",
			"resources/other",
			"resources/.hidden",
			"vendor",
			".git",
		]) {
			assert.ok(!selector.couldSelectUnder(folder), folder);
		}
	});

	test("a class with a brace reaches only the folders it matches", () => {
		const selector = compileDeployResources(["resources/[{}]/main.bpmn"]);
		assert.ok(selector.couldSelectUnder("resources/{"));
		assert.ok(selector.couldSelectUnder("resources/}"));
		for (const folder of ["resources/x", "resources/other", "vendor"]) {
			assert.ok(!selector.couldSelectUnder(folder), folder);
		}
	});

	test("a range group never prunes a folder selection uses", () => {
		for (const [pattern, file] of [
			["resources/{Z..a}/[{}]/main.bpmn", "resources/{/main.bpmn"],
			["resources/[{}]/{1..3}/main.bpmn", "resources/{/{1..3}/main.bpmn"],
		]) {
			const selector = compileDeployResources([pattern]);
			if (!selector.selects(file)) continue;
			const parts = file.split("/").slice(0, -1);
			for (let i = 1; i <= parts.length; i++) {
				const folder = parts.slice(0, i).join("/");
				assert.ok(selector.couldSelectUnder(folder), `${pattern}: ${folder}`);
				assert.ok(
					selector.provablySelectsUnder(folder),
					`${pattern}: ${folder}`,
				);
			}
		}
	});

	test("a range group keeps the fixed prefix before it", () => {
		const selector = compileDeployResources([
			"**/*.bpmn",
			"!vendor/",
			"resources/{1..3}/[{}]/main.bpmn",
		]);
		assert.ok(selector.couldSelectUnder("resources/2"));
		assert.ok(selector.provablySelectsUnder("resources"));
		assert.ok(selector.excludesFolder("vendor"));
		const alone = compileDeployResources(["resources/{1..3}/[{}]/main.bpmn"]);
		for (const folder of ["vendor", ".git", "other"]) {
			assert.ok(!alone.couldSelectUnder(folder), folder);
			assert.ok(!alone.provablySelectsUnder(folder), folder);
		}
	});

	test("a range group reaches hidden folders the pattern names", () => {
		const selector = compileDeployResources([
			"resources/{1..3}/[{}]/.hidden/main.bpmn",
		]);
		const file = "resources/1/{/.hidden/main.bpmn";
		assert.ok(selector.selects(file));
		for (const folder of [
			"resources/1",
			"resources/1/{",
			"resources/1/{/.hidden",
		]) {
			assert.ok(selector.couldSelectUnder(folder), folder);
			assert.ok(selector.provablySelectsUnder(folder), folder);
		}
		assert.ok(!selector.couldSelectUnder(".git"));
	});

	test("braces across two classes split as the matcher splits them", () => {
		// The matcher reads `[{]a,b[}]` as the group `{]a,b[}`: the classes
		// `[]a]` and `[b[]`.
		const selector = compileDeployResources(["resources/[{]a,b[}]/main.bpmn"]);
		assert.ok(selector.selects("resources/a/main.bpmn"));
		assert.ok(selector.selects("resources/b/main.bpmn"));
		for (const folder of ["resources/a", "resources/b", "resources/]"]) {
			assert.ok(selector.couldSelectUnder(folder), folder);
		}
		for (const folder of ["resources/{", "resources/other", "vendor"]) {
			assert.ok(!selector.couldSelectUnder(folder), folder);
		}
	});

	test("an exclusion still prunes a folder the group cannot reach", () => {
		for (const pattern of [
			"resources/{x,[a,b]}/main.bpmn",
			"resources/[{}]/main.bpmn",
			"{x,[a}]}/main.bpmn",
		]) {
			const selector = compileDeployResources([
				"**/*.bpmn",
				"!resources/other/",
				"!vendor/",
				pattern,
			]);
			assert.ok(selector.excludesFolder("resources/other"), pattern);
			assert.ok(selector.excludesFolder("vendor"), pattern);
		}
	});
});

const FILES = [
	"resources/x/main.bpmn",
	"resources/a/main.bpmn",
	"resources/b]/main.bpmn",
	"resources/{/main.bpmn",
	"x/main.bpmn",
	"{x,a}/main.bpmn",
	"{x/main.bpmn",
	"a/main.bpmn",
];

// chmod does not deny root, and Windows ignores POSIX modes.
const skip =
	process.platform === "win32" || process.getuid?.() === 0
		? "needs POSIX permissions as a non-root user"
		: false;

describe("deployResources: unreadable folders outside an ambiguous group", {
	skip,
}, () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-deploy-brace-class-"));
		for (const file of FILES) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), "<a/>");
		}
		mkdirSync(join(root, "resources/locked"), { recursive: true });
		mkdirSync(join(root, "locked"), { recursive: true });
		chmodSync(join(root, "resources/locked"), 0o000);
		chmodSync(join(root, "locked"), 0o000);
	});

	afterEach(() => {
		chmodSync(join(root, "resources/locked"), 0o755);
		chmodSync(join(root, "locked"), 0o755);
		rmSync(root, { recursive: true, force: true });
	});

	for (const pattern of [
		"resources/{x,[a,b]}/main.bpmn",
		"resources/[{}]/main.bpmn",
		"{x,[a{]}/main.bpmn",
		"{x,[a}]}/main.bpmn",
		"[{]x/main.bpmn",
		"[{a,b}-\\~]/main.bpmn",
	]) {
		test(`${pattern} never enters an unreadable folder it cannot reach`, async () => {
			const selector = compileDeployResources([pattern]);
			assert.ok(!selector.couldSelectUnder("locked"));
			assert.ok(!selector.couldSelectUnder("resources/locked"));
			const expected = FILES.filter((f) => selector.selects(f)).sort();
			const warnings: string[] = [];
			const files = await resolveDeployResources(root, [pattern], {
				onWarning: (message) => warnings.push(message),
			}).catch((error: unknown) => {
				// A pattern selecting nothing here fails as an empty selection,
				// not on the unreadable folder.
				assert.match(String(error), /No deployable files/);
				return [];
			});
			assert.deepStrictEqual([...files].sort(), expected);
			assert.deepStrictEqual(warnings, []);
		});
	}
});

describe("deployResources: brace alternatives the matcher collapses or can't prove", () => {
	test("a `..` spelled by a brace alternative is collapsed, not pruned", () => {
		const pattern = "[{}]/resources/{.,}./inner/main.bpmn";
		const selector = compileDeployResources([pattern]);
		assert.ok(selector.selects("{/inner/main.bpmn"));
		assert.ok(selector.couldSelectUnder("{"));
		assert.ok(selector.couldSelectUnder("{/inner"));
	});

	test("an assumed segment match keeps traversal but proves nothing", () => {
		const pattern = "resources/[-{{},a,b}]a,b}/main.bpmn";
		const selector = compileDeployResources([pattern]);
		assert.ok(!selector.selects("resources/locked/main.bpmn"));
		assert.ok(selector.couldSelectUnder("resources/locked"));
		assert.ok(!selector.provablySelectsUnder("resources/locked"));
	});
});

describe("deployResources: unreadable folder reached only via an unbalanced brace segment", () => {
	let root: string;
	const pattern = "resources/[-{{},a,b}]a,b}/main.bpmn";
	const isRoot = process.getuid?.() === 0;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-brace-unbalanced-"));
		mkdirSync(join(root, "resources/locked"), { recursive: true });
		writeFileSync(join(root, "resources/locked/main.bpmn"), "<x/>");
		mkdirSync(join(root, "resources/ok"), { recursive: true });
		writeFileSync(join(root, "resources/ok/main.bpmn"), "<x/>");
		chmodSync(join(root, "resources/locked"), 0o000);
	});

	afterEach(() => {
		chmodSync(join(root, "resources/locked"), 0o755);
		rmSync(root, { recursive: true, force: true });
	});

	test("skips the unreadable sibling with a warning instead of failing", {
		skip: process.platform === "win32" || isRoot,
	}, async () => {
		const selector = compileDeployResources([pattern]);
		// The uncertain segment keeps traversal, but proves nothing.
		assert.ok(selector.couldSelectUnder("resources/locked"));
		assert.ok(!selector.provablySelectsUnder("resources/locked"));
		const warnings: string[] = [];
		// A second pattern selects a file, so the selection isn't empty.
		const files = await resolveDeployResources(
			root,
			[pattern, "resources/ok/main.bpmn"],
			{
				onWarning: (message) => warnings.push(message),
			},
		);
		assert.deepStrictEqual(
			files
				.map((f) => f.replace(/\\/g, "/"))
				.filter((f) => f.includes("locked")),
			[],
		);
		assert.ok(
			files.some((f) =>
				f.replace(/\\/g, "/").endsWith("resources/ok/main.bpmn"),
			),
		);
		assert.strictEqual(warnings.length, 1);
		assert.match(warnings[0], /Skipping .*locked: it cannot be read/);
	});
});
