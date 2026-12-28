/**
 * CLI behavioural tests for help commands.
 *
 * These tests exercise the full dispatch path by spawning the CLI
 * as a subprocess. They verify that help output is correct in both
 * text and JSON modes, for both top-level help and command-specific help.
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import packageJson from "../../package.json" with { type: "json" };
import { c8, c8WithEnv } from "../utils/cli.ts";
import { asyncSpawn, type SpawnResult } from "../utils/spawn.ts";

const CLI = "src/index.ts";

/**
 * Invoke the CLI with a writable data dir in text output mode.
 */
function c8text(dataDir: string, ...args: string[]): Promise<SpawnResult> {
	return asyncSpawn("node", ["--experimental-strip-types", CLI, ...args], {
		env: {
			...process.env,
			CAMUNDA_BASE_URL: "http://test-cluster/v2",
			HOME: "/tmp/c8ctl-test-nonexistent-home",
			C8CTL_DATA_DIR: dataDir,
		},
	});
}

describe("CLI behavioural: version output streams", () => {
	const cases = [
		{
			name: "persisted text",
			persistedMode: "text",
			envMode: "",
			flags: [],
			json: false,
		},
		{
			name: "explicit JSON",
			persistedMode: "text",
			envMode: "",
			flags: ["--json"],
			json: true,
		},
		{
			name: "persisted JSON",
			persistedMode: "json",
			envMode: "",
			flags: [],
			json: true,
		},
		{
			name: "environment JSON overrides persisted text",
			persistedMode: "text",
			envMode: "json",
			flags: [],
			json: true,
		},
		{
			name: "environment text overrides persisted JSON",
			persistedMode: "json",
			envMode: "text",
			flags: [],
			json: false,
		},
		{
			name: "explicit JSON overrides environment text",
			persistedMode: "text",
			envMode: "text",
			flags: ["--json"],
			json: true,
		},
		{
			name: "fields do not filter the text version",
			persistedMode: "text",
			envMode: "",
			flags: ["--fields", "unrelated"],
			json: false,
		},
		{
			name: "fields do not filter the JSON version",
			persistedMode: "json",
			envMode: "",
			flags: ["--fields", "unrelated"],
			json: true,
		},
	];

	for (const versionFlag of ["--version", "-v"]) {
		for (const scenario of cases) {
			test(`${versionFlag}: ${scenario.name}`, async () => {
				const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-version-test-"));
				const env = {
					C8CTL_DATA_DIR: dataDir,
					C8CTL_MODELER_DIR: dataDir,
					C8CTL_OUTPUT_MODE: "",
					CI: "1",
				};

				try {
					const setup = await c8WithEnv(env, "output", scenario.persistedMode);
					assert.strictEqual(setup.status, 0, setup.stderr);
					const sessionPath = join(dataDir, "session.json");
					const sessionBefore = readFileSync(sessionPath, "utf-8");

					const result = await c8WithEnv(
						{ ...env, C8CTL_OUTPUT_MODE: scenario.envMode },
						...scenario.flags,
						versionFlag,
					);
					const message = `c8ctl v${packageJson.version}`;
					const expected = scenario.json
						? JSON.stringify({ status: "info", message })
						: message;

					assert.strictEqual(result.status, 0, result.stderr);
					assert.strictEqual(result.stdout, `${expected}\n`);
					assert.strictEqual(result.stderr, "");
					assert.strictEqual(
						readFileSync(sessionPath, "utf-8"),
						sessionBefore,
						"version output must not change persisted preferences",
					);
				} finally {
					rmSync(dataDir, { recursive: true, force: true });
				}
			});
		}
	}
});

// ─── JSON mode help (default) ────────────────────────────────────────────────

