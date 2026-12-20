/**
 * Nested brackets and POSIX classes in `.c8ignore` and `deployResources`
 * patterns are read as git's `wildmatch` reads them: `[:name:]` is a class
 * only when it ends in `:]` and names a class git knows (an unknown one makes
 * the pattern match nothing), and `[.x.]` / `[=x=]` are plain members, not
 * collating symbols or equivalence classes.
 * Every verdict is checked against `git check-ignore` on the same pattern.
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
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { resolveDeployResources } from "../../src/utils/index.ts";
import { DeployResourcesError } from "../../src/utils/shared/camunda-json.ts";
import { loadIgnoreRules } from "../../src/utils/shared/ignore.ts";

let workDir: string;
let n = 0;

before(() => {
	workDir = mkdtempSync(join(tmpdir(), "c8ctl-nested-posix-"));
});
after(() => {
	rmSync(workDir, { recursive: true, force: true });
});

const win = process.platform === "win32";

// Files sit in `d/`: git reads a path starting with `:` as pathspec magic.
const FILES = [
	"a.bpmn",
	"[a.bpmn",
	".a.bpmn",
	"{a.bpmn",
	"=a.bpmn",
	"-a.bpmn",
	"]a.bpmn",
	"Aa.bpmn",
	"1a.bpmn",
	"xa.bpmn",
	".]a.bpmn",
	"[]a.bpmn",
	"{]a.bpmn",
	"=]a.bpmn",
	"-]a.bpmn",
	"b]a.bpmn",
	// Not valid file names on Windows.
	...(win ? [] : [":]a.bpmn", "\\a.bpmn"]),
	"[a=]a.bpmn",
	"=a=]a.bpmn",
	"[a.]a.bpmn",
].map((f) => `d/${f}`);

const PATTERNS = [
	// From the issue.
	"[[.{.]]a.bpmn",
	"[[={=]]a.bpmn",
	"[[:alpha:]]a.bpmn",
	// POSIX classes.
	"[![:alpha:]]a.bpmn",
	"[[:alpha:][:digit:]]a.bpmn",
	"[a[:digit:]]a.bpmn",
	"[[:alpha:]-z]a.bpmn",
	"[[:alpha:]\\-]a.bpmn",
	"[[:punct:]]a.bpmn",
	"[![:punct:]]a.bpmn",
	"[[:upper:]]a.bpmn",
	"[![:alnum:]\\-]a.bpmn",
	// Not a class: no `:]`, or an unknown name.
	"[[:alpha]]a.bpmn",
	"[[:]a.bpmn",
	"[[:a:]]a.bpmn",
	"[[:bogus:]]a.bpmn",
	"[x[:bogus:]]a.bpmn",
	// Collating symbols and equivalence classes are plain members in git.
	"[[.a.]]a.bpmn",
	"[[=a=]]a.bpmn",
	"[[.-.]]a.bpmn",
	"[[.\\-.]]a.bpmn",
	"[[=\\-=]]a.bpmn",
	"[\\[.{.]]a.bpmn",
	"[\\[=a=]]a.bpmn",
	"[[.]a.bpmn",
	"[[=]a.bpmn",
	"[x[.]a.bpmn",
	"[[=]a=]a.bpmn",
	"[[.]a.]a.bpmn",
	"[a[.b.]]a.bpmn",
	"[[.a.][:alpha:]]a.bpmn",
	// A `[` ending a range is a member, never the start of a class.
	"[A-[:bogus:]]a.bpmn",
	"[A-[:alpha:]]a.bpmn",
	"[!A-[:bogus:]]a.bpmn",
	// An escaped backslash beside a class; a reversed range keeps its start.
	"[[:punct:]\\\\]a.bpmn",
	"[!a[:punct:]\\\\]a.bpmn",
	"[z-a[:digit:]]a.bpmn",
	"[x-a]a.bpmn",
];

function project(pattern: string): string {
	const root = join(workDir, `p${n++}`);
	// No templates: a template's info/exclude would add rules of its own.
	execFileSync("git", ["init", "-q", "--template=", root]);
	writeFileSync(join(root, ".gitignore"), `${pattern}\n`);
	writeFileSync(join(root, ".c8ignore"), `${pattern}\n`);
	mkdirSync(join(root, "d"));
	for (const f of FILES) writeFileSync(join(root, f), "<definitions/>");
	return root;
}

/** Which FILES `git check-ignore` matches with `pattern` as the only rule. */
function gitMatches(root: string): string[] {
	// The developer's global excludes must not change the expected result.
	const result = spawnSync(
		"git",
		[
			"-c",
			`core.excludesFile=${join(root, "no-excludes")}`,
			"check-ignore",
			"-z",
			"--no-index",
			"--stdin",
		],
		{ cwd: root, encoding: "utf8", input: FILES.join("\0") },
	);
	// 0: some paths match, 1: none does; anything else is a git failure.
	assert.ok(
		result.status === 0 || result.status === 1,
		`git check-ignore failed (${result.status}): ${result.stderr}`,
	);
	return result.stdout.split("\0").filter(Boolean).sort();
}

