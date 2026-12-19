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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { resolveDeployResources } from "../../src/utils/index.ts";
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
];

function project(pattern: string): string {
	const root = join(workDir, `p${n++}`);
	execFileSync("git", ["init", "-q", root]);
	writeFileSync(join(root, ".gitignore"), `${pattern}\n`);
	writeFileSync(join(root, ".c8ignore"), `${pattern}\n`);
	mkdirSync(join(root, "d"));
	for (const f of FILES) writeFileSync(join(root, f), "<definitions/>");
	return root;
}

/** Which FILES `git check-ignore` matches with `pattern` as the only rule. */
function gitMatches(root: string): string[] {
	const out = spawnSync(
		"git",
		["check-ignore", "-z", "--no-index", "--stdin"],
		{ cwd: root, encoding: "utf8", input: FILES.join("\0") },
	).stdout;
	return out.split("\0").filter(Boolean).sort();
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
				// Selecting nothing is an error; git matching nothing agrees.
				assert.deepStrictEqual(expected, [], String(error));
				return;
			}
			assert.deepStrictEqual(got, expected);
		});
	}
});
