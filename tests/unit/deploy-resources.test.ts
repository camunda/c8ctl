/**
 * `deployResources` in camunda.json — `c8 deploy` and `c8 deploy --dry-run`.
 *
 * Every `describe` block names a section of the specification and every
 * test quotes (or paraphrases with a quoted prefix) the bullet or
 * acceptance criterion it enforces, so the suite doubles as a spec →
 * test traceability map. The tool-agnostic matching cases live in the
 * shared parity fixtures (deploy-resources-parity.test.ts); this file
 * covers the c8ctl-specific behaviour around them.
 *
 * Tests drive the real CLI (`--dry-run`, or a real deploy against a local
 * mock cluster) except where a bullet is about the pattern evaluator
 * itself, which is exercised through the public utils barrel.
 */

import assert from "node:assert";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	compileDeployResources,
	DeployResourcesError,
	parseCamundaJson,
	parseDeployResources,
} from "../../src/utils/index.ts";
import { c8WithEnv } from "../utils/cli.ts";
import {
	CLI_ERROR_SIGNATURE,
	createProject,
	deployDryRun,
	deployInteractively,
	deployTo,
	KEY,
	type MockCluster,
	startMockCluster,
	writeProjectFile,
} from "../utils/deploy-resources.ts";

const BPMN = (id: string) => `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL"
  targetNamespace="http://test" id="defs-${id}">
  <process id="${id}" isExecutable="true"><startEvent id="start"/></process>
</definitions>`;

const WORKED_EXAMPLE = [
	"resources/**",
	"target/classes/**",
	"!target/classes/drafts/**",
	"target/classes/drafts/keep.bpmn",
	"resources/.prompt.md",
];

let tempDir: string;
let mock: MockCluster | undefined;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "c8ctl-deploy-resources-"));
});

afterEach(async () => {
	await mock?.close();
	mock = undefined;
	rmSync(tempDir, { recursive: true, force: true });
});

const project = (
	descriptor: unknown,
	files: Record<string, string> | string[],
) => createProject(join(tempDir, "project"), descriptor, files);

function assertFailsWith(
	result: { status: number | null; stdout: string; stderr: string },
	signature: RegExp,
) {
	assert.notStrictEqual(
		result.status,
		0,
		`expected failure, stdout:\n${result.stdout}`,
	);
	assert.match(result.stderr, signature);
	assert.doesNotMatch(result.stdout, /"dryRun"/, "nothing must be previewed");
}

// ─── Acceptance criterion: the worked example ───────────────────────────────

describe('AC: "The example above includes a Markdown prompt and generated resources, excludes drafts except the re-included file, and excludes dotfiles, node_modules/, .git/, and a project-root README"', () => {
	test("c8 deploy --dry-run on the worked example submits exactly the selected set", async () => {
		const root = project({ deployResources: WORKED_EXAMPLE }, [
			"README.md",
			"resources/order-process.bpmn",
			"resources/agent-task-prompt.md",
			"resources/.prompt.md",
			"resources/.env",
			"target/classes/generated.bpmn",
			"target/classes/drafts/draft.bpmn",
			"target/classes/drafts/keep.bpmn",
			"target/build.log",
			"node_modules/some-pkg/vendored.bpmn",
			".git/HEAD",
		]);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, [
			".prompt.md",
			"agent-task-prompt.md",
			"generated.bpmn",
			"keep.bpmn",
			"order-process.bpmn",
		]);
	});

	test("the worked example selects resources/** and target/classes/**, drops drafts but keeps keep.bpmn, and includes resources/.prompt.md (evaluator)", () => {
		const s = compileDeployResources(WORKED_EXAMPLE);
		for (const selected of [
			"resources/order-process.bpmn",
			"resources/agent-task-prompt.md",
			"resources/nested/deep.dmn",
			"resources/.prompt.md",
			"target/classes/generated.bpmn",
			"target/classes/drafts/keep.bpmn",
		]) {
			assert.ok(s.selects(selected), `${selected} must be selected`);
		}
		for (const excluded of [
			"resources/.env",
			"target/classes/drafts/draft.bpmn",
			"target/build.log",
			"node_modules/some-pkg/vendored.bpmn",
			".git/HEAD",
			"README.md",
			"camunda.json",
		]) {
			assert.ok(!s.selects(excluded), `${excluded} must not be selected`);
		}
	});
});

// ─── Specification: Resource selection and matching ─────────────────────────

