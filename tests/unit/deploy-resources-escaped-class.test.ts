/**
 * `deployResources` reads escaped bracket-class members (`[a\-z]`) as
 * `.c8ignore` and git do (https://github.com/camunda/c8ctl/issues/1452).
 * Every selection is checked against `git check-ignore` on the same pattern.
 */

import assert from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { resolveDeployResources } from "../../src/utils/index.ts";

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
