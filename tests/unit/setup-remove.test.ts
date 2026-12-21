/**
 * Behavioural tests for `c8ctl setup` (c8ctl setup --remove). Helpers live in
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
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { isRecord } from "../../src/core/index.ts";
import { c8WithOptions } from "../utils/cli.ts";
import {
	plantC8RunInstall,
	runInteractive,
	stubbedExecution,
	vscodeMcpConfigPath,
} from "../utils/setup-cli.ts";

describe("c8ctl setup --remove", () => {
	test("--remove previews setup-owned files and requires confirmation", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintDir = join(stub.cwd, "rocket-launch");
			const editedBlueprint = join(blueprintDir, "rocket-launch.bpmn");
			writeFileSync(editedBlueprint, "user edits\n");
			writeFileSync(join(blueprintDir, "notes.txt"), "keep this file\n");

			const mcpConfigPath = join(stub.home, ".claude", ".claude.json");
			const mcpConfig: unknown = JSON.parse(
				readFileSync(mcpConfigPath, "utf-8"),
			);
			assert.ok(isRecord(mcpConfig) && isRecord(mcpConfig.mcpServers));
			mcpConfig.mcpServers.personal = { url: "https://example.invalid/mcp" };
			writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig));

			const preview = await c8WithOptions(stub.options, "setup", "--remove");
			assert.strictEqual(preview.status, 0, preview.stderr + preview.stdout);
			assert.match(preview.stdout, /Setup removal preview/);
			assert.match(preview.stdout, /camunda.*\.claude\.json/);
			assert.match(preview.stdout, /camunda-docs/);
			assert.match(preview.stdout, /camunda-c8ctl/);
			assert.match(preview.stdout, /rocket-launch\.bpmn/);
			assert.match(
				preview.stdout,
				/Remove the Camunda Modeler app bundle at \/Applications\/Camunda Modeler\.app/,
			);
			assert.match(preview.stdout, /local edits/i);
			assert.match(preview.stdout, /Nothing was removed/);
			assert.ok(existsSync(editedBlueprint));
			assert.ok(existsSync(join(blueprintDir, ".c8ctl-blueprint.json")));
			assert.ok(
				existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
			assert.ok(isRecord(mcpConfig.mcpServers.camunda));

			const removed = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removed.status, 0, removed.stderr + removed.stdout);
			assert.match(removed.stdout, /Setup removal finished/);
			assert.doesNotMatch(removed.stdout, /nothing was removed/i);
			assert.match(removed.stdout, /Removed Camunda Modeler from/);
			assert.match(removed.stdout, /Removed Camunda skill "camunda-c8ctl"/);
			assert.ok(!existsSync(editedBlueprint));
			assert.ok(!existsSync(join(blueprintDir, ".c8ctl-blueprint.json")));
			assert.ok(existsSync(join(blueprintDir, "notes.txt")));
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(mcpConfigPath, "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) && isRecord(remainingConfig.mcpServers),
			);
			assert.deepStrictEqual(remainingConfig.mcpServers, {
				personal: { url: "https://example.invalid/mcp" },
			});
		} finally {
			stub.cleanup();
		}
	});

	test("--remove keeps a same-named skill path added after the preview", async () => {
		const stub = stubbedExecution();
		try {
			const skillRoot = join(stub.home, ".claude", "skills");
			const firstSkillPath = join(skillRoot, "camunda-c8ctl");
			const alternateConfig = join(stub.home, ".claude-alt");
			const secondSkillPath = join(alternateConfig, "skills", "camunda-c8ctl");
			const lateSkillPath = join(
				alternateConfig,
				"skills",
				"later",
				"camunda-c8ctl",
			);
			for (const skillPath of [
				firstSkillPath,
				secondSkillPath,
				lateSkillPath,
			]) {
				mkdirSync(skillPath, { recursive: true });
				writeFileSync(join(skillPath, "SKILL.md"), "# Camunda c8ctl\n");
			}
			writeFileSync(join(skillRoot, ".c8ctl-installed"), "camunda-c8ctl\n");
			stub.options.env.CLAUDE_CONFIG_DIR = alternateConfig;
			stub.options.env.C8CTL_SETUP_STUB_SKILL_SECOND_PATH = secondSkillPath;
			stub.options.env.C8CTL_SETUP_STUB_SKILL_APPEAR_AFTER_FIRST_LIST =
				lateSkillPath;
			stub.options.env.C8CTL_SETUP_STUB_SKILL_APPEAR_STATE = join(
				stub.cwd,
				"skill-appeared.state",
			);
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";

			const result = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.equal(result.status, 0, result.stderr + result.stdout);
			assert.ok(!result.stdout.includes(lateSkillPath));
			assert.ok(!existsSync(firstSkillPath));
			assert.ok(!existsSync(secondSkillPath));
			assert.ok(existsSync(lateSkillPath));
		} finally {
			stub.cleanup();
		}
	});

	test("--remove does not report an MCP conflict as removed after the preview", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			const mcpConfigPath = join(stub.home, ".claude", ".claude.json");
			stub.options.env.C8CTL_SETUP_STUB_MCP_CONFLICT_PATH = mcpConfigPath;

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Could not remove MCP configuration/);
			assert.doesNotMatch(output, /Removed MCP server "camunda"/);

			const remaining: unknown = JSON.parse(
				readFileSync(mcpConfigPath, "utf-8"),
			);
			assert.ok(
				isRecord(remaining) &&
					isRecord(remaining.mcpServers) &&
					isRecord(remaining.mcpServers.camunda),
			);
			assert.deepStrictEqual(remaining.mcpServers.camunda, {
				url: "https://foreign.example.invalid/mcp",
			});
		} finally {
			stub.cleanup();
		}
	});

	test("skips skill discovery when no user skills directory exists", async () => {
		const stub = stubbedExecution({ failStep: "list-skills" });
		const ghCapture = join(stub.cwd, "gh-calls.jsonl");
		stub.options.env.C8CTL_SETUP_STUB_GH_CAPTURE = ghCapture;
		try {
			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 0, removal.stderr + removal.stdout);
			assert.ok(!existsSync(ghCapture));
		} finally {
			stub.cleanup();
		}
	});

	test("continues removing known setup artifacts when skill discovery fails", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			stub.options.env.C8CTL_SETUP_STUB_FAIL = "list-skills";
			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 1, removal.stderr + removal.stdout);
			assert.match(
				`${removal.stderr}\n${removal.stdout}`,
				/Could not inspect Camunda skills for claude-code/,
			);
			assert.ok(
				existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", ".c8ctl-blueprint.json")),
			);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) && isRecord(remainingConfig.mcpServers),
			);
			assert.ok(!Object.hasOwn(remainingConfig.mcpServers, "camunda"));
			assert.ok(!Object.hasOwn(remainingConfig.mcpServers, "camunda-docs"));
		} finally {
			stub.cleanup();
		}
	});

	test("continues removal when MCP inspection fails for other harnesses", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const cursorConfigPath = join(stub.home, ".cursor", "mcp.json");
			mkdirSync(join(stub.home, ".cursor"), { recursive: true });
			writeFileSync(cursorConfigPath, "{");

			const vscodeConfigPath = vscodeMcpConfigPath(stub.home);
			mkdirSync(dirname(vscodeConfigPath), { recursive: true });
			writeFileSync(vscodeConfigPath, JSON.stringify({ servers: [] }));

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Could not inspect MCP configuration for cursor/);
			assert.match(output, /Could not inspect MCP configuration for vscode/);
			assert.strictEqual(readFileSync(cursorConfigPath, "utf-8"), "{");
			assert.strictEqual(
				readFileSync(vscodeConfigPath, "utf-8"),
				JSON.stringify({ servers: [] }),
			);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) && isRecord(remainingConfig.mcpServers),
			);
			assert.ok(!Object.hasOwn(remainingConfig.mcpServers, "camunda"));
		} finally {
			stub.cleanup();
		}
	});

	test("ignores EACCES and EPERM for child blueprint markers", async () => {
		for (const errorCode of ["EACCES", "EPERM"]) {
			const stub = stubbedExecution();
			try {
				stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
				const blueprintDirectory = join(stub.cwd, "rocket-launch");
				mkdirSync(blueprintDirectory);
				writeFileSync(
					join(blueprintDirectory, ".c8ctl-blueprint.json"),
					JSON.stringify({
						id: "rocket-launch",
						files: ["rocket-launch.bpmn"],
					}),
				);
				writeFileSync(
					join(blueprintDirectory, "rocket-launch.bpmn"),
					"<definitions />\n",
				);

				const unreadableDirectory = join(stub.cwd, "locked");
				mkdirSync(unreadableDirectory);
				stub.options.env.C8CTL_SETUP_STUB_MARKER_PATH = join(
					"locked",
					".c8ctl-blueprint.json",
				);
				stub.options.env.C8CTL_SETUP_STUB_MARKER_ERROR = errorCode;

				const removal = await c8WithOptions(
					stub.options,
					"setup",
					"--remove",
					"--yes",
				);
				const output = `${removal.stderr}\n${removal.stdout}`;
				assert.strictEqual(removal.status, 0, output);
				assert.match(output, /Removed Rocket Launch blueprint files/);
				assert.doesNotMatch(output, /Could not inspect setup blueprint marker/);
				assert.ok(existsSync(unreadableDirectory));
				assert.ok(!existsSync(join(blueprintDirectory, "rocket-launch.bpmn")));
				assert.ok(
					!existsSync(join(blueprintDirectory, ".c8ctl-blueprint.json")),
				);
			} finally {
				stub.cleanup();
			}
		}
	});

	test("reports EACCES and EPERM for the current-directory blueprint marker", async () => {
		for (const errorCode of ["EACCES", "EPERM"]) {
			const stub = stubbedExecution();
			try {
				stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
				const markerPath = join(stub.cwd, ".c8ctl-blueprint.json");
				const marker = JSON.stringify({
					id: "rocket-launch",
					files: ["rocket-launch.bpmn"],
				});
				writeFileSync(markerPath, marker);
				stub.options.env.C8CTL_SETUP_STUB_MARKER_PATH = ".c8ctl-blueprint.json";
				stub.options.env.C8CTL_SETUP_STUB_MARKER_ERROR = errorCode;

				const removal = await c8WithOptions(
					stub.options,
					"setup",
					"--remove",
					"--yes",
				);
				const output = `${removal.stderr}\n${removal.stdout}`;
				assert.strictEqual(removal.status, 1, output);
				assert.match(
					output,
					/Warning: Could not inspect setup blueprint marker/,
				);
				assert.strictEqual(readFileSync(markerPath, "utf-8"), marker);
			} finally {
				stub.cleanup();
			}
		}
	});

	test("continues cleanup when blueprint marker inspection fails", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const malformedMarkerPath = join(stub.cwd, ".c8ctl-blueprint.json");
			writeFileSync(malformedMarkerPath, "{");
			const retiredDirectory = join(stub.cwd, "retired-blueprint");
			mkdirSync(retiredDirectory);
			writeFileSync(join(retiredDirectory, "README.md"), "# Retired\n");
			writeFileSync(
				join(retiredDirectory, ".c8ctl-blueprint.json"),
				JSON.stringify({ id: "retired-blueprint", files: ["README.md"] }),
			);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.strictEqual(
				(
					output.match(/Warning: Could not inspect setup blueprint marker/g) ??
					[]
				).length,
				1,
				output,
			);
			assert.match(output, /Removed MCP server "camunda"/);
			assert.match(output, /Removed Camunda skill "camunda-c8ctl"/);
			assert.match(output, /Removed retired-blueprint blueprint files/);
			assert.strictEqual(readFileSync(malformedMarkerPath, "utf-8"), "{");
			assert.ok(!existsSync(join(retiredDirectory, "README.md")));
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", ".c8ctl-blueprint.json")),
			);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) && isRecord(remainingConfig.mcpServers),
			);
			assert.ok(!Object.hasOwn(remainingConfig.mcpServers, "camunda"));
		} finally {
			stub.cleanup();
		}
	});

	test("continues cleanup when blueprint directory enumeration fails", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintDirectory = join(stub.cwd, "rocket-launch");
			const removal = await c8WithOptions(
				{
					...stub.options,
					cwd: blueprintDirectory,
					env: {
						...stub.options.env,
						C8CTL_SETUP_STUB_FAIL: "list-blueprint-directories",
					},
				},
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /stubbed blueprint directory listing failure/);
			assert.match(output, /Removed MCP server "camunda"/);
			assert.match(output, /Removed Rocket Launch blueprint files/);
			assert.ok(!existsSync(join(blueprintDirectory, "rocket-launch.bpmn")));
			assert.ok(!existsSync(join(blueprintDirectory, ".c8ctl-blueprint.json")));
		} finally {
			stub.cleanup();
		}
	});

	test("reports blueprint inspection failures when no artifacts are removable", async () => {
		const stub = stubbedExecution();
		try {
			const malformedMarkerPath = join(stub.cwd, ".c8ctl-blueprint.json");
			writeFileSync(malformedMarkerPath, "{");
			// Without a managed Modeler installation there is nothing to
			// remove at all — the empty-preview path stays reachable.
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Warning: Could not inspect setup blueprint marker/);
			assert.match(output, /No setup-managed components were found/);
			assert.doesNotMatch(output, /Camunda Modeler/);
			assert.strictEqual(readFileSync(malformedMarkerPath, "utf-8"), "{");
		} finally {
			stub.cleanup();
		}
	});

	test("omits Modeler from the preview when no managed installation exists", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 0, output);
			assert.doesNotMatch(output, /Modeler/);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("continues the remaining removals when the modeler removal child fails", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			stub.options.env.C8CTL_SETUP_STUB_FAIL = "remove-modeler";

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Could not remove Camunda Desktop Modeler/);
			// The other removals still ran.
			assert.match(output, /Removed Camunda skill "camunda-c8ctl"/);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("fails an otherwise empty removal when the Modeler probe fails", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_FAIL = "probe-modeler";

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(
				output,
				/Warning: Could not inspect the Camunda Desktop Modeler installation/,
			);
			assert.match(output, /No setup-managed components were found/);
		} finally {
			stub.cleanup();
		}
	});

	test("fails an otherwise empty removal when the Modeler probe response is malformed", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "malformed";

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(
				output,
				/Warning: Could not inspect the Camunda Desktop Modeler installation:.*invalid response/,
			);
			assert.match(output, /No setup-managed components were found/);
		} finally {
			stub.cleanup();
		}
	});

	test("fails removal when the Modeler probe omits its target", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "malformed-target";

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(
				output,
				/invalid response: expected a "removalTarget" object with nonempty "method" and "path"/,
			);
			assert.doesNotMatch(output, /Removed Camunda Modeler/);
		} finally {
			stub.cleanup();
		}
	});

	test("preserves foreign MCP entries while removing setup-owned artifacts", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const mcpConfigPath = join(stub.home, ".claude", ".claude.json");
			const mcpConfig: unknown = JSON.parse(
				readFileSync(mcpConfigPath, "utf-8"),
			);
			assert.ok(isRecord(mcpConfig) && isRecord(mcpConfig.mcpServers));
			const foreignDocs = {
				type: "http",
				url: "https://example.invalid/mcp",
			};
			mcpConfig.mcpServers["camunda-docs"] = foreignDocs;
			writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig));

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 0, removal.stderr + removal.stdout);
			assert.match(
				removal.stdout,
				/Preserved foreign MCP server "camunda-docs"/,
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(mcpConfigPath, "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) && isRecord(remainingConfig.mcpServers),
			);
			assert.ok(!Object.hasOwn(remainingConfig.mcpServers, "camunda"));
			assert.deepStrictEqual(
				remainingConfig.mcpServers["camunda-docs"],
				foreignDocs,
			);
		} finally {
			stub.cleanup();
		}
	});

	test("coalesces removals when harness configs share a target", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(
				stub.options,
				"setup",
				"--yes",
				"--docs-mcp",
			);
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const claudeConfigPath = join(stub.home, ".claude", ".claude.json");
			const claudeConfig: unknown = JSON.parse(
				readFileSync(claudeConfigPath, "utf-8"),
			);
			assert.ok(isRecord(claudeConfig) && isRecord(claudeConfig.mcpServers));
			claudeConfig.mcpServers.personal = {
				url: "https://personal.example.invalid/mcp",
			};
			claudeConfig.servers = {
				camunda: {
					command: process.execPath,
					args: ["index.ts", "mcp-proxy", "--profile", "local"],
					env: { C8CTL_DATA_DIR: join(stub.home, "data") },
				},
				"camunda-docs": {
					type: "http",
					url: "https://camunda-docs.mcp.kapa.ai",
				},
				personal: { url: "https://other.example.invalid/mcp" },
			};
			writeFileSync(claudeConfigPath, JSON.stringify(claudeConfig));

			const vscodeConfigPath = vscodeMcpConfigPath(stub.home);
			mkdirSync(dirname(vscodeConfigPath), { recursive: true });
			symlinkSync(claudeConfigPath, vscodeConfigPath, "file");

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 0, removal.stderr + removal.stdout);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(claudeConfigPath, "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) &&
					isRecord(remainingConfig.mcpServers) &&
					isRecord(remainingConfig.servers),
			);
			assert.deepStrictEqual(remainingConfig.mcpServers, {
				personal: { url: "https://personal.example.invalid/mcp" },
			});
			assert.deepStrictEqual(remainingConfig.servers, {
				personal: { url: "https://other.example.invalid/mcp" },
			});
		} finally {
			stub.cleanup();
		}
	});

	test("removal JSON and dry-run only preview, and the retired --stop-cluster flag errors", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			plantC8RunInstall(stub.c8runCache, "8.10.0");
			const installDir = join(stub.c8runCache, "c8run-8.10.0");
			const dataDir = join(stub.c8runCache, "c8run-8.10.0", "camunda-data");

			const blueprintFile = join(
				stub.cwd,
				"rocket-launch",
				"rocket-launch.bpmn",
			);
			const skillDirectory = join(
				stub.home,
				".claude",
				"skills",
				"camunda-c8ctl",
			);
			const jsonPreview = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--json",
			);
			assert.strictEqual(jsonPreview.status, 0, jsonPreview.stderr);
			const jsonPayload: unknown = JSON.parse(jsonPreview.stdout);
			assert.ok(isRecord(jsonPayload) && Array.isArray(jsonPayload.items));
			assert.strictEqual(jsonPayload.preview, true);
			const clusterItem = jsonPayload.items.find(
				(item: unknown) => isRecord(item) && item.type === "local-cluster",
			);
			assert.ok(isRecord(clusterItem));
			assert.strictEqual(clusterItem.action, "remove");
			assert.deepStrictEqual(clusterItem.versions, ["8.10.0"]);
			assert.ok(existsSync(blueprintFile));
			assert.ok(existsSync(skillDirectory));
			assert.ok(existsSync(installDir));
			assert.ok(existsSync(dataDir));

			const dryRun = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--dry-run",
			);
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			const dryRunPayload: unknown = JSON.parse(dryRun.stdout);
			assert.ok(isRecord(dryRunPayload));
			assert.strictEqual(dryRunPayload.dryRun, true);
			assert.strictEqual(dryRunPayload.preview, true);
			assert.ok(existsSync(blueprintFile));
			assert.ok(existsSync(skillDirectory));
			assert.ok(existsSync(installDir));

			const preview = await c8WithOptions(stub.options, "setup", "--remove");
			assert.strictEqual(preview.status, 0, preview.stderr + preview.stdout);
			assert.match(
				preview.stdout,
				/Stop the local cluster and remove Camunda 8 Run 8\.10\.0/,
			);
			assert.match(
				preview.stdout,
				/Run "c8ctl setup --remove --yes" to confirm/,
			);
			assert.ok(existsSync(blueprintFile));
			assert.ok(existsSync(skillDirectory));
			assert.ok(existsSync(installDir));

			const retired = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--stop-cluster",
				"--yes",
			);
			assert.strictEqual(retired.status, 1);
			assert.match(`${retired.stderr}\n${retired.stdout}`, /--stop-cluster/);
			assert.ok(existsSync(blueprintFile));
			assert.ok(existsSync(installDir));

			const retiredAlone = await c8WithOptions(
				stub.options,
				"setup",
				"--stop-cluster",
			);
			assert.strictEqual(retiredAlone.status, 1);
			assert.match(
				`${retiredAlone.stderr}\n${retiredAlone.stdout}`,
				/--stop-cluster/,
			);

			const removed = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removed.status, 0, removed.stderr + removed.stdout);
			assert.match(removed.stdout, /Stopped local Camunda 8 cluster/);
			assert.match(removed.stdout, /deleted: camunda-data/);
			assert.match(removed.stdout, /Version 8\.10\.0 has been deleted/);
			assert.ok(!existsSync(blueprintFile));
			assert.ok(!existsSync(skillDirectory));
			assert.ok(!existsSync(installDir));
			assert.ok(!existsSync(dataDir));
		} finally {
			stub.cleanup();
		}
	});

	test("continues the remaining removals when cluster teardown fails", async () => {
		const stub = stubbedExecution({ failStep: "delete-cluster" });
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			plantC8RunInstall(stub.c8runCache, "8.10.0");
			const installDir = join(stub.c8runCache, "c8run-8.10.0");

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Stopped local Camunda 8 cluster/);
			assert.match(output, /deleted: camunda-data/);
			assert.match(output, /Could not remove Camunda 8 Run 8\.10\.0/);
			// The binary survives its failed delete; the other teardowns ran.
			assert.ok(existsSync(installDir));
			assert.ok(!existsSync(join(installDir, "camunda-data")));
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("removes a partial cluster installation whose binary is missing", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			// A launcher deleted while runtime data remains: the install dir
			// survives without a c8run binary.
			const installDir = join(stub.c8runCache, "c8run-8.10.0");
			mkdirSync(join(installDir, "camunda-data"), { recursive: true });
			writeFileSync(join(installDir, "camunda-data", "state.json"), "{}");

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 0, output);
			assert.match(
				output,
				/Stop the local cluster and remove Camunda 8 Run 8\.10\.0/,
			);
			assert.match(output, /deleted: camunda-data/);
			assert.ok(!existsSync(installDir));
		} finally {
			stub.cleanup();
		}
	});

	test("stops a running cluster whose install directory is gone", async () => {
		const stub = stubbedExecution({ clusterUp: true });
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			// Nothing planted: the install dir was deleted out from under a
			// running cluster, so only the owner's status still sees it.

			const preview = await c8WithOptions(stub.options, "setup", "--remove");
			assert.strictEqual(preview.status, 0, preview.stderr + preview.stdout);
			assert.match(preview.stdout, /Stop the local cluster/);
			assert.doesNotMatch(preview.stdout, /remove Camunda 8 Run/);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 0, output);
			assert.match(output, /Stopped local Camunda 8 cluster/);
			assert.match(output, /Setup removal finished/);
		} finally {
			stub.cleanup();
		}
	});

	test("stops the confirmed running version after its install directory is gone", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			// The fake start never creates an install dir, so the owner's
			// durable record (the marker) is the only trace of the running
			// 8.10 — the status probe still attributes the version.

			const preview = await c8WithOptions(stub.options, "setup", "--remove");
			assert.strictEqual(preview.status, 0, preview.stderr + preview.stdout);
			assert.match(preview.stdout, /Stop the local cluster/);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 0, output);
			assert.match(output, /Stopped local Camunda 8 cluster/);
			assert.match(output, /Setup removal finished/);
		} finally {
			stub.cleanup();
		}
	});

	test("stops an orphaned running cluster when another version is installed", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			plantC8RunInstall(stub.c8runCache, "8.9.0");

			const preview = await c8WithOptions(stub.options, "setup", "--remove");
			assert.strictEqual(preview.status, 0, preview.stderr + preview.stdout);
			assert.match(
				preview.stdout,
				/Stop the local cluster and remove Camunda 8 Run 8\.9\.0/,
			);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 0, output);
			assert.match(output, /Stopped local Camunda 8 cluster/);
			assert.doesNotMatch(output, /was not in the removal preview/);
			assert.ok(!existsSync(join(stub.c8runCache, "c8run-8.9.0")));
			assert.ok(!existsSync(join(stub.c8runCache, "cluster.running")));
		} finally {
			stub.cleanup();
		}
	});

	test("purges the durable-marker version before deleting multiple installs", async () => {
		const stub = stubbedExecution({
			clusterUp: true,
			failStep: "delete-cluster",
		});
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			plantC8RunInstall(stub.c8runCache, "8.9.0", "8.10.0");
			writeFileSync(join(stub.c8runCache, "cluster.running"), "8.9.0");

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Stopped local Camunda 8 cluster/);
			assert.match(output, /Purged runtime data for 8\.9\.0/);
			assert.match(output, /Could not remove Camunda 8 Run 8\.9\.0/);
			assert.ok(existsSync(join(stub.c8runCache, "c8run-8.9.0")));
			assert.ok(
				!existsSync(join(stub.c8runCache, "c8run-8.9.0", "camunda-data")),
			);
			assert.ok(
				!existsSync(
					join(stub.c8runCache, "c8run-8.9.0", "camunda-zeebe-8.9.0", "data"),
				),
			);
			assert.ok(
				!existsSync(join(stub.c8runCache, "c8run-8.10.0", "camunda-data")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("preserves the cluster installation when its preview status probe fails", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			plantC8RunInstall(stub.c8runCache, "8.10.0");
			const installDir = join(stub.c8runCache, "c8run-8.10.0");
			const dataDir = join(installDir, "camunda-data");

			stub.options.env.C8CTL_SETUP_STUB_FAIL = "probe-cluster-status";
			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /stubbed cluster status failure diagnostics/);
			// A failed preview cannot promise teardown of a potentially
			// running cluster, including its runtime data and binary.
			assert.doesNotMatch(
				output,
				/Stop the local cluster and remove Camunda 8 Run/,
			);
			assert.doesNotMatch(output, /Stopped local Camunda 8 cluster/);
			assert.doesNotMatch(output, /Purged runtime data for 8\.10\.0/);
			assert.ok(existsSync(installDir));
			assert.ok(existsSync(join(dataDir, "state.json")));
			assert.ok(
				existsSync(
					join(installDir, "camunda-zeebe-8.10.0", "data", "raft.json"),
				),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("continues version cleanup when the post-confirmation status probe fails", async () => {
		const stub = stubbedExecution();
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);
			plantC8RunInstall(stub.c8runCache, "8.10.0");

			stub.options.env.C8CTL_SETUP_STUB_FAIL =
				"probe-cluster-status-after-first-probe";
			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /cluster status probe failed/);
			// The initial probe confirmed the preview. If the second probe
			// fails, stop is refused but cleanup of the confirmed version
			// remains independent.
			assert.doesNotMatch(output, /Stopped local Camunda 8 cluster/);
			assert.match(output, /Purged runtime data for 8\.10\.0/);
			assert.ok(!existsSync(join(stub.c8runCache, "c8run-8.10.0")));
		} finally {
			stub.cleanup();
		}
	});

	test("keeps a cluster version installed and started after the preview", async () => {
		const stub = stubbedExecution({ clusterUp: true });
		try {
			stub.options.env.C8CTL_SETUP_STUB_MODELER = "absent";
			plantC8RunInstall(stub.c8runCache, "8.10.0");

			// The preview covers 8.10.0; while the confirmation prompt is open,
			// 8.11.0 appears and is the version now running.
			const result = await runInteractive(
				[
					{
						waitFor: "Remove the listed setup components?",
						beforeKeys: () => plantC8RunInstall(stub.c8runCache, "8.11.0"),
						keys: "\x1b[B\r",
					},
				],
				{
					args: ["--remove"],
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			const output = `${result.stderr}\n${result.stdout}`;
			assert.strictEqual(result.status, 1, output);
			assert.match(
				output,
				/Camunda 8 Run 8\.11\.0 is running but was not in the removal preview/,
			);
			// The unpreviewed running version keeps its binary and its data…
			const unpreviewed = join(stub.c8runCache, "c8run-8.11.0");
			assert.ok(existsSync(unpreviewed));
			assert.ok(existsSync(join(unpreviewed, "camunda-data")));
			// …while the previewed one is purged and deleted.
			assert.ok(!existsSync(join(stub.c8runCache, "c8run-8.10.0")));
		} finally {
			stub.cleanup();
		}
	});

	test("interactive removal asks before changing setup artifacts", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintFile = join(
				stub.cwd,
				"rocket-launch",
				"rocket-launch.bpmn",
			);
			const cancelled = await runInteractive(
				[
					{
						waitFor: "Remove the listed setup components?",
						keys: "\x1b",
					},
				],
				{
					args: ["--remove"],
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(
				cancelled.status,
				0,
				cancelled.stderr + cancelled.stdout,
			);
			assert.match(cancelled.stdout, /Cancelled — nothing was removed/);
			assert.ok(existsSync(blueprintFile));

			const confirmed = await runInteractive(
				[
					{
						waitFor: "Remove the listed setup components?",
						keys: "\x1b[B\r",
					},
				],
				{
					args: ["--remove"],
					nodeArgs: stub.options.nodeArgs,
					env: stub.options.env,
					cwd: stub.cwd,
				},
			);
			assert.strictEqual(
				confirmed.status,
				0,
				confirmed.stderr + confirmed.stdout,
			);
			assert.match(confirmed.stdout, /Setup removal finished/);
			assert.doesNotMatch(confirmed.stdout, /nothing was removed/i);
			assert.ok(!existsSync(blueprintFile));
		} finally {
			stub.cleanup();
		}
	});

	test("keeps the empty blueprint directory when removal runs from that directory", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintDirectory = join(stub.cwd, "rocket-launch");
			const removed = await c8WithOptions(
				{ ...stub.options, cwd: blueprintDirectory },
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removed.status, 0, removed.stderr + removed.stdout);
			assert.ok(existsSync(blueprintDirectory));
			assert.deepStrictEqual(readdirSync(blueprintDirectory), []);
			assert.match(
				removed.stdout,
				/because it is the current working directory/,
			);
		} finally {
			stub.cleanup();
		}
	});

	test("fails on marker-listed directories while continuing other cleanup", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintFile = join(
				stub.cwd,
				"rocket-launch",
				"rocket-launch.bpmn",
			);
			rmSync(blueprintFile);
			mkdirSync(blueprintFile);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 1, removal.stderr + removal.stdout);
			assert.match(
				`${removal.stderr}\n${removal.stdout}`,
				/Could not remove the .* blueprint/,
			);
			assert.ok(existsSync(blueprintFile));
			assert.ok(
				existsSync(join(stub.cwd, "rocket-launch", ".c8ctl-blueprint.json")),
			);
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("does not prune directories reached through symlink ancestors", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintDirectory = join(stub.cwd, "rocket-launch");
			const outsideDirectory = join(stub.cwd, "outside");
			const nestedDirectory = join(outsideDirectory, "nested");
			mkdirSync(nestedDirectory, { recursive: true });
			const markerPath = join(blueprintDirectory, ".c8ctl-blueprint.json");
			const marker: unknown = JSON.parse(readFileSync(markerPath, "utf-8"));
			assert.ok(isRecord(marker) && Array.isArray(marker.files));
			assert.ok(typeof marker.id === "string");
			const files = marker.files.filter(
				(file: unknown): file is string => typeof file === "string",
			);
			files.push("linked/nested/file.txt");
			writeFileSync(markerPath, JSON.stringify({ id: marker.id, files }));
			symlinkSync(
				outsideDirectory,
				join(blueprintDirectory, "linked"),
				process.platform === "win32" ? "junction" : "dir",
			);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 1, removal.stderr + removal.stdout);
			assert.match(
				`${removal.stderr}\n${removal.stdout}`,
				/Could not remove the .* blueprint/,
			);
			assert.ok(existsSync(nestedDirectory));
			assert.ok(existsSync(join(blueprintDirectory, "linked")));
			assert.ok(existsSync(markerPath));
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("preserves an out-of-scope skill while removing other setup artifacts", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const outsideSkill = join(stub.cwd, "outside", "camunda-c8ctl");
			mkdirSync(outsideSkill, { recursive: true });
			const outsideFile = join(outsideSkill, "SKILL.md");
			writeFileSync(outsideFile, "preserve this file\n");
			stub.options.env.C8CTL_SETUP_STUB_SKILL_PATH = outsideSkill;

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			assert.strictEqual(removal.status, 1);
			assert.match(
				removal.stderr,
				/outside the claude-code user skills directory/,
			);
			assert.ok(existsSync(outsideFile));
			assert.ok(
				existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", "rocket-launch.bpmn")),
			);
			assert.ok(
				!existsSync(join(stub.cwd, "rocket-launch", ".c8ctl-blueprint.json")),
			);
		} finally {
			stub.cleanup();
		}
	});

	test("removal rejects blueprint markers that escape the project directory", async () => {
		const stub = stubbedExecution();
		try {
			const installed = await c8WithOptions(stub.options, "setup", "--yes");
			assert.strictEqual(
				installed.status,
				0,
				installed.stderr + installed.stdout,
			);

			const blueprintDirectory = join(stub.cwd, "rocket-launch");
			const outsideFile = join(stub.cwd, "keep.txt");
			writeFileSync(outsideFile, "preserve this file\n");
			writeFileSync(
				join(blueprintDirectory, ".c8ctl-blueprint.json"),
				JSON.stringify({
					id: "rocket-launch",
					files: ["../keep.txt"],
				}),
			);

			const removal = await c8WithOptions(
				stub.options,
				"setup",
				"--remove",
				"--yes",
			);
			const output = `${removal.stderr}\n${removal.stdout}`;
			assert.strictEqual(removal.status, 1, output);
			assert.match(output, /Could not inspect setup blueprint marker/);
			assert.match(output, /file list is invalid/);
			assert.ok(existsSync(outsideFile));
			assert.ok(existsSync(join(blueprintDirectory, "rocket-launch.bpmn")));
			assert.ok(existsSync(join(blueprintDirectory, ".c8ctl-blueprint.json")));
			assert.ok(
				!existsSync(join(stub.home, ".claude", "skills", "camunda-c8ctl")),
			);

			const remainingConfig: unknown = JSON.parse(
				readFileSync(join(stub.home, ".claude", ".claude.json"), "utf-8"),
			);
			assert.ok(
				isRecord(remainingConfig) && isRecord(remainingConfig.mcpServers),
			);
			assert.ok(!Object.hasOwn(remainingConfig.mcpServers, "camunda"));
		} finally {
			stub.cleanup();
		}
	});
});