describe("Spec: Resource selection and matching", () => {
	test('"deployResources is an optional top-level array of glob strings in camunda.json" — the descriptor parser keeps the field when present and omits it when absent', () => {
		assert.deepStrictEqual(
			parseCamundaJson('{"deployResources":["resources/**"]}').deployResources,
			["resources/**"],
		);
		assert.ok(!Object.hasOwn(parseCamundaJson("{}"), "deployResources"));
		// Present-but-wrong values are kept verbatim for strict validation.
		assert.strictEqual(
			parseCamundaJson('{"deployResources":null}').deployResources,
			null,
		);
	});

	test('"Allowlist: when present, selection starts empty" — only matched files deploy, regardless of extension', async () => {
		const root = project(
			{ deployResources: ["prompts/**"] },
			{
				"process.bpmn": BPMN("p"),
				"prompts/agent-task.md": "# prompt",
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["agent-task.md"]);
	});

	test('"Positive patterns include, ! patterns exclude; the last matching pattern wins per file"', () => {
		const s = compileDeployResources([
			"!a.bpmn",
			"a.bpmn",
			"b.bpmn",
			"!b.bpmn",
		]);
		assert.ok(s.selects("a.bpmn"), "a later positive pattern wins");
		assert.ok(!s.selects("b.bpmn"), "a later ! pattern wins");
	});

	test('"The default extension scan and .c8ignore do not apply" — a .md is selected without --extensions and .c8ignore cannot remove it', async () => {
		const root = project(
			{ deployResources: ["resources/**"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"resources/prompt.md": "# prompt",
				".c8ignore": "resources/main.bpmn\n*.md\n",
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn", "prompt.md"]);
	});

	test('"Defaults: node_modules/, target/, .git/, and the project-root camunda.json remain excluded unless a matching positive pattern overrides them"', async () => {
		const files = [
			"src/main.bpmn",
			"node_modules/pkg/vendored.bpmn",
			"target/generated.bpmn",
		];
		const excluded = await deployDryRun([
			project({ deployResources: ["src/**"] }, files),
		]);
		assert.deepStrictEqual(excluded.names, ["main.bpmn"]);

		const s = compileDeployResources([
			"src/**",
			"node_modules/pkg/vendored.bpmn",
			"target/**",
			"camunda.json",
		]);
		assert.ok(s.selects("node_modules/pkg/vendored.bpmn"));
		assert.ok(s.selects("target/generated.bpmn"));
		assert.ok(s.selects("camunda.json"));
		assert.ok(!compileDeployResources(["src/**"]).selects("camunda.json"));
	});

	test('"the project-root camunda.json" default is root-only — a nested camunda.json is an ordinary file', () => {
		assert.ok(
			compileDeployResources(["**/*.json"]).selects("camunda.json"),
			"a matching positive pattern overrides the root default",
		);
		assert.ok(compileDeployResources(["sub/**"]).selects("sub/camunda.json"));
	});

	test('"Other control files (.c8ignore, .process-application) are dot-prefixed and covered by the hidden-file rule"', () => {
		const s = compileDeployResources(["**/*"]);
		assert.ok(!s.selects(".c8ignore"));
		assert.ok(!s.selects(".process-application"));
	});

	test('"Hidden files: wildcard patterns never select files whose name starts with `.`. A pattern naming the dot-prefixed file explicitly selects it"', async () => {
		const root = project(
			{ deployResources: ["resources/**", "resources/.prompt.md"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"resources/.prompt.md": "# hidden prompt",
				"resources/.env": "SECRET=1",
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, [".prompt.md", "main.bpmn"]);
	});

	test('"Hidden directories are traversed normally" — a pattern naming a hidden directory reaches files inside it', async () => {
		const root = project(
			{ deployResources: [".camunda/**"] },
			{
				".camunda/extra.bpmn": BPMN("extra"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["extra.bpmn"]);
	});

	test('"Descendant re-inclusion: positive patterns select descendants directly, without parent-unignore ceremony, and a later positive pattern restores a file below an earlier excluded directory"', async () => {
		const root = project(
			{
				deployResources: [
					"src/",
					"!src/generated/",
					"src/generated/kept/important.bpmn",
				],
			},
			{
				"src/a.bpmn": BPMN("a"),
				"src/sub/b.bpmn": BPMN("b"),
				"src/generated/x.bpmn": BPMN("x"),
				"src/generated/kept/important.bpmn": BPMN("important"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, [
			"a.bpmn",
			"b.bpmn",
			"important.bpmn",
		]);
	});

	test('"Discovery must not prune directories in a way that defeats this" — files deep inside default-excluded directories are reachable', async () => {
		const root = project(
			{
				deployResources: [
					"node_modules/@scope/pkg/resources/shared.bpmn",
					"target/generated-resources/gen.form",
				],
			},
			{
				"node_modules/@scope/pkg/resources/shared.bpmn": BPMN("shared"),
				"node_modules/@scope/pkg/index.js": "",
				"target/generated-resources/gen.form": "{}",
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["gen.form", "shared.bpmn"]);
	});

	test("reachability reads braces and backslashes in folder names as the matcher does", () => {
		const s = compileDeployResources(["resources/[{}]/*.bpmn"]);
		assert.ok(s.selects("resources/{/a.bpmn"));
		assert.ok(s.couldSelectUnder("resources/{"));
		assert.ok(s.couldSelectUnder("resources/}"));
		assert.ok(!s.couldSelectUnder("resources/x"));
		const literal = compileDeployResources(["res/{draft}/*.bpmn"]);
		assert.ok(literal.selects("res/{draft}/a.bpmn"));
		assert.ok(literal.couldSelectUnder("res/{draft}"));
		const excluded = compileDeployResources(["**/*", "!res/{draft}/"]);
		assert.ok(excluded.excludesFolder("res/{draft}"));
		const expansion = compileDeployResources(["{a,b}/*.bpmn"]);
		assert.ok(expansion.couldSelectUnder("a"));
		assert.ok(expansion.selects("b/x.bpmn"));
		assert.ok(!expansion.selects("{a,b}/x.bpmn"));
	});

	test("reachability preserves literal marker identity in negated classes", () => {
		const selector = compileDeployResources(["res/[!\uE004]/*.bpmn"]);
		assert.ok(selector.selects("res/,/a.bpmn"));
		assert.ok(selector.couldSelectUnder("res/,"));
	});

	// `[:print:]` and a negated `[:graph:]` are left out: `path.matchesGlob`
	// itself mis-evaluates them (`[[:print:]]` rejects `x`, `[![:graph:]]`
	// accepts it), so there is no consistent behaviour to preserve.
	for (const [name, negatedToo] of [
		["punct", true],
		["graph", false],
		["ascii", true],
	] as const) {
		test(`a [:${name}:] class still matches the punctuation the matcher rewrites`, () => {
			const s = compileDeployResources([`[[:${name}:]]a.bpmn`]);
			const negated = compileDeployResources([`[![:${name}:]]a.bpmn`]);
			for (const c of ["{", "}", ",", "[", "]", "-", "\\"]) {
				assert.ok(s.selects(`${c}a.bpmn`), `${c}a.bpmn`);
				if (negatedToo) {
					assert.ok(!negated.selects(`${c}a.bpmn`), `negated ${c}a.bpmn`);
				}
			}
		});
	}

	test("an escaped comma stays inside its brace alternative ({a\\,b,c})", () => {
		const s = compileDeployResources(["res/{a\\,b,c}/*.bpmn"]);
		assert.ok(s.selects("res/a,b/x.bpmn"));
		assert.ok(s.selects("res/c/x.bpmn"));
		assert.ok(!s.selects("res/a[/x.bpmn"));
		assert.ok(!s.selects("res/]b/x.bpmn"));
		assert.ok(!s.selects("res/a/x.bpmn"));
		assert.ok(s.couldSelectUnder("res/a,b"));
		assert.ok(!s.couldSelectUnder("res/a"));
		assert.ok(!s.couldSelectUnder("res/a["));
		const inClass = compileDeployResources(["res/{[,x]y,z}/*.bpmn"]);
		assert.ok(inClass.selects("res/,y/x.bpmn"));
		assert.ok(inClass.selects("res/xy/x.bpmn"));
		assert.ok(inClass.selects("res/z/x.bpmn"));
		assert.ok(inClass.couldSelectUnder("res/,y"));
		const excluded = compileDeployResources(["**/*", "!res/{a\\,b,c}/"]);
		assert.ok(excluded.excludesFolder("res/a,b"));
		assert.ok(!excluded.excludesFolder("res/a"));
	});

	test("a folder named with a comma is walked when an escaped comma selects it", async () => {
		const root = project(
			{ deployResources: ["res/{a\\,b,c}/*.bpmn"] },
			{
				"res/a,b/ab.bpmn": BPMN("ab"),
				"res/c/c.bpmn": BPMN("c"),
				"res/a/a.bpmn": BPMN("a"),
				"res/b/b.bpmn": BPMN("b"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["ab.bpmn", "c.bpmn"]);
	});

	test("directory reachability does not prune a literal marker directory selected by a class", async () => {
		const root = project(
			{ deployResources: ["res/[!\uE004]/*.bpmn"] },
			{
				"res/,/a.bpmn": BPMN("comma"),
				"res/\uE004/b.bpmn": BPMN("marker"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["a.bpmn"]);
	});

	test("a negated extglob still selects (resources/!(draft)/*.bpmn)", () => {
		const s = compileDeployResources(["resources/!(draft)/*.bpmn"]);
		assert.ok(s.selects("resources/keep/a.bpmn"));
		assert.ok(!s.selects("resources/draft/a.bpmn"));
	});

	test("a folder named with braces is walked when a pattern selects inside it", async () => {
		const root = project(
			{ deployResources: ["resources/[{}]/*.bpmn"] },
			{
				"resources/{/a.bpmn": BPMN("a"),
				"resources/x/b.bpmn": BPMN("b"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["a.bpmn"]);
	});

	test("the walker only skips directories that no positive pattern can reach (never because of a ! pattern)", () => {
		const s = compileDeployResources(["**/*", "!node_modules/"]);
		assert.ok(!s.couldSelectUnder(".git"), "wildcards never reach .git/");
		assert.ok(s.couldSelectUnder("node_modules/pkg"));
		const explicit = compileDeployResources(["!vendor/", "vendor/a/b.bpmn"]);
		assert.ok(explicit.couldSelectUnder("vendor"));
		assert.ok(explicit.couldSelectUnder("vendor/a"));
		assert.ok(!explicit.couldSelectUnder("vendor/c"));
		assert.ok(!explicit.couldSelectUnder("other"));
	});

	for (const [label, pattern] of [
		["a UNC path", "//server/share/**"],
		["a Windows drive path", "C:/project/**"],
		["a Windows backslash path", "C:\\project\\**"],
		["a negated drive path", "!C:/project/drafts/**"],
		["a leading ..", "../shared/**"],
		["an embedded ..", "resources/../../shared/**"],
		["a .. hidden by trailing whitespace", "resources/.. "],
		["a backslash-rooted Windows path", "\\resources\\**"],
		["a backslash UNC root", "\\\\server\\share\\**"],
		["a backslash followed by a slash", "\\/resources/**"],
		["a negated backslash-rooted path", "!\\resources\\drafts"],
	] as const) {
		test(`"Containment: patterns are project-root-relative; absolute paths and .. are invalid" — ${label} fails without deploying`, async () => {
			const root = project(
				{ deployResources: ["resources/**", pattern] },
				{
					"resources/main.bpmn": BPMN("main"),
				},
			);
			assertFailsWith(
				await deployDryRun([root]),
				CLI_ERROR_SIGNATURE["invalid-config"],
			);
		});
	}

	for (const [label, pattern, selected, unselected] of [
		["\\#", "\\#notes.bpmn", "#notes.bpmn", "notes.bpmn"],
		["\\!", "\\!draft.bpmn", "!draft.bpmn", "draft.bpmn"],
		["\\[", "\\[x].bpmn", "[x].bpmn", "x.bpmn"],
		["\\{", "\\{a,b}.bpmn", "{a,b}.bpmn", "a.bpmn"],
		["negated \\#", "!\\#notes.bpmn", undefined, "#notes.bpmn"],
	] as const) {
		test(`"same syntax as .c8ignore" — a leading ${label} escape is valid and selects the literal name`, async () => {
			const patterns = pattern.startsWith("!")
				? ["*.bpmn", pattern]
				: [pattern];
			const root = project(
				{ deployResources: patterns },
				{
					[unselected]: BPMN("unselected"),
					...(selected ? { [selected]: BPMN("selected") } : {}),
					"other.bpmn": BPMN("other"),
				},
			);
			const result = await deployDryRun([root]);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(
				result.names,
				selected ? [selected] : ["other.bpmn"],
			);
			const s = compileDeployResources(patterns);
			if (selected) assert.ok(s.selects(selected));
			assert.ok(!s.selects(unselected));
		});
	}

	test('"anchoring … inherited from that engine" — a leading / anchors the pattern to the project root, as in .c8ignore', async () => {
		const root = project(
			{ deployResources: ["/process.bpmn"] },
			{
				"process.bpmn": BPMN("root-process"),
				"sub/process.bpmn": BPMN("sub-process"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["process.bpmn"]);
		const s = compileDeployResources(["/process.bpmn"]);
		assert.ok(s.selects("process.bpmn"));
		assert.ok(!s.selects("sub/process.bpmn"));
		const unanchored = compileDeployResources(["process.bpmn"]);
		assert.ok(unanchored.selects("sub/process.bpmn"), "no slash: any depth");
	});

	test('"anchoring … inherited from that engine" — a negated leading / deselects only at the project root', () => {
		const s = compileDeployResources(["**/*.bpmn", "!/process.bpmn"]);
		assert.ok(!s.selects("process.bpmn"));
		assert.ok(s.selects("sub/process.bpmn"));
	});

	test('"A pattern matching no files: silently ignored" — an absolute-looking /Users/... pattern is root-anchored and simply matches nothing', async () => {
		const root = project(
			{ deployResources: ["/Users/me/project/**", "resources/**"] },
			{ "resources/main.bpmn": BPMN("main") },
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});

	test("symlinks are skipped: a linked file, a linked folder and a symlink loop", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"other/b.bpmn": BPMN("b"),
			},
		);
		mkdirSync(join(root, "linked"));
		symlinkSync(
			join(root, "other", "b.bpmn"),
			join(root, "linked", "alias.bpmn"),
		);
		symlinkSync(join(root, "other"), join(root, "alias"));
		symlinkSync(root, join(root, "resources", "loop"));
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["b.bpmn", "main.bpmn"]);
	});

	test("a symlink to a file or folder outside the project is never deployed", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const outside = join(tempDir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "shared.bpmn"), BPMN("shared"));
		writeFileSync(join(outside, "private.txt"), "secret");

		const root = project(
			{ deployResources: ["main.bpmn", "link/*", "stolen.bpmn"] },
			{ "main.bpmn": BPMN("main") },
		);
		symlinkSync(outside, join(root, "link"));
		symlinkSync(join(outside, "private.txt"), join(root, "stolen.bpmn"));
		const selected = await deployDryRun([root]);
		assert.strictEqual(selected.status, 0, selected.stderr);
		assert.deepStrictEqual(selected.names, ["main.bpmn"]);

		// the default scan, also with a .c8ignore negation and --force
		writeProjectFile(root, "camunda.json", "{}");
		writeFileSync(join(root, ".c8ignore"), "!link/private.txt\n");
		const scanned = await deployDryRun([root, "--force"]);
		assert.strictEqual(scanned.status, 0, scanned.stderr);
		assert.deepStrictEqual(scanned.names, ["main.bpmn"]);
	});

	test("a symlink named explicitly is deployed", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const outside = join(tempDir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "shared.bpmn"), BPMN("shared"));
		const root = project(
			{ deployResources: ["main.bpmn"] },
			{ "main.bpmn": BPMN("main") },
		);
		symlinkSync(join(outside, "shared.bpmn"), join(root, "shared.bpmn"));
		const result = await deployDryRun([join(root, "shared.bpmn")]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["shared.bpmn"]);
	});

	test('"The default extension scan and .c8ignore do not apply" — .c8ignore is not even read: a directory named .c8ignore does not abort a descriptor-only deploy', async () => {
		const root = project(
			{ deployResources: ["resources/**"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"resources/notes.md": "# notes",
				".c8ignore/placeholder.txt": "",
			},
		);
		const projectOnly = await deployDryRun([root]);
		assert.strictEqual(projectOnly.status, 0, projectOnly.stderr);
		assert.deepStrictEqual(projectOnly.names, ["main.bpmn", "notes.md"]);

		const withExplicitFile = await deployDryRun([
			root,
			join(root, "resources", "notes.md"),
		]);
		assert.strictEqual(withExplicitFile.status, 0, withExplicitFile.stderr);
		assert.deepStrictEqual(withExplicitFile.names, ["main.bpmn", "notes.md"]);
	});

	test('"same pattern engine" — directory pruning agrees with the matcher for "." segments', async () => {
		const s = compileDeployResources(["resources/./sub/*.bpmn"]);
		assert.ok(s.selects("resources/sub/main.bpmn"));
		assert.ok(s.couldSelectUnder("resources/sub"));
		const root = project(
			{ deployResources: ["resources/./sub/*.bpmn"] },
			{
				"resources/sub/main.bpmn": BPMN("main"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});

	test('"same pattern engine" — directory pruning agrees with the matcher for repeated separators', async () => {
		const s = compileDeployResources(["resources//sub/*.bpmn"]);
		assert.ok(s.selects("resources/sub/main.bpmn"));
		assert.ok(s.couldSelectUnder("resources/sub"));
		const root = project(
			{ deployResources: ["resources//sub/*.bpmn"] },
			{
				"resources/sub/main.bpmn": BPMN("main"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});

	test('"When deployResources is absent, the existing scan rules apply, filtered by .c8ignore"', async () => {
		const root = project(
			{},
			{
				"main.bpmn": BPMN("main"),
				"old.bpmn": BPMN("old"),
				"notes.md": "# notes",
				".c8ignore": "old.bpmn\n",
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});

	test('"c8ctl: explicitly named command-line files deploy regardless of deployResources"', async () => {
		const root = project(
			{ deployResources: ["resources/**"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"notes/standalone.md": "# not selected",
				".c8ignore": "notes/\n",
			},
		);
		const explicitOnly = await deployDryRun([
			join(root, "notes", "standalone.md"),
		]);
		assert.strictEqual(explicitOnly.status, 0, explicitOnly.stderr);
		assert.deepStrictEqual(explicitOnly.names, ["standalone.md"]);

		const withProject = await deployDryRun([
			root,
			join(root, "notes", "standalone.md"),
		]);
		assert.strictEqual(withProject.status, 0, withProject.stderr);
		assert.deepStrictEqual(withProject.names, ["main.bpmn", "standalone.md"]);
	});

	test("an explicitly named file still deploys when the project's deployResources is invalid", async () => {
		const root = project(
			{ deployResources: "not-an-array" },
			{
				"main.bpmn": BPMN("main"),
			},
		);
		const result = await deployDryRun([join(root, "main.bpmn")]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});
});

// ─── Specification: Project membership ──────────────────────────────────────

describe("Spec: Project membership", () => {
	test('"An excluded file must not contribute project resources merely because it exists under the project root" — deploying a subdirectory expands to the project and keeps excluded files out', async () => {
		const root = project(
			{ deployResources: ["**/*.bpmn", "!drafts/"] },
			{
				"main.bpmn": BPMN("main"),
				"drafts/wip.bpmn": BPMN("wip"),
			},
		);
		const result = await deployDryRun([join(root, "drafts")]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});
});

// ─── Specification: Descriptor precedence (c8ctl) ───────────────────────────

describe("Spec: Descriptor precedence (c8ctl)", () => {
	for (const flag of ["--extensions=.md", "--all-extensions", "--force"]) {
		test(`"When deployResources is present, c8ctl rejects conflicting selection flags … with an actionable message" — ${flag}`, async () => {
			const root = project(
				{ deployResources: ["**/*.bpmn"] },
				{
					"main.bpmn": BPMN("main"),
				},
			);
			const result = await deployDryRun([root, flag]);
			assert.notStrictEqual(result.status, 0);
			assert.match(result.stderr, new RegExp(flag.split("=")[0]));
			assert.match(
				result.stderr,
				/cannot be used with a project that selects its resources/,
			);
			assert.match(result.stderr, /deployResources/);
			assert.match(result.stderr, /name files explicitly on the command line/);
			assert.doesNotMatch(result.stdout, /"dryRun"/);
		});
	}

	test("the flags are rejected when a subdirectory path expands to a project with deployResources", async () => {
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"sub/main.bpmn": BPMN("main"),
			},
		);
		const result = await deployDryRun([join(root, "sub"), "--all-extensions"]);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /--all-extensions cannot be used/);
	});

	test("the flags keep working when deployResources is absent", async () => {
		const root = project(
			{},
			{
				"main.bpmn": BPMN("main"),
				"notes.md": "# notes",
			},
		);
		const result = await deployDryRun([root, "--extensions=.md"]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn", "notes.md"]);
	});

	test("the flags keep working with explicitly named files inside a deployResources project", async () => {
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"main.bpmn": BPMN("main"),
			},
		);
		const result = await deployDryRun([join(root, "main.bpmn"), "--force"]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});
	test('mixed deploy: "Deploy them always" writes .c8ignore where the default scan reads it, not at the common parent with the deployResources project', async () => {
		mock = await startMockCluster({ gatewayVersion: "8.10.0" });
		const descriptorProject = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"main.bpmn": BPMN("main"),
			},
		);
		const plainDir = join(tempDir, "plain");
		writeProjectFile(plainDir, "plain.bpmn", BPMN("plain"));
		writeProjectFile(plainDir, "notes.md", "# notes");

		const result = await deployInteractively(
			mock.baseUrl,
			[descriptorProject, plainDir],
			{
				promptText: "What do you want to do about these files?",
				keys: KEY.down + KEY.down + KEY.enter,
			},
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.ok(!result.timedOut);
		assert.strictEqual(
			readFileSync(join(plainDir, ".c8ignore"), "utf-8").includes("!/notes.md"),
			true,
		);
		assert.ok(
			!existsSync(join(tempDir, ".c8ignore")),
			"must not write to the common parent of both paths",
		);
		assert.deepStrictEqual(mock.deployments, [
			["main.bpmn", "notes.md", "plain.bpmn"],
		]);

		// The persisted rule is read back by the next (non-interactive) deploy.
		const again = await deployTo(mock.baseUrl, [descriptorProject, plainDir]);
		assert.strictEqual(again.status, 0, again.stderr);
		assert.deepStrictEqual(mock.deployments[1], [
			"main.bpmn",
			"notes.md",
			"plain.bpmn",
		]);
	});
});

// ─── Specification: Nested projects ─────────────────────────────────────────

describe("Spec: Nested projects", () => {
	test('"a nested camunda.json does not exclude that folder from the parent\'s selection — exclude it explicitly if needed"', async () => {
		const root = project(
			{ deployResources: ["**/*.bpmn", "!excluded-child/"] },
			{
				"main.bpmn": BPMN("main"),
				"child/camunda.json": "{}",
				"child/inner.bpmn": BPMN("inner"),
				"excluded-child/camunda.json": "{}",
				"excluded-child/other.bpmn": BPMN("other"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["inner.bpmn", "main.bpmn"]);
	});

	test('"Tools are not required to detect or reject nesting" — an unparseable nested camunda.json does not break the parent selection', async () => {
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"main.bpmn": BPMN("main"),
				"child/camunda.json": "{ broken",
				"child/inner.bpmn": BPMN("inner"),
			},
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["inner.bpmn", "main.bpmn"]);
	});
});

// ─── Specification: Validation and feedback ─────────────────────────────────

describe("Spec: Validation and feedback", () => {
	for (const [label, descriptor] of [
		["a string", '{"deployResources":"resources/**"}'],
		["null", '{"deployResources":null}'],
		["an object", '{"deployResources":{"include":["resources/**"]}}'],
		["a non-string entry", '{"deployResources":["resources/**",42]}'],
		["an empty pattern", '{"deployResources":["resources/**",""]}'],
		["a bare !", '{"deployResources":["!"]}'],
		["a # comment entry", '{"deployResources":["# all"]}'],
	] as const) {
		test(`"Invalid field type or entries, and invalid patterns: error, no deployment" — ${label}`, async () => {
			const root = project(descriptor, { "resources/main.bpmn": BPMN("main") });
			assertFailsWith(
				await deployDryRun([root]),
				CLI_ERROR_SIGNATURE["invalid-config"],
			);
		});
	}

	test("validation errors are typed with the tool-agnostic invalid-config code and name the offending entry", () => {
		assert.throws(
			() => parseDeployResources(["ok/**", 7], "camunda.json"),
			(e: unknown) =>
				e instanceof DeployResourcesError &&
				e.code === "invalid-config" &&
				/entry 1 must be a string/.test(e.message),
		);
	});

	test('"Empty final selection: error, no deployment (mirrors today\'s \\"No deployable files found\\")"', async () => {
		for (const patterns of [[], ["resources/**", "!resources/**"]]) {
			const root = createProject(
				join(tempDir, `empty-${patterns.length}`),
				{ deployResources: patterns },
				{ "resources/main.bpmn": BPMN("main") },
			);
			assertFailsWith(
				await deployDryRun([root]),
				CLI_ERROR_SIGNATURE["empty-selection"],
			);
		}
	});

	test('"A pattern matching no files: silently ignored"', async () => {
		const root = project(
			{
				deployResources: ["resources/**", "does-not-exist/**", "!missing.bpmn"],
			},
			{ "resources/main.bpmn": BPMN("main") },
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
		assert.doesNotMatch(result.stderr, /does-not-exist|missing\.bpmn/);
	});
});

// ─── Validation: the descriptor itself ──────────────────────────────────────

describe('Spec: Validation and feedback — "Invalid field type or entries … error, no deployment" applies to a descriptor that cannot be read', () => {
	const readFailure = /Failed to read [^\n]*camunda\.json/;

	test("a directory named camunda.json fails instead of falling back to the default scan", async () => {
		const root = join(tempDir, "project");
		mkdirSync(join(root, "camunda.json"), { recursive: true });
		writeProjectFile(root, "main.bpmn", BPMN("main"));
		assertFailsWith(await deployDryRun([root]), readFailure);
	});

	test("an unreadable camunda.json (no permission) fails instead of falling back to the default scan", {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any file"),
	}, async () => {
		const root = project(
			{ deployResources: ["*.md"] },
			{
				"main.bpmn": BPMN("main"),
				"notes.md": "# notes",
			},
		);
		chmodSync(join(root, "camunda.json"), 0o000);
		try {
			assertFailsWith(await deployDryRun([root]), readFailure);
		} finally {
			chmodSync(join(root, "camunda.json"), 0o644);
		}
	});

	for (const [label, bytes] of [
		[
			"UTF-8 BOM",
			Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from('{"deployResources":["*.md"]}', "utf-8"),
			]),
		],
		[
			"UTF-16LE BOM",
			Buffer.concat([
				Buffer.from([0xff, 0xfe]),
				Buffer.from('{"deployResources":["*.md"]}', "utf16le"),
			]),
		],
	] as const) {
		test(`a camunda.json with a ${label} is parsed and its deployResources applied`, async () => {
			const root = project(
				{},
				{ "main.bpmn": BPMN("main"), "notes.md": "# notes" },
			);
			writeFileSync(join(root, "camunda.json"), bytes);
			const result = await deployDryRun([root]);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(result.names, ["notes.md"]);
		});
	}
});

// ─── A broken or changing descriptor never falls back to the default scan ──

describe('"no surprise": a broken or changing camunda.json never falls back to the default scan', () => {
	const descriptorError = /Failed to read [^\n]*camunda\.json/;
	const symlinks = {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	};

	test(
		"a dangling camunda.json symlink is invalid-config, in the deployed folder or above it",
		symlinks,
		async () => {
			const root = join(tempDir, "dangling");
			writeProjectFile(root, "sub/main.bpmn", BPMN("main"));
			writeProjectFile(root, "notes.md", "# notes");
			symlinkSync(join(tempDir, "missing.json"), join(root, "camunda.json"));
			for (const target of [root, join(root, "sub")]) {
				const result = await deployDryRun([target]);
				assertFailsWith(result, descriptorError);
				assert.match(result.stderr, /dangling symlink/);
			}
		},
	);

	test("a camunda.json symlink whose target cannot be read is invalid-config", {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any file"),
	}, async () => {
		const root = join(tempDir, "locked-target");
		writeProjectFile(root, "main.bpmn", BPMN("main"));
		const target = writeProjectFile(
			tempDir,
			"real-camunda.json",
			'{"deployResources":["*.md"]}',
		);
		symlinkSync(target, join(root, "camunda.json"));
		chmodSync(target, 0o000);
		try {
			assertFailsWith(await deployDryRun([root]), descriptorError);
		} finally {
			chmodSync(target, 0o644);
		}
	});

	// The descriptor is read twice to resolve the plan (marker check, then
	// the field); the mutation lands right after, before any later step.
	for (const [label, action] of [
		["removed", "delete"],
		["replaced by {} (field gone)", "{}"],
		["half written (empty)", ""],
	] as const) {
		test(`a camunda.json ${label} after the selection was resolved: --dry-run still previews the selection`, async () => {
			const root = project(
				{ deployResources: ["*.md"] },
				{
					"main.bpmn": BPMN("main"),
					"notes.md": "# notes",
				},
			);
			const result = await deployDryRun([root], {
				mutateAfterReads: `${join(root, "camunda.json")}|2|${action}`,
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(result.names, ["notes.md"]);
		});

		test(`a camunda.json ${label} after the selection was resolved: deploy still submits the selection`, async () => {
			mock = await startMockCluster({ gatewayVersion: "8.10.0" });
			const root = project(
				{ deployResources: ["*.md"] },
				{
					"main.bpmn": BPMN("main"),
					"notes.md": "# notes",
				},
			);
			const result = await deployTo(mock.baseUrl, [root], {
				mutateAfterReads: `${join(root, "camunda.json")}|2|${action}`,
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(mock.deployments, [["notes.md"]]);
		});
	}
});

// ─── Descriptor read discipline: one snapshot per command ─────────────────

describe("descriptor read discipline: a camunda.json change at any read index never changes what one deploy run submits", () => {
	const mutations = [
		["edited to another selection", '{"deployResources":["*.txt"]}'],
		["removed", "delete"],
		["replaced by {}", "{}"],
		["broken JSON", "{ broken"],
		["replaced by a dangling symlink", "dangling"],
	] as const;
	const symlinkUnsupported = process.platform === "win32";
	// Selection *.md -> notes.md; the default scan would submit main.bpmn.
	const files = {
		"main.bpmn": BPMN("main"),
		"notes.md": "# notes",
		"prompt.txt": "prompt",
	};
	const cases = mutations.flatMap(([label, action]) =>
		[1, 2, 3].map((index) => ({ label, action, index })),
	);

	for (const { label, action, index } of cases) {
		const skip =
			action === "dangling" &&
			symlinkUnsupported &&
			"symlinks need elevated rights on Windows";
		const mutate = (root: string) =>
			`${join(root, "camunda.json")}|${index}|${action}`;

		test(`--dry-run: descriptor ${label} after read ${index} → the snapshot's selection`, {
			skip,
		}, async () => {
			const root = project({ deployResources: ["*.md"] }, files);
			const result = await deployDryRun([root], {
				mutateAfterReads: mutate(root),
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(result.names, ["notes.md"]);
		});

		test(`deploy: descriptor ${label} after read ${index} → the snapshot's selection`, {
			skip,
		}, async () => {
			mock = await startMockCluster({ gatewayVersion: "8.10.0" });
			const root = project({ deployResources: ["*.md"] }, files);
			const result = await deployTo(mock.baseUrl, [root], {
				mutateAfterReads: mutate(root),
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(mock.deployments, [["notes.md"]]);
		});

		test(`explicit files in a deployResources project: descriptor ${label} after read ${index} → exactly the named files`, {
			skip,
		}, async () => {
			// .c8ignore must not apply to them (decided from the snapshot).
			const root = project(
				{ deployResources: ["*.md"] },
				{
					...files,
					".c8ignore": "main.bpmn\n",
				},
			);
			const result = await deployDryRun(
				[join(root, "main.bpmn"), join(root, "prompt.txt")],
				{ mutateAfterReads: mutate(root) },
			);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(result.names, ["main.bpmn", "prompt.txt"]);
		});
	}
});

// ─── Read errors never silently shrink a selection ───────────────────────────

describe('"no surprise": a path that a deployResources pattern can select but that cannot be read fails the deploy instead of being skipped', () => {
	const posixOnly = {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any file"),
	};
	const readError = /Cannot read [^\n]*(locked|secret\.bpmn|missing|vanishing)/;

	test(
		"a selected directory whose entries cannot be inspected (no execute permission)",
		posixOnly,
		async () => {
			const root = project(
				{ deployResources: ["resources/**"] },
				{
					"resources/main.bpmn": BPMN("main"),
					"resources/locked/a.bpmn": BPMN("a"),
				},
			);
			chmodSync(join(root, "resources", "locked"), 0o600);
			try {
				assertFailsWith(await deployDryRun([root]), readError);
			} finally {
				chmodSync(join(root, "resources", "locked"), 0o755);
			}
		},
	);

	test(
		"a selected directory that cannot be listed (no permission)",
		posixOnly,
		async () => {
			const root = project(
				{ deployResources: ["resources/**"] },
				{
					"resources/main.bpmn": BPMN("main"),
					"resources/locked/a.bpmn": BPMN("a"),
				},
			);
			chmodSync(join(root, "resources", "locked"), 0o000);
			try {
				assertFailsWith(await deployDryRun([root]), readError);
			} finally {
				chmodSync(join(root, "resources", "locked"), 0o755);
			}
		},
	);

	test(
		"an unreadable directory that no pattern can reach is not an error",
		posixOnly,
		async () => {
			const root = project(
				{ deployResources: ["resources/**"] },
				{
					"resources/main.bpmn": BPMN("main"),
					"other/locked/a.bpmn": BPMN("a"),
				},
			);
			chmodSync(join(root, "other", "locked"), 0o000);
			try {
				const result = await deployDryRun([root]);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.deepStrictEqual(result.names, ["main.bpmn"]);
			} finally {
				chmodSync(join(root, "other", "locked"), 0o755);
			}
		},
	);

	for (const [label, pattern] of [
		["a brace group", "{a,b}/**"],
		["a brace group containing a /", "{a/x,b}/**"],
		["an extglob", "+(a|b)/**"],
		["a character class", "[ab]/**"],
	] as const) {
		test(
			`grouped patterns: an unreadable folder that ${label} (${pattern}) cannot reach is not an error`,
			posixOnly,
			async () => {
				const root = project(
					{ deployResources: [pattern, "!**/skip.bpmn"] },
					{
						"a/x/child.bpmn": BPMN("child"),
						"a/root.bpmn": BPMN("root"),
						"c/locked/z.bpmn": BPMN("z"),
					},
				);
				chmodSync(join(root, "c"), 0o000);
				try {
					const result = await deployDryRun([root]);
					assert.strictEqual(result.status, 0, result.stderr);
					assert.ok((result.names ?? []).length > 0, result.stderr);
				} finally {
					chmodSync(join(root, "c"), 0o755);
				}
			},
		);
	}

	for (const pattern of ["{a,c}/**", "+(a|c)/**", "**/a/*.bpmn"]) {
		test(
			`grouped patterns: an unreadable folder that ${pattern} can reach still fails`,
			posixOnly,
			async () => {
				const root = project(
					{ deployResources: [pattern] },
					{
						"a/main.bpmn": BPMN("main"),
						"c/locked/z.bpmn": BPMN("z"),
					},
				);
				chmodSync(join(root, "c"), 0o000);
				try {
					assertFailsWith(
						await deployDryRun([root]),
						/Cannot read [^\n]*\/c\b/,
					);
				} finally {
					chmodSync(join(root, "c"), 0o755);
				}
			},
		);
	}

	test(
		"grouped patterns: an extglob spanning a / is checked conservatively; the error names the folder and an explicit !folder/ skips it",
		posixOnly,
		async () => {
			const files = {
				"a/x/main.bpmn": BPMN("main"),
				"c/locked/z.bpmn": BPMN("z"),
			};
			const conservative = project(
				{ deployResources: ["a/**", "@(a/x|b)/**"] },
				files,
			);
			chmodSync(join(conservative, "c"), 0o000);
			try {
				const result = await deployDryRun([conservative]);
				assertFailsWith(result, /Cannot read [^\n]*\/c\b/);
				assert.match(result.stderr, /!c\//);
			} finally {
				chmodSync(join(conservative, "c"), 0o755);
			}

			const excluded = createProject(
				join(tempDir, "excluded"),
				{ deployResources: ["a/**", "@(a/x|b)/**", "!c/"] },
				files,
			);
			chmodSync(join(excluded, "c"), 0o000);
			try {
				const result = await deployDryRun([excluded]);
				assert.strictEqual(result.status, 0, result.stderr);
			} finally {
				chmodSync(join(excluded, "c"), 0o755);
			}
		},
	);

	for (const [label, patterns, folder] of [
		[
			"a later positive pattern below an earlier !vendor/",
			["main.bpmn", "!vendor/", "vendor/keep.bpmn"],
			"vendor",
		],
		[
			"a positive pattern below the default target/ exclusion",
			["main.bpmn", "target/classes/**"],
			"target",
		],
		[
			"a positive pattern below the default node_modules/ exclusion",
			["main.bpmn", "node_modules/pkg/x.bpmn"],
			"node_modules",
		],
	] as const) {
		test(
			`folder exclusions: an unreadable folder is not skipped when ${label} can select inside it`,
			posixOnly,
			async () => {
				const root = project(
					{ deployResources: [...patterns] },
					{
						"main.bpmn": BPMN("main"),
						[`${folder}/keep.bpmn`]: BPMN("keep"),
					},
				);
				chmodSync(join(root, folder), 0o000);
				try {
					assertFailsWith(
						await deployDryRun([root]),
						new RegExp(`Cannot read [^\\n]*/${folder}\\b`),
					);
				} finally {
					chmodSync(join(root, folder), 0o755);
				}
			},
		);
	}

	test(
		"folder exclusions: an unreadable folder whose last matching pattern is ! and that no later pattern reaches is skipped",
		posixOnly,
		async () => {
			const root = project(
				{ deployResources: ["**/*.bpmn", "!vendor/"] },
				{
					"main.bpmn": BPMN("main"),
					"vendor/lib.bpmn": BPMN("lib"),
				},
			);
			chmodSync(join(root, "vendor"), 0o000);
			try {
				const result = await deployDryRun([root]);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.deepStrictEqual(result.names, ["main.bpmn"]);
			} finally {
				chmodSync(join(root, "vendor"), 0o755);
			}
		},
	);

	test("a selected file that cannot be read", posixOnly, async () => {
		const root = project(
			{ deployResources: ["resources/**"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"resources/secret.bpmn": BPMN("secret"),
			},
		);
		chmodSync(join(root, "resources", "secret.bpmn"), 0o000);
		try {
			assertFailsWith(await deployDryRun([root]), readError);
		} finally {
			chmodSync(join(root, "resources", "secret.bpmn"), 0o644);
		}
	});

	test("a dangling symlink is skipped, also when a pattern selects it", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const root = project(
			{ deployResources: ["resources/*.bpmn"] },
			{
				"resources/main.bpmn": BPMN("main"),
			},
		);
		symlinkSync(
			join(root, "missing.bpmn"),
			join(root, "resources", "link.bpmn"),
		);
		const result = await deployDryRun([root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(result.names, ["main.bpmn"]);
	});

	test("a selected file removed between the selection walk and the content read", async () => {
		const root = project(
			{ deployResources: ["resources/**"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"resources/vanishing.bpmn": BPMN("vanishing"),
			},
		);
		const result = await deployDryRun([root], {
			vanishOnRead: join(root, "resources", "vanishing.bpmn"),
		});
		assertFailsWith(result, readError);
	});
});

// ─── Specification: Camunda 8 version compatibility ─────────────────────────

describe("Spec: Camunda 8 version compatibility", () => {
	test('"c8ctl must not apply its existing <8.10 extension fallback when deployResources is present" — the selected set is submitted unchanged to an 8.8 cluster, with no version check', async () => {
		mock = await startMockCluster({ gatewayVersion: "8.8.0" });
		const root = project(
			{ deployResources: ["**/*.bpmn", "**/*.md"] },
			{
				"main.bpmn": BPMN("main"),
				"prompts/agent.md": "# prompt",
			},
		);
		const result = await deployTo(mock.baseUrl, [root]);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(mock.deployments, [["agent.md", "main.bpmn"]]);
		assert.strictEqual(mock.topologyCalls(), 0, "no capability check");
		assert.doesNotMatch(result.stderr, /Falling back to default extensions/);
	});

	test('"surface deployment errors as they do today" — AC: "unsupported resource types fail at the server"', async () => {
		mock = await startMockCluster({
			gatewayVersion: "8.8.0",
			rejectDeployments: true,
		});
		const root = project(
			{ deployResources: ["**/*.md"] },
			{
				"prompts/agent.md": "# prompt",
			},
		);
		const result = await deployTo(mock.baseUrl, [root]);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /Deployment failed/);
		assert.match(result.stderr, /INVALID_ARGUMENT/);
		assert.deepStrictEqual(mock.deployments, [["agent.md"]]);
	});

	test('AC: "missing deployResources preserves existing deployment behavior, including legacy projects and servers <8.10"', async () => {
		mock = await startMockCluster({ gatewayVersion: "8.8.0" });
		const root = project(
			{},
			{
				"main.bpmn": BPMN("main"),
				"prompts/agent.md": "# prompt",
			},
		);
		const modern = await deployTo(mock.baseUrl, [root, "--all-extensions"]);
		assert.strictEqual(modern.status, 0, modern.stderr);
		assert.match(modern.stderr, /Falling back to default extensions/);
		assert.strictEqual(mock.topologyCalls(), 1);

		const legacyRoot = join(tempDir, "legacy-pa");
		mkdirSync(legacyRoot);
		writeFileSync(join(legacyRoot, ".process-application"), "");
		writeProjectFile(legacyRoot, "legacy.bpmn", BPMN("legacy"));
		writeProjectFile(legacyRoot, "notes.md", "# notes");
		const legacy = await deployTo(mock.baseUrl, [legacyRoot]);
		assert.strictEqual(legacy.status, 0, legacy.stderr);

		assert.deepStrictEqual(mock.deployments, [["main.bpmn"], ["legacy.bpmn"]]);
	});
});

describe("deployment safety checks", () => {
	test("rejects duplicate multipart filenames before submitting a deployResources selection", async () => {
		mock = await startMockCluster();
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"folder-a/main.bpmn": BPMN("first-process"),
				"folder-b/main.bpmn": BPMN("second-process"),
			},
		);

		const result = await deployTo(mock.baseUrl, [root]);

		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stderr, /same multipart filename/i);
		assert.ok(
			result.stderr.includes("folder-a") && result.stderr.includes("folder-b"),
			`stderr should name both clashing files: ${result.stderr}`,
		);
		assert.deepStrictEqual(mock.deployments, []);
	});

	test("fails when the cluster reports fewer deployed resources than submitted files", async () => {
		mock = await startMockCluster({ reportedDeploymentCount: 1 });
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{
				"folder-a/process-a.bpmn": BPMN("process-a"),
				"folder-b/process-b.bpmn": BPMN("process-b"),
			},
		);

		const result = await deployTo(mock.baseUrl, [root]);

		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(
			result.stderr,
			/reported 1 deployed resource\(s\) for 2 submitted file\(s\)/,
		);
		assert.doesNotMatch(
			`${result.stdout}\n${result.stderr}`,
			/Deployment successful/,
		);
		assert.deepStrictEqual(mock.deployments, [
			["process-a.bpmn", "process-b.bpmn"],
		]);
	});

	test("fails when metadata omits a submitted file despite a matching response count", async () => {
		mock = await startMockCluster({
			reportedResourceNames: ["model.dmn", "model.dmn"],
		});
		const root = project(
			{ deployResources: ["**/*.bpmn", "**/*.dmn"] },
			{
				"model.dmn": "<definitions/>",
				"process.bpmn": BPMN("process"),
			},
		);

		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl },
			"deploy",
			root,
			"--yes",
		);

		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stderr, /missing metadata.*process\.bpmn/i);
		assert.doesNotMatch(
			`${result.stdout}\n${result.stderr}`,
			/Deployment successful/,
		);
		assert.deepStrictEqual(mock.deployments, [["model.dmn", "process.bpmn"]]);
	});

	test("accepts multiple deployment metadata items for one submitted file", async () => {
		mock = await startMockCluster({ reportedDeploymentCount: 2 });
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{ "main.bpmn": BPMN("first-process") },
		);

		const result = await deployTo(mock.baseUrl, [root]);

		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(mock.deployments, [["main.bpmn"]]);
	});

	test("decodes quoted-pair escapes in the mock's default response names", {
		skip:
			process.platform === "win32"
				? "Windows does not permit backslashes in file names"
				: false,
	}, async () => {
		mock = await startMockCluster();
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{ "folder/a\\\\\\\\b.bpmn": BPMN("process") },
		);

		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl },
			"deploy",
			root,
			"--yes",
		);

		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(mock.deployments, [["a\\\\\\\\b.bpmn"]]);
	});

	test("preserves UTF-8 filenames in mock deployment responses", async () => {
		mock = await startMockCluster();
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{ "folder/café.bpmn": BPMN("process") },
		);

		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl },
			"deploy",
			root,
			"--yes",
		);

		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(mock.deployments, [["café.bpmn"]]);
	});

	test("accepts cluster-decoded metadata names with four consecutive backslashes", {
		skip:
			process.platform === "win32"
				? "Windows does not permit backslashes in file names"
				: false,
	}, async () => {
		mock = await startMockCluster({ reportedResourceNames: ["a\\\\b.bpmn"] });
		const root = project(
			{ deployResources: ["**/*.bpmn"] },
			{ "folder/a\\\\\\\\b.bpmn": BPMN("process") },
		);

		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl },
			"deploy",
			root,
			"--yes",
		);

		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(mock.deployments, [["a\\\\\\\\b.bpmn"]]);
	});

	test("maps cluster-decoded metadata names with four consecutive backslashes to local resources", {
		skip:
			process.platform === "win32"
				? "Windows does not permit backslashes in file names"
				: false,
	}, async () => {
		mock = await startMockCluster({ reportedResourceNames: ["a\\\\b.dmn"] });
		const root = project(
			{ deployResources: ["**/*.dmn"] },
			{ "folder/a\\\\\\\\b.dmn": "<definitions/>" },
		);

		const result = await deployTo(mock.baseUrl, [root]);

		assert.strictEqual(result.status, 0, result.stderr);
		const decisionRequirementsRow = result.stdout
			.split("\n")
			.find((line) => line.includes("Decision Requirements"));
		assert.ok(
			decisionRequirementsRow?.includes("folder/a\\\\\\\\b.dmn"),
			`decoded metadata should map to the submitted file path: ${result.stdout}`,
		);
	});
});

// ─── --json deploy failures keep the stable code, field and problem ──────
describe("deploy --json failure carries the stable code", () => {
	const lastJson = (stderr: string): Record<string, unknown> => {
		const line = stderr
			.trim()
			.split("\n")
			.filter((l) => l.startsWith("{"))
			.find((l) => l.includes('"Deployment failed"'));
		assert.ok(line, stderr);
		return JSON.parse(line);
	};

	test("a rejected deployment prints a stable code", async () => {
		mock = await startMockCluster({
			gatewayVersion: "8.8.0",
			rejectDeployments: true,
		});
		const root = project({}, { "main.bpmn": BPMN("main") });
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl },
			"deploy",
			root,
			"--json",
		);
		assert.strictEqual(result.status, 1, result.stderr);
		const out = lastJson(result.stderr);
		assert.strictEqual(out.code, "deployment-rejected", result.stderr);
		assert.match(
			JSON.stringify(out.problem),
			/"title":"INVALID_ARGUMENT".*"status":400|"status":400.*"title":"INVALID_ARGUMENT"/,
			result.stderr,
		);
	});

	test("a failing OAuth endpoint prints field oAuthUrl", async () => {
		mock = await startMockCluster({ gatewayVersion: "8.8.0" });
		const root = project({}, { "main.bpmn": BPMN("main") });
		const result = await c8WithEnv(
			{
				CAMUNDA_BASE_URL: "http://127.0.0.1:9/v2",
				CAMUNDA_OAUTH_URL: `${mock.baseUrl}/oauth-unavailable`,
				CAMUNDA_CLIENT_ID: "client",
				CAMUNDA_CLIENT_SECRET: "secret",
				CAMUNDA_OAUTH_RETRY_MAX: "1",
				CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: "1",
			},
			"deploy",
			root,
			"--json",
		);
		assert.strictEqual(result.status, 1, result.stderr);
		const out = lastJson(result.stderr);
		assert.strictEqual(out.code, "connection-failed", result.stderr);
		assert.strictEqual(out.field, "oAuthUrl", result.stderr);
	});

	test("an unreachable cluster prints code connection-failed", async () => {
		const root = project({}, { "main.bpmn": BPMN("main") });
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: "http://127.0.0.1:9/v2" },
			"deploy",
			root,
			"--json",
		);
		assert.strictEqual(result.status, 1, result.stderr);
		assert.strictEqual(lastJson(result.stderr).code, "connection-failed");
	});
});
