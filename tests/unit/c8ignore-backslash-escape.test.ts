/**
 * A backslash in a `.c8ignore` or `deployResources` pattern escapes the next
 * character, as in `.gitignore` (#1333): `\*.bpmn` matches only a file named
 * `*.bpmn`, and `[!.\-]*` / `[\-.]*` read `\-` as a literal `-`. The glob
 * matcher reads a backslash as a path separator, so escapes are rewritten
 * before matching. Every verdict is checked against `git check-ignore`.
 */

import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { resolveDeployResources } from "../../src/utils/index.ts";
import { DeployResourcesError } from "../../src/utils/shared/camunda-json.ts";
import { loadIgnoreRules } from "../../src/utils/shared/ignore.ts";

let workDir: string;
let n = 0;

before(() => {
	workDir = mkdtempSync(join(tmpdir(), "c8ctl-backslash-"));
});
after(() => {
	rmSync(workDir, { recursive: true, force: true });
});

const win = process.platform === "win32";

const FILES = [
	"a.bpmn",
	"-y/dy.bpmn",
	".dot/dt.bpmn",
	"keep/k.bpmn",
	"!x.bpmn",
	"#x.bpmn",
	"x.bpmn",
	"[a].bpmn",
	"a b.bpmn",
	"ab.bpmn",
	"x{a,b}.bpmn",
	"xa.bpmn",
	"x-.bpmn",
	"x^.bpmn",
	"]x.bpmn",
	"d/a.bpmn",
	"d.bpmn",
	"trail.bpmn ",
	"trail.bpmn",
	// Not valid file names on Windows.
	...(win
		? []
		: ["*.bpmn", "sub/*.bpmn", "?.bpmn", "\\x.bpmn", "x]?.bpmn", "d/*"]),
];

const PATTERNS = [
	// From the issue.
	"[!.\\-]*/",
	"[!\\-.]*/",
	"[\\-.]*/",
	"\\*.bpmn",
	"\\?.bpmn",
	"\\[a].bpmn",
	// Escapes outside a class.
	"\\!x.bpmn",
	"\\#x.bpmn",
	"a\\ b.bpmn",
	"a\\b.bpmn",
	"x\\{a,b}.bpmn",
	"x\\-.bpmn",
	"x\\^.bpmn",
	"\\]x.bpmn",
	"x\\]\\?.bpmn",
	"\\\\x.bpmn",
	"\\.dot/",
	"d\\/a.bpmn",
	"d/\\*",
	"*\\.bpmn",
	// An escaped trailing space is kept; a trailing backslash matches nothing.
	"trail.bpmn\\ ",
	"a.bpmn\\",
	// Escapes inside a class.
	"[\\]]x.bpmn",
	"[\\-]y/",
];

function project(pattern: string): string {
	const root = join(workDir, `p${n++}`);
	execFileSync("git", ["init", "-q", "--template=", root]);
	writeFileSync(join(root, ".gitignore"), `${pattern}\n`);
	writeFileSync(join(root, ".c8ignore"), `${pattern}\n`);
	for (const f of FILES) {
		mkdirSync(join(root, f, ".."), { recursive: true });
		writeFileSync(join(root, f), "<definitions/>");
	}
	return root;
}

/** Which FILES `git check-ignore` matches with `pattern` as the only rule. */
function gitMatches(root: string): string[] {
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
	assert.ok(
		result.status === 0 || result.status === 1,
		`git check-ignore failed (${result.status}): ${result.stderr}`,
	);
	return result.stdout.split("\0").filter(Boolean).sort();
}

/** Whether a file or one of its folders is ignored, as the walker sees it. */
function ignoredByC8(root: string, file: string): boolean {
	const ig = loadIgnoreRules(root);
	const parts = file.split("/");
	return parts.some((_, i) =>
		ig.ignores(
			parts.slice(0, i + 1).join("/") + (i + 1 < parts.length ? "/" : ""),
		),
	);
}

const isDotName = (f: string): boolean =>
	f.split("/").some((s) => s.startsWith("."));

describe(".c8ignore: backslash escapes match git check-ignore", () => {
	for (const pattern of PATTERNS) {
		test(JSON.stringify(pattern), () => {
			const root = project(pattern);
			const ours = FILES.filter((f) => ignoredByC8(root, f)).sort();
			assert.deepStrictEqual(ours, gitMatches(root));
		});
	}

	test("\\*.bpmn keeps every other file deployable", () => {
		if (win) return;
		const root = project("\\*.bpmn");
		assert.strictEqual(ignoredByC8(root, "a.bpmn"), false);
		assert.strictEqual(ignoredByC8(root, "*.bpmn"), true);
	});
});

describe("deployResources: backslash escapes select like git", () => {
	// Directory-only and trailing-space patterns do not select files.
	const filePatterns = PATTERNS.filter(
		(p) => !p.endsWith("/") && !p.endsWith(" ") && !p.endsWith("\\"),
	);
	for (const pattern of filePatterns) {
		test(JSON.stringify(pattern), async () => {
			const root = project(pattern);
			const expected = gitMatches(root).filter((f) => !isDotName(f));
			let got: string[];
			try {
				got = (await resolveDeployResources(root, [pattern])).sort();
			} catch (error) {
				if (!(error instanceof DeployResourcesError)) throw error;
				if (error.code !== "empty-selection") throw error;
				assert.deepStrictEqual(expected, []);
				return;
			}
			assert.deepStrictEqual(got, expected);
		});
	}
});