describe("CLI behavioural: help (JSON mode)", () => {
	test("top-level help exits 0 and emits valid JSON", async () => {
		const result = await c8("help");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = JSON.parse(result.stdout);
		assert.ok(out.version, 'Expected "version" field');
		assert.ok(out.usage, 'Expected "usage" field');
		assert.strictEqual(out.level, "root");
		assert.ok(Array.isArray(out.children), 'Expected "children" array');
		assert.ok(Array.isArray(out.next), 'Expected "next" array');
	});

	test("help includes all major command verbs", async () => {
		const result = await c8("help");
		const out = JSON.parse(result.stdout);
		const verbs = out.children.map((c: { name: string }) => c.name);
		for (const verb of [
			"list",
			"search",
			"get",
			"create",
			"delete",
			"deploy",
			"cancel",
			"help",
		]) {
			assert.ok(
				verbs.includes(verb),
				`Expected verb "${verb}" in help commands`,
			);
		}
	});

	test("help includes resourceAliases", async () => {
		const result = await c8("help");
		const out = JSON.parse(result.stdout);
		assert.ok(out.resourceAliases, 'Expected "resourceAliases" object');
		assert.strictEqual(out.resourceAliases.pi, "process-instance(s)");
		assert.strictEqual(out.resourceAliases.pd, "process-definition(s)");
	});

	test("help includes global flags (with agent descriptions) and search flags", async () => {
		const result = await c8("help");
		const out = JSON.parse(result.stdout);
		const flags: { name: string; scope: string; agentDescription?: string }[] =
			out.flags;
		assert.ok(
			flags.some((f) => f.scope === "global"),
			"global flags",
		);
		assert.ok(
			flags.some((f) => f.scope === "search"),
			"search flags",
		);
		assert.ok(
			flags.some((f) => f.name === "--dry-run" && f.agentDescription),
			"agent description on --dry-run",
		);
	});

	test("--fields scope covers every success record with a key on stdout", async () => {
		const result = await c8("help", "--json");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const flags: { name: string; appliesTo?: string }[] = JSON.parse(
			result.stdout,
		).flags;
		const appliesTo = flags.find((f) => f.name === "--fields")?.appliesTo ?? "";
		assert.match(appliesTo, /\blist\/search\/get\b/);
		// The rule is general: commands are only examples of it.
		assert.match(appliesTo, /\bany success record with a key on stdout\b/);
		assert.match(appliesTo, /\be\.g\. create pi, run, upgrade plugin\b/);
	});

	test("command-specific help exits 0 and includes the verb", async () => {
		const result = await c8("help", "list");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = JSON.parse(result.stdout);
		assert.strictEqual(out.level, "verb");
		assert.strictEqual(out.command, "c8ctl list");
		assert.ok(Array.isArray(out.children), 'Expected "children" array');
	});

	test("help for search includes resources", async () => {
		const result = await c8("help", "search");
		const out = JSON.parse(result.stdout);
		assert.strictEqual(out.command, "c8ctl search");
		const names = out.children.map((c: { name: string }) => c.name);
		assert.ok(names.includes("pi"), 'Expected "pi" in search resources');
		assert.ok(names.includes("vars"), 'Expected "vars" in search resources');
	});

	test("help distinguishes mutating from non-mutating commands", async () => {
		const result = await c8("help");
		const out = JSON.parse(result.stdout);
		const list = out.children.find((c: { name: string }) => c.name === "list");
		const create = out.children.find(
			(c: { name: string }) => c.name === "create",
		);
		assert.strictEqual(list.mutating, false, "list should not be mutating");
		assert.strictEqual(create.mutating, true, "create should be mutating");
	});

	// Note: this test intentionally forces *text* output because JSON help does not render per-verb flag surfaces.
	test("Business ID is discoverable on every applicable command", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);

		try {
			for (const words of [
				["list", "pi"],
				["search", "pi"],
				["create", "pi"],
				["await", "pi"],
				["run"],
			]) {
				const verb = words.join(" ");
				const result = await c8text(dataDir, "help", ...words);
				assert.strictEqual(result.status, 0, `help ${verb}: ${result.stderr}`);
				assert.ok(
					result.stdout.includes("--businessId"),
					`Expected help ${verb} to include --businessId`,
				);
			}
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

// ─── text mode help ──────────────────────────────────────────────────────────

describe("CLI behavioural: help (text mode)", () => {
	let dataDir: string;

	test("top-level help in text mode exits 0 and contains usage line", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		// Set text mode via session file
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);

		const result = await c8text(dataDir, "help");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("Usage:"),
			'Expected "Usage:" in text help',
		);
		assert.ok(
			result.stdout.includes("Commands:"),
			'Expected "Commands:" in text help',
		);

		rmSync(dataDir, { recursive: true, force: true });
	});

	test("text help lists command verbs", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);

		const result = await c8text(dataDir, "help");
		assert.ok(result.stdout.includes("list"), 'Expected "list" verb');
		assert.ok(result.stdout.includes("search"), 'Expected "search" verb');
		assert.ok(result.stdout.includes("get"), 'Expected "get" verb');
		assert.ok(result.stdout.includes("deploy"), 'Expected "deploy" verb');

		rmSync(dataDir, { recursive: true, force: true });
	});

	test("command-specific help in text mode mentions the command", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);

		const result = await c8text(dataDir, "help", "search");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("search") || result.stderr.includes("search"),
			'Expected "search" in help output',
		);

		rmSync(dataDir, { recursive: true, force: true });
	});

	test("cluster help is rendered from the plugin metadata", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);
		try {
			// A bare `c8ctl cluster` asks the host for the same help.
			for (const args of [["help", "cluster"], ["cluster"]]) {
				const result = await c8text(dataDir, ...args);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				const output = result.stdout + result.stderr;
				for (const expected of [
					"Usage:",
					"c8ctl cluster start [<version>]",
					"c8ctl cluster delete <version>",
					"--c8-version",
					"--debug",
					"default: stable",
					"A <version> can be:",
					"Version aliases:",
					"Secrets and physical tenants:",
					"list-remote",
				]) {
					assert.ok(output.includes(expected), `missing "${expected}"`);
				}
				assert.match(output, /^\s+logs\s+.*\(alias: log\)$/m);
				assert.match(output, /^\s+stable\s+→/m);
				assert.match(output, /^\s+alpha\s+→/m);
				const stopLine = output
					.split("\n")
					.find((line) => line.includes("c8ctl cluster stop"));
				assert.ok(stopLine && !stopLine.includes("<version>"));
			}
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("feel and element-template help show required arguments in Usage", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);
		try {
			const cases: Array<[string, string[]]> = [
				["feel", ["c8ctl feel evaluate '<expression>'"]],
				[
					"element-template",
					[
						"c8ctl element-template search <query>",
						"c8ctl element-template info <template>",
						"c8ctl element-template get-properties <template> [<name>...]",
						"c8ctl element-template apply <template> <element-id> [<file.bpmn>]",
						"c8ctl element-template edit <element-id> [<file.bpmn>] --set name=value",
						"c8ctl element-template update <template-id> [<element-id>] [<file.bpmn>]",
						"c8ctl element-template get <template>",
						"c8ctl element-template sync",
					],
				],
			];
			for (const [command, expectedLines] of cases) {
				const result = await c8text(dataDir, "help", command);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				const usage = result.stdout.split("Usage:")[1] ?? "";
				const usageLines = usage
					.split("\n\n")[0]
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean);
				assert.deepStrictEqual(usageLines, expectedLines);
			}
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("cluster help JSON carries aliases, positionals and sections", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		try {
			const result = await c8text(dataDir, "help", "cluster", "--json");
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const json = JSON.parse(result.stdout);
			const logs = json.subcommands.find(
				(sub: { name: string }) => sub.name === "logs",
			);
			assert.deepStrictEqual(logs.aliases, ["log"]);
			const start = json.subcommands.find(
				(sub: { name: string }) => sub.name === "start",
			);
			assert.ok(start.positionals.startsWith("[<version>]"));
			const aliases = json.sections.find(
				(section: { title: string }) => section.title === "Version aliases",
			);
			assert.ok(aliases.lines.some((line: string) => line.includes("→")));
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("help for plugin command delegates to plugin (c8ctl help cluster)", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);

		const result = await c8text(dataDir, "help", "cluster");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const output = result.stdout + result.stderr;
		// The cluster plugin shows its own help — verify key sections appear
		assert.ok(
			output.includes("c8ctl cluster start"),
			"Expected cluster start usage",
		);
		assert.ok(
			output.includes("c8ctl cluster stop"),
			"Expected cluster stop usage",
		);
		assert.ok(output.includes("Subcommands:"), "Expected Subcommands section");
		assert.ok(output.includes("Examples:"), "Expected Examples section");
		// Must NOT show the "No detailed help available" fallback
		assert.ok(
			!output.includes("No detailed help available"),
			"Should not show fallback message",
		);

		rmSync(dataDir, { recursive: true, force: true });
	});

	test("help bpmn shows lint resource", async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);

		const result = await c8text(dataDir, "help", "bpmn");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const output = result.stdout + result.stderr;
		assert.ok(output.includes("lint"), "Expected lint resource");

		rmSync(dataDir, { recursive: true, force: true });
	});
});