const isDotName = (f: string): boolean =>
	f.split("/").some((s) => s.startsWith("."));

describe(".c8ignore: nested brackets and POSIX classes match git check-ignore", () => {
	for (const pattern of PATTERNS) {
		test(pattern, () => {
			const root = project(pattern);
			const ig = loadIgnoreRules(root);
			const ours = FILES.filter((f) => ig.ignores(f)).sort();
			assert.deepStrictEqual(ours, gitMatches(root));
		});
	}
});

describe("deployResources: nested brackets and POSIX classes select like git", () => {
	for (const pattern of PATTERNS) {
		test(pattern, async () => {
			const root = project(pattern);
			// deployResources wildcards and classes never select a dot-prefixed
			// name (by design); every other file is selected as git matches it.
			const expected = gitMatches(root).filter((f) => !isDotName(f));
			let got: string[];
			try {
				got = (await resolveDeployResources(root, [`**/${pattern}`])).sort();
			} catch (error) {
				// Selecting nothing is an `empty-selection` error; git matching
				// nothing agrees. Any other failure fails the test.
				if (!(error instanceof DeployResourcesError)) throw error;
				if (error.code !== "empty-selection") throw error;
				assert.deepStrictEqual(expected, []);
				return;
			}
			assert.deepStrictEqual(got, expected);
		});
	}
});

describe("deployResources: POSIX classes inside brace groups and unknown classes", () => {
	async function select(files: string[], pattern: string): Promise<string[]> {
		const root = join(workDir, `p${n++}`);
		for (const f of files) {
			mkdirSync(join(root, f, ".."), { recursive: true });
			writeFileSync(join(root, f), "<definitions/>");
		}
		try {
			return (await resolveDeployResources(root, [pattern])).sort();
		} catch (error) {
			if (error instanceof DeployResourcesError) {
				if (error.code === "empty-selection") return [];
			}
			throw error;
		}
	}

	// `[:graph:]` and `[:punct:]` hold a `,`, which must not split the group.
	for (const cls of ["[[:graph:]]", "[[:punct:]]", "[![:alpha:]]"]) {
		test(`{models,${cls}}/main.bpmn`, async () => {
			const got = await select(
				["x/main.bpmn", "=/main.bpmn", "models/main.bpmn", "zz/main.bpmn"],
				`{models,${cls}}/main.bpmn`,
			);
			const one =
				cls === "[[:graph:]]"
					? ["=/main.bpmn", "x/main.bpmn"]
					: ["=/main.bpmn"];
			assert.deepStrictEqual(got, [...one, "models/main.bpmn"].sort());
		});
	}

	test("an unknown class selects nothing, whatever the folder name", async () => {
		// Only Linux filesystems take a U+FFFF name; APFS and NTFS reject it.
		const files =
			process.platform === "linux"
				? ["\uFFFF/x.bpmn", "a/x.bpmn"]
				: ["a/x.bpmn"];
		for (const pattern of [
			"[[:bogus:]]/x.bpmn",
			"**/[[:bogus:]]/x.bpmn",
			"[[:bogus:]]/**",
			"{a,[[:bogus:]]}/x.bpmn",
		]) {
			const got = await select(files, pattern);
			const expected = pattern.startsWith("{") ? ["a/x.bpmn"] : [];
			assert.deepStrictEqual(got, expected, pattern);
		}
	});

	test("a dollar-prefixed brace group is literal", async () => {
		if (win) return;
		const got = await select(
			["$a.bpmn", "$b.bpmn", `\${a,b}.bpmn`],
			`\${a,b}.bpmn`,
		);
		assert.deepStrictEqual(got, [`\${a,b}.bpmn`]);
	});

	test("pruning skips folders no alternative can select", async () => {
		// An unreadable folder is only read when a pattern can reach it.
		if (win || process.getuid?.() === 0) return;
		for (const pattern of [
			"**/[[:bogus:]]/x.bpmn",
			"{models,[[:punct:]]}/main.bpmn",
		]) {
			const root = join(workDir, `p${n++}`);
			mkdirSync(join(root, "vendor"), { recursive: true });
			mkdirSync(join(root, "models"), { recursive: true });
			writeFileSync(join(root, "models", "main.bpmn"), "<definitions/>");
			chmodSync(join(root, "vendor"), 0o000);
			try {
				let got: string[];
				try {
					got = await resolveDeployResources(root, [pattern]);
				} catch (error) {
					if (!(error instanceof DeployResourcesError)) throw error;
					if (error.code !== "empty-selection") throw error;
					got = [];
				}
				const expected = pattern.startsWith("{") ? ["models/main.bpmn"] : [];
				assert.deepStrictEqual(got, expected, pattern);
			} finally {
				chmodSync(join(root, "vendor"), 0o755);
			}
		}
	});
});
