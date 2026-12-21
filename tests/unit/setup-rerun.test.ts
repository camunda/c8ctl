/**
 * Behavioural tests for `c8ctl setup` (c8ctl setup reruns and interactive prompts). Helpers live in
 * tests/utils/setup-cli.ts.
 *
 * The suite is split over three files because one file ran ~100 sequential
 * subprocess tests (each spawning nested CLI children) and was the long
 * pole of the unit run: under load it exceeded its time budget while the
 * other files finished. Separate files run in parallel test processes and
 * get their own isolated data directory.
 */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { isRecord } from "../../src/core/index.ts";
import { c8WithOptions } from "../utils/cli.ts";
import {
	BLUEPRINT_PROMPT_TEXT,
	BRAND_BLUE,
	ENVIRONMENT_PROMPT_TEXT,
	PROMPT_TEXT,
	runInteractive,
	runWithOrderedOutput,
	SETUP_GUIDE_URL,
	stepLine,
	stubbedExecution,
} from "../utils/setup-cli.ts";

describe("c8ctl setup reruns and interactive prompts", () => {
	test("a rerun reuses the existing blueprint project instead of failing", async () => {
		const stub = stubbedExecution();
		const ghCapture = join(stub.cwd, "gh-calls.jsonl");
		stub.options.env.C8CTL_SETUP_STUB_GH_CAPTURE = ghCapture;
		try {
			const first = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(first.status, 0, first.stderr);
			assert.ok(
				existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			const mcpConfigPath = join(stub.home, ".claude", ".claude.json");
			const mcpConfig = readFileSync(mcpConfigPath, "utf-8");
			utimesSync(mcpConfigPath, 1, 1);

			const second = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(second.status, 0, second.stderr);
			const out = stripVTControlCharacters(second.stdout + second.stderr);
			stepLine(out, "Create the blueprint project", "SUCCESS");
			assert.match(out, /already set up/);
			assert.strictEqual(readFileSync(mcpConfigPath, "utf-8"), mcpConfig);
			assert.strictEqual(statSync(mcpConfigPath).mtimeMs, 1000);
			const ghCalls = readFileSync(ghCapture, "utf-8")
				.trim()
				.split("\n")
				.map((line) => {
					const parsed: unknown = JSON.parse(line);
					assert.ok(Array.isArray(parsed));
					return parsed.map(String);
				});
			assert.deepStrictEqual(
				ghCalls.map((args) => args.slice(0, 4)),
				[
					["--version"],
					["skill", "list", "--agent", "claude-code"],
					["skill", "install", "camunda/skills", "--all"],
					["--version"],
					["skill", "list", "--agent", "claude-code"],
					["skill", "install", "camunda/skills"],
					["skill", "update", "--all", "--dir"],
				],
			);
			// No suffixed copies, ever.
			assert.ok(!existsSync(join(stub.cwd, "rocket-launch-1")));
			assert.ok(!existsSync(join(stub.cwd, "rocket-launch-2")));
		} finally {
			stub.cleanup();
		}
	});

	test("a rerun updates a drifted cluster MCP entry and still deploys", async () => {
		const stub = stubbedExecution();
		try {
			const first = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(first.status, 0, first.stderr);

			// Drift the entry the way a moved install does — setup wrote it
			// from a different c8ctl location — and re-run.
			const mcpConfigPath = join(stub.home, ".claude", ".claude.json");
			const drifted: unknown = JSON.parse(readFileSync(mcpConfigPath, "utf-8"));
			assert.ok(isRecord(drifted) && isRecord(drifted.mcpServers));
			const camunda = drifted.mcpServers.camunda;
			assert.ok(isRecord(camunda) && Array.isArray(camunda.args));
			camunda.args[0] =
				"/usr/local/lib/node_modules/@camunda8/cli/dist/index.js";
			writeFileSync(mcpConfigPath, JSON.stringify(drifted));

			const second = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(second.status, 0, second.stderr);
			const out = stripVTControlCharacters(second.stdout + second.stderr);
			stepLine(out, "Configure the cluster MCP server", "SUCCESS");
			stepLine(out, "Deploy and start the process", "WARNING");
		} finally {
			stub.cleanup();
		}
	});

	test("a failed scaffold skips the deploy step instead of failing it too", async () => {
		const stub = stubbedExecution();
		try {
			// The destination exists and is not empty, so scaffolding refuses.
			mkdirSync(join(stub.cwd, "rocket-launch"));
			writeFileSync(join(stub.cwd, "rocket-launch", "README.md"), "occupied\n");
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 1, result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Create the blueprint project", "ERROR");
			assert.match(out, /already exists and is not empty/);
			// The scaffold error's recovery hint is rendered, not swallowed.
			assert.match(out, /Choose an empty or new destination directory/);
			stepLine(out, "Deploy and start the process", "SKIPPED");
			assert.match(out, /needs: Create the blueprint project/);
			// One failed step, not two.
			assert.match(out, /Setup finished with 1 failed step/);
		} finally {
			stub.cleanup();
		}
	});

	test("a failed deploy prints the child diagnostics below its status line", async () => {
		const stub = stubbedExecution({ failStep: "deploy-blueprint" });
		try {
			const result = await runWithOrderedOutput(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 1, result.output);
			const out = stripVTControlCharacters(result.output);
			stepLine(out, "Deploy and start the process", "ERROR");
			// The deploy runs as a `c8ctl deploy` child whose diagnostics are
			// buffered and printed after the step's status line — they never
			// collide with the open title line or its spinner. Compared
			// against the completed [ERROR] line in the arrival-ordered
			// capture: the opening title also contains the step name.
			const statusAt = out.search(/Deploy and start the process \.+ \[ERROR\]/);
			assert.ok(statusAt !== -1, "completed status line missing");
			const diagnosticsAt = out.indexOf("✗ Deployment failed");
			assert.ok(
				diagnosticsAt > statusAt,
				"diagnostics must follow the status line",
			);
			// The child rendered the failure with its own indentation — the
			// step's dump re-indents those lines, so the child's two-space
			// problem detail never surfaces as a four-space summary line.
			assert.doesNotMatch(out, /^ {4}INVALID_ARGUMENT$/m);
			// No instance was started, so the box must not claim one is
			// running or deeplink one — only the Project/Guide references
			// remain.
			assert.doesNotMatch(out, /Process instance is running/);
			assert.doesNotMatch(out, /operate\/processes\//);
			assert.match(out, /Project: .*rocket-launch/);
		} finally {
			stub.cleanup();
		}
	});

	test("a failed skills install skips the deploy finale but not the independent MCP step", async () => {
		const capture = join(
			mkdtempSync(join(tmpdir(), "c8ctl-setup-capture-")),
			"capture.json",
		);
		const stub = stubbedExecution({ failStep: "install-skills", capture });
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 1, result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Install AI assistant skills", "ERROR");
			assert.match(out, /GitHub CLI failed to install Camunda skills/);
			// The independent MCP step still runs…
			stepLine(out, "Configure the cluster MCP server", "SUCCESS");
			// …but the finale only runs on a clean setup.
			stepLine(out, "Deploy and start the process", "SKIPPED");
			assert.match(out, /needs: all previous steps to succeed/);
			assert.ok(
				!existsSync(capture),
				"an instance was started despite the failed step",
			);
		} finally {
			stub.cleanup();
		}
	});

	test("Camunda skills installed by another tool do not fail the skills step or skip the deploy", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_UNMANAGED_SKILLS = "1";
		mkdirSync(join(stub.home, ".claude", "skills", "camunda-c8ctl"), {
			recursive: true,
		});
		try {
			const result = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Install AI assistant skills", "WARNING");
			stepLine(out, "Deploy and start the process", "WARNING");
			// The keep-notice is actionable, so it is not buffered away.
			assert.match(
				stripVTControlCharacters(result.stderr),
				/Kept 1 Camunda skill for Claude Code that another tool installed/,
			);
		} finally {
			stub.cleanup();
		}
	});

	test("interactive: toggling the cluster off disables the blueprint", async () => {
		// Space on the highlighted "Local cluster" row, then Enter. The
		// blueprint option is dependency-disabled, so no blueprint prompt.
		const stub = stubbedExecution();
		try {
			const result = await runInteractive(
				[{ waitFor: "Docs MCP server", keys: " \t\r" }],
				{
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const intro = stripVTControlCharacters(result.stderr);
			const guideIndex = intro.indexOf(`Setup guide: ${SETUP_GUIDE_URL}`);
			const promptIndex = intro.indexOf(PROMPT_TEXT);
			assert.ok(
				guideIndex >= 0 && guideIndex < promptIndex,
				"setup guide should print before the first interactive prompt",
			);
			assert.ok(result.stderr.includes(PROMPT_TEXT), "prompt not rendered");
			// Components are grouped: section headers precede their options.
			// Scoped to the prompt: the inventory above it names components too.
			const menu = intro.slice(promptIndex);
			assert.match(menu, /^ {2}Essentials$/m);
			assert.match(menu, /^ {2}AI-assisted development$/m);
			assert.ok(
				menu.indexOf("Essentials") < menu.indexOf("Local cluster"),
				"the Essentials header does not precede its options",
			);
			assert.ok(
				menu.indexOf("AI-assisted development") <
					menu.indexOf("AI assistant skills"),
				"the AI-assisted development header does not precede its options",
			);
			assert.ok(
				!result.stderr.includes(BLUEPRINT_PROMPT_TEXT),
				"blueprint prompt should not render when the cluster is off",
			);
			assert.match(
				stripVTControlCharacters(result.stderr),
				/Example project.*⚠ requires the local cluster/,
			);
			// The cluster MCP server depends on the cluster the same way.
			assert.match(
				stripVTControlCharacters(result.stderr),
				/Cluster MCP server.*⚠ requires the local cluster/,
			);
			assert.ok(
				result.stderr.includes(BRAND_BLUE),
				"banner is not brand-colored",
			);
			// stdout is piped here: output must stay plain text even though
			// the session is interactive and the banner on stderr is colored.
			assert.strictEqual(
				result.stdout,
				stripVTControlCharacters(result.stdout),
			);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			// Every unselected or dependency-disabled step is reported with
			// its reason and a command that can complete it later.
			stepLine(out, "Start the local cluster", "SKIPPED");
			stepLine(out, "Create the blueprint project", "SKIPPED");
			stepLine(out, "Deploy and start the process", "SKIPPED");
			stepLine(out, "Configure the cluster MCP server", "SKIPPED");
			stepLine(out, "Configure the docs MCP server", "SKIPPED");
			assert.match(out, /This step requires the local cluster/);
			assert.match(out, /Next: c8ctl cluster start/);
			assert.match(out, /Next: c8ctl setup --yes/);
			assert.match(out, /Next: c8ctl mcp install --profile local/);
			stepLine(out, "Install Desktop Modeler", "REUSED");
			stepLine(out, "Install AI assistant skills", "SUCCESS");
			assert.match(out, /Follow up on skipped or warned steps:/);
			assert.match(out, /Setup finished: 3 completed, 5 skipped\./);
			// No blueprint project without the cluster.
			assert.ok(!existsSync(join(stub.cwd, "rocket-launch")));
		} finally {
			stub.cleanup();
		}
	});

	test("interactive terminal updates the cluster download line in place", async () => {
		const stub = stubbedExecution({ progress: true });
		try {
			const result = await runInteractive(
				[
					{
						waitFor: "Docs MCP server",
						// Keep this test focused on cluster progress, not the
						// later Modeler install and other setup components.
						keys: "\x1b[B \x1b[B \x1b[B \x1b[B \t\r",
					},
				],
				{
					nodeArgs: stub.options.nodeArgs,
					env: {
						...stub.options.env,
						C8CTL_FAKE_TTY_STDOUT: "true",
					},
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			assert.ok(
				result.stdout.includes(
					"\r\x1b[K  Downloading Camunda 8.10 for darwin: 43%",
				),
				JSON.stringify(result.stdout),
			);
			assert.ok(
				result.stdout.includes("\r\x1b[K  Downloaded Camunda 8.10 for darwin"),
			);
			assert.ok(!result.stdout.includes("\x1eC8CTL_PROGRESS_V1"));
			const output = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(output, "Install Desktop Modeler", "SKIPPED");
			stepLine(output, "Create the blueprint project", "SKIPPED");
			stepLine(output, "Deploy and start the process", "SKIPPED");
			stepLine(output, "Install AI assistant skills", "SKIPPED");
			stepLine(output, "Configure the cluster MCP server", "SKIPPED");
			stepLine(output, "Configure the docs MCP server", "SKIPPED");
		} finally {
			stub.cleanup();
		}
	});

	test("interactive: defaults run the whole setup end to end", async () => {
		const stub = stubbedExecution();
		try {
			const result = await runInteractive(
				[{ waitFor: "Docs MCP server", keys: "\t\r" }],
				{
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			assert.ok(result.stderr.includes(PROMPT_TEXT), "prompt not rendered");
			assert.doesNotMatch(
				result.stderr,
				new RegExp(BLUEPRINT_PROMPT_TEXT),
				"setup should not ask a second blueprint question",
			);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Check prerequisites", "SUCCESS");
			stepLine(out, "Deploy and start the process", "WARNING");
			assert.match(
				out,
				/Setup finished with warnings: 1 warning, 6 completed, 1 skipped\./,
			);
			assert.ok(
				existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			assert.strictEqual((out.match(/What's next/g) ?? []).length, 1);
			assert.match(
				out,
				/Watch it:\s+http:\/\/localhost:8080\/operate\/processes\/2251799813686751/,
			);
			assert.doesNotMatch(out, /Start a worker in your language/);
		} finally {
			stub.cleanup();
		}
	});

	test("interactive: can stop after preflight warnings without changing anything", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_GH_VERSION = "2.94.0";
		try {
			const result = await runInteractive(
				[
					{ waitFor: PROMPT_TEXT, keys: " \x1b[B \t\r" },
					{ waitFor: ENVIRONMENT_PROMPT_TEXT, keys: "\r" },
				],
				{
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.match(out, /GitHub CLI 2\.94\.0/);
			assert.match(out, /Cancelled — nothing was changed\./);
			assert.doesNotMatch(out, /Start the local cluster/);
			assert.ok(!existsSync(join(stub.cwd, "rocket-launch")));
		} finally {
			stub.cleanup();
		}
	});

	test("interactive: preflight reports a data directory under a regular file", async () => {
		const stub = stubbedExecution();
		const parentFile = join(stub.home, "not-a-dir");
		writeFileSync(parentFile, "");
		stub.options.env.C8CTL_DATA_DIR = join(parentFile, "data");
		try {
			const result = await runInteractive(
				[
					{ waitFor: PROMPT_TEXT, keys: " \x1b[B \t\r" },
					{ waitFor: ENVIRONMENT_PROMPT_TEXT, keys: "\r" },
				],
				{
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			assert.strictEqual(result.status, 0, out);
			assert.match(out, /c8ctl data directory/);
			assert.match(out, /Set C8CTL_DATA_DIR to a directory you can write to\./);
			assert.match(out, /Cancelled — nothing was changed\./);
			assert.doesNotMatch(out, /Unexpected error/);
			assert.ok(!existsSync(join(stub.cwd, "rocket-launch")));
		} finally {
			stub.cleanup();
		}
	});

	test("interactive: can continue after preflight warnings", async () => {
		const stub = stubbedExecution();
		stub.options.env.C8CTL_SETUP_STUB_GH_VERSION = "2.94.0";
		try {
			const result = await runInteractive(
				[
					{ waitFor: PROMPT_TEXT, keys: " \x1b[B \t\r" },
					{ waitFor: ENVIRONMENT_PROMPT_TEXT, keys: "y\r" },
				],
				{
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Install AI assistant skills", "SKIPPED");
			assert.match(out, /Reason: GitHub CLI 2\.94\.0 is installed/);
		} finally {
			stub.cleanup();
		}
	});

	test("interactive terminal with --json never prompts and prints the plan", async () => {
		const result = await runInteractive(
			[{ waitFor: PROMPT_TEXT, keys: "\x1b" }],
			{ args: ["--json"] },
		);
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		assert.doesNotMatch(result.stderr, new RegExp(PROMPT_TEXT));
		const payload = JSON.parse(result.stdout);
		assert.strictEqual(payload.command, "setup");
		assert.strictEqual(payload.preview, true);
		assert.strictEqual(payload.steps.length, 8);
	});

	test("interactive: Escape cancels without printing a plan", async () => {
		const result = await runInteractive([
			{ waitFor: "Docs MCP server", keys: "\x1b" },
		]);
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		assert.match(result.stdout, /Cancelled — nothing was changed\./);
		assert.doesNotMatch(result.stdout, /Check prerequisites/);
	});

	test("interactive: without a blueprint the box suggests the first run", async () => {
		const stub = stubbedExecution();
		try {
			const result = await runInteractive(
				// Down, down to "Example project", space to deselect, then
				// Tab to the submit button and Enter to confirm.
				[{ waitFor: "Docs MCP server", keys: "\x1b[B\x1b[B \t\r" }],
				{
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(result.status, 0, result.stderr + result.stdout);
			assert.ok(
				!result.stderr.includes(BLUEPRINT_PROMPT_TEXT),
				"blueprint prompt should not render when the blueprint is off",
			);
			const out = stripVTControlCharacters(result.stdout + result.stderr);
			stepLine(out, "Start the local cluster", "SUCCESS");
			stepLine(out, "Create the blueprint project", "SKIPPED");
			stepLine(out, "Deploy and start the process", "SKIPPED");
			assert.match(out, /Next: c8ctl setup --yes/);
			// No blueprint, but the cluster runs: point at the first process
			// run instead of leaving the user at a bare Operate link.
			assert.match(out, /Run your first process:/);
			assert.match(out, /c8ctl use tenant "<default>"/);
			assert.match(out, /c8ctl run my-process\.bpmn --profile local/);
			assert.doesNotMatch(out, /&&/);
			assert.match(out, /re-run "c8ctl setup" and include the example project/);
			assert.match(
				out,
				/Operate: http:\/\/localhost:8080\/operate \(demo\/demo\)/,
			);
		} finally {
			stub.cleanup();
		}
	});
});