describe("CLI behavioural: help --output", () => {
	function textDataDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-help-output-"));
		writeFileSync(
			join(dir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);
		return dir;
	}

	for (const args of [
		["help", "--output", "json"],
		["help", "--output=json"],
	]) {
		test(`'c8ctl ${args.join(" ")}' emits JSON top-level help`, async () => {
			const dataDir = textDataDir();
			try {
				const result = await c8text(dataDir, ...args);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				assert.ok(!result.stdout.includes("No detailed help available"));
				const parsed = JSON.parse(result.stdout);
				assert.ok(Array.isArray(parsed.children));
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	test("'c8ctl help list --output json' emits JSON command help", async () => {
		const dataDir = textDataDir();
		try {
			const result = await c8text(dataDir, "help", "list", "--output", "json");
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.strictEqual(JSON.parse(result.stdout).command, "c8ctl list");
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	function jsonDataDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-help-output-"));
		writeFileSync(
			join(dir, "session.json"),
			JSON.stringify({ outputMode: "json" }),
		);
		return dir;
	}

	for (const args of [
		["help", "--output", "text"],
		["help", "list", "--output", "text"],
	]) {
		test(`'c8ctl ${args.join(" ")}' overrides a JSON session with text`, async () => {
			const dataDir = jsonDataDir();
			try {
				const result = await c8text(dataDir, ...args);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				assert.throws(() => JSON.parse(result.stdout));
				assert.ok(result.stdout.length > 0);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	for (const args of [
		["help", "--json", "--output", "text"],
		["help", "list", "--json", "--output", "text"],
	]) {
		test(`'c8ctl ${args.join(" ")}': --json takes precedence`, async () => {
			const dataDir = textDataDir();
			try {
				const result = await c8text(dataDir, ...args);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				JSON.parse(result.stdout);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	test("global string flag values are not taken as the help topic", async () => {
		const dataDir = textDataDir();
		try {
			const result = await c8text(
				dataDir,
				"help",
				"--profile",
				"demo",
				"list",
				"--output",
				"json",
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.strictEqual(JSON.parse(result.stdout).command, "c8ctl list");
			const top = await c8text(
				dataDir,
				"help",
				"--fields",
				"children",
				"--output",
				"json",
			);
			assert.strictEqual(top.status, 0, `stderr: ${top.stderr}`);
			assert.ok(!`${top.stdout}${top.stderr}`.includes("No detailed help"));
			assert.ok(Array.isArray(JSON.parse(top.stdout).children));
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	for (const args of [
		["help", "--output"],
		["help", "list", "--output"],
	]) {
		test(`'c8ctl ${args.join(" ")}' rejects a missing value`, async () => {
			const dataDir = textDataDir();
			try {
				const result = await c8text(dataDir, ...args);
				assert.strictEqual(result.status, 1);
				assert.ok(result.stderr.includes("Invalid --output value"));
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	for (const args of [
		["help", "--output=json", "--output=yaml"],
		["help", "--output", "text", "--output", "json"],
	]) {
		test(`'c8ctl ${args.join(" ")}' rejects repeated --output`, async () => {
			const dataDir = textDataDir();
			try {
				const result = await c8text(dataDir, ...args);
				assert.strictEqual(result.status, 1);
				assert.ok(result.stderr.includes("--output may only be given once"));
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	test("'c8ctl help --output yaml' fails with a clear error", async () => {
		const dataDir = textDataDir();
		try {
			const result = await c8text(dataDir, "help", "--output", "yaml");
			assert.strictEqual(result.status, 1);
			assert.ok(result.stderr.includes("Invalid --output value: yaml"));
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("CLI behavioural: help topic pages in JSON mode", () => {
	for (const topic of ["env", "agents", "resources", "examples"]) {
		test(`'c8ctl help ${topic} --json' returns the topic page`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "c8ctl-help-topic-"));
			try {
				const result = await c8text(dir, "help", topic, "--json");
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				const out = JSON.parse(result.stdout);
				assert.strictEqual(out.topic, topic);
				assert.ok(typeof out.text === "string" && out.text.length > 0);
				assert.ok(!String(out.description ?? "").includes("No detailed help"));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});
