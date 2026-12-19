/**
 * `.c8ignore` matches escaped classes around Unicode range boundaries and
 * dot-prefixed names like git does.
 * Every verdict is checked against `git check-ignore` on the same pattern.
 */

import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { loadIgnoreRules } from "../../src/utils/shared/ignore.ts";

let workDir: string;
let n = 0;

before(() => {
	workDir = mkdtempSync(join(tmpdir(), "c8ctl-unicode-dot-"));
});
after(() => {
	rmSync(workDir, { recursive: true, force: true });
});

const FILES = [
	".x",
	"x",
	"ax",
	"-x",
	// On Windows `\x` is a root-relative path outside the repository.
	...(process.platform === "win32" ? [] : ["\\x"]),
	"éx",
	"ex",
	"zx",
	"~x",
	"ÿx",
	"日x",
	"一x",
	"龥x",
	".hidden",
	".é",
	"..x",
	"a.x",
	"sub/.x",
	"sub/éx",
];

/** Which FILES git ignores, and which `.c8ignore` ignores, with one rule. */
function verdicts(pattern: string): { git: string[]; ours: string[] } {
	const root = join(workDir, `p${n++}`);
	execFileSync("git", ["init", "-q", root]);
	writeFileSync(join(root, ".gitignore"), `${pattern}\n`);
	writeFileSync(join(root, ".c8ignore"), `${pattern}\n`);
	const out = spawnSync(
		"git",
		["check-ignore", "-z", "--no-index", "--stdin"],
		{ cwd: root, encoding: "utf8", input: FILES.join("\0") },
	).stdout;
	const git = out.split("\0").filter(Boolean).sort();
	const ig = loadIgnoreRules(root);
	const ours = FILES.filter((f) => ig.ignores(f)).sort();
	return { git, ours };
}

const PATTERNS = [
	// Escaped classes around Unicode range boundaries.
	"[\\a-\\z]x",
	"[\\é]x",
	"[一-龥\\-]x",
	"[\\一-\\龥]x",
	"[é]x",
	"[!\\é]x",
	"[a-\\é]x",
	"[\\~-\\ÿ]x",
	"[!a-\\z]x",
	"[\\--\\/]x",
	"?x",
	"??x",
	"???x",
	// Dot-prefixed names.
	"*",
	".*",
	"?x",
	"[.]x",
	"[!.]x",
	"[!a]x",
	"[\\.]x",
	"[+-0]x",
	"[!+-0]x",
	"[[:punct:]]x",
	"[![:alpha:]]x",
	"*x",
	".?",
	"**/.x",
	"sub/[.]x",
	"sub/[!a]x",
	"[[:bogus:]]x",
];

describe(".c8ignore: Unicode classes and dot names match git check-ignore", () => {
	for (const pattern of PATTERNS) {
		test(pattern, () => {
			const { git, ours } = verdicts(pattern);
			assert.deepStrictEqual(ours, git);
		});
	}
});
