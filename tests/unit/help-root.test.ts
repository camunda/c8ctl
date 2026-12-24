/**
 * Short root help, topic pages and help size budgets.
 */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import { c8ctl } from "../../src/core/runtime.ts";
import { COMMAND_REGISTRY } from "../../src/framework/command-registry.ts";
import type { PluginCommandInfo } from "../../src/framework/plugins/plugin-loader.ts";
import {
	HELP_COMMAND_GROUPS,
	HELP_TOPICS,
	ROOT_HELP_BUDGET_BYTES,
	renderExamplesTopic,
	renderHelpTopic,
	renderRootHelp,
	showCommandHelp,
	showHelp,
} from "../../src/framework/ui/help.ts";
import { sanitizeTerminalText } from "../../src/utils/index.ts";

/** Cap for every topic page (except examples) and every `help <verb>`. */
const PAGE_BUDGET_BYTES = 16 * 1024;
/** Cap for `help examples` (all built-in examples). */
const EXAMPLES_BUDGET_BYTES = 16 * 1024;
/**
 * Cap for the generated API namespaces' help, which lists their operations
 * (per-level scoping is https://github.com/camunda/c8ctl/issues/1194).
 */
const API_NAMESPACE_BUDGET_BYTES = 32 * 1024;
/** Cap for `help all`, the full reference. */
const FULL_BUDGET_BYTES = 64 * 1024;

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

function fakePlugins(n: number): PluginCommandInfo[] {
	return Array.from({ length: n }, (_, i) => ({
		commandName: `fake-command-${i}`,
		pluginName: `c8ctl-plugin-fake-${i}`,
		pluginVersion: "1.0.0",
		description: `A fake plugin command number ${i} with a long description`,
		examples: [
			{ command: `c8ctl fake-command-${i} run`, description: "Run it" },
		],
	}));
}

describe("short root help", () => {
	let out: string[];
	let originalLog: typeof console.log;
	let originalMode: typeof c8ctl.outputMode;

	beforeEach(() => {
		out = [];
		originalLog = console.log;
		originalMode = c8ctl.outputMode;
		c8ctl.outputMode = "text";
		console.log = (...args: unknown[]) => {
			out.push(args.join(" "));
		};
	});
	afterEach(() => {
		console.log = originalLog;
		c8ctl.outputMode = originalMode;
	});

	const capture = async (fn: () => void | Promise<void>): Promise<string> => {
		out.length = 0;
		await fn();
		return out.join("\n");
	};

	test("root help text fits the 2.5 KB budget", async () => {
		const root = await capture(() => showHelp());
		assert.ok(
			bytes(root) <= ROOT_HELP_BUDGET_BYTES,
			`root help is ${bytes(root)} bytes`,
		);
		assert.strictEqual(ROOT_HELP_BUDGET_BYTES, 2560);
		assert.ok(!root.includes("Examples:"), "no examples at the root");
	});

	test("root size does not grow with the number of loaded plugins", () => {
		const sizes = [0, 7, 50, 500].map((n) =>
			bytes(
				renderRootHelp(
					"1.0.0",
					fakePlugins(n).map((p) => p.commandName),
					fakePlugins(n).map((p) => `ext-${p.commandName}`),
				),
			),
		);
		for (const size of sizes) assert.ok(size <= ROOT_HELP_BUDGET_BYTES);
		// Only the "+N more" counts differ (a few digits), not the plugin list.
		assert.ok(sizes[3] - sizes[1] <= 4, `sizes: ${sizes.join(", ")}`);
		const root = renderRootHelp(
			"1.0.0",
			fakePlugins(50).map((p) => p.commandName),
		);
		assert.ok(!root.includes("long description"), "no plugin summaries");
		assert.ok(root.includes("+44 more"));
	});

	test("root size does not grow with the length of plugin or extension names", () => {
		const long = (n: number, prefix: string) =>
			Array.from({ length: n }, (_, i) => `${prefix}-${"x".repeat(400)}-${i}`);
		for (const n of [1, 3, 50]) {
			const root = renderRootHelp("1.0.0", long(n, "p"), long(n, "e"));
			assert.ok(
				bytes(root) <= ROOT_HELP_BUDGET_BYTES,
				`${n} long names: ${bytes(root)} bytes`,
			);
			assert.ok(root.includes(`+${n} more`), `${n} long names counted`);
		}
	});

	test("help examples with an unknown target fails in JSON mode too", async () => {
		c8ctl.outputMode = "json";
		const original = process.exitCode;
		const errors: string[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args.join(" "));
		};
		try {
			await capture(() =>
				showCommandHelp("examples", ["no-such-thing"], { topic: true }),
			);
			assert.strictEqual(process.exitCode, 1);
			assert.ok(!out.join("\n").includes("No detailed help available"));
		} finally {
			console.error = originalError;
			process.exitCode = original;
		}
	});

	test("JSON topic pages answer with the page text", async () => {
		c8ctl.outputMode = "json";
		for (const name of ["env", "agents", "resources", "examples"]) {
			const page = await capture(() => showCommandHelp(name));
			assert.ok(page.includes(`"topic"`), name);
		}
	});

	test("every built-in verb is reachable from a root group, exactly once", () => {
		const grouped = HELP_COMMAND_GROUPS.flatMap((g) => g.verbs);
		assert.deepStrictEqual(
			[...grouped].sort(),
			Object.keys(COMMAND_REGISTRY).sort(),
		);
		const root = renderRootHelp("1.0.0", []);
		for (const verb of grouped) {
			assert.match(root, new RegExp(`(^| )${verb}( |$)`, "m"), verb);
		}
		assert.ok(root.includes("c8ctl help <verb>"));
		assert.ok(root.includes("c8ctl <verb> <resource> --help"));
	});

	test("every topic page is named at the root, renders, and fits its cap", async () => {
		const root = renderRootHelp("1.0.0", []);
		for (const { name } of HELP_TOPICS) {
			assert.ok(root.includes(`c8ctl help ${name}`), name);
			const page = await capture(() => showCommandHelp(name));
			assert.ok(page.trim().length > 0, `help ${name} is empty`);
			const cap =
				name === "all"
					? FULL_BUDGET_BYTES
					: name === "examples"
						? EXAMPLES_BUDGET_BYTES
						: PAGE_BUDGET_BYTES;
			assert.ok(bytes(page) <= cap, `help ${name} is ${bytes(page)} bytes`);
		}
	});

	test("every `help <verb>` fits its cap", async () => {
		for (const verb of Object.keys(COMMAND_REGISTRY)) {
			const page = await capture(() => showCommandHelp(verb));
			assert.ok(page.length > 0, verb);
			const cap =
				verb === "cluster-api" || verb === "hub" || verb === "console"
					? API_NAMESPACE_BUDGET_BYTES
					: PAGE_BUDGET_BYTES;
			assert.ok(bytes(page) <= cap, `help ${verb} is ${bytes(page)} bytes`);
		}
	});

	test("help all prints the full reference", async () => {
		const page = await capture(() => showCommandHelp("all"));
		assert.ok(page.includes("Examples:"));
		assert.ok(page.includes("Environment Variables:"));
		assert.ok(page.includes("Agent Flags"));
	});

	test("help examples <verb|plugin> scopes the examples", () => {
		const deploy = renderExamplesTopic("deploy", []);
		assert.ok(deploy?.includes("c8ctl deploy"));
		assert.ok(!deploy?.includes("c8ctl list"));
		const plugins = fakePlugins(2);
		const all = renderExamplesTopic(undefined, plugins);
		assert.ok(!all?.includes("fake-command-0 run"), "plugin examples move out");
		assert.ok(all?.includes("c8ctl help examples <plugin>"));
		const one = renderExamplesTopic("c8ctl-plugin-fake-1", plugins);
		assert.ok(one?.includes("c8ctl fake-command-1 run"));
		assert.ok(!one?.includes("fake-command-0"));
		assert.strictEqual(
			renderExamplesTopic("no-such-thing", plugins),
			undefined,
		);
	});

	test("help examples strips escape sequences from plugin examples", () => {
		const plugins = fakePlugins(1).map((p) => ({
			...p,
			examples: [
				{
					command: "c8ctl evil \u001b]0;X\u0007run",
					description: "Do \u001b[31mthings\u001b[0m",
				},
			],
		}));
		// The raw page (what --json returns) keeps the original text.
		const page = renderHelpTopic("examples", plugins[0].pluginName, plugins);
		assert.ok(page?.includes("\u001b]0;X\u0007"));
		// The terminal output is sanitized.
		const out = sanitizeTerminalText(page ?? "");
		assert.ok(out.includes("c8ctl evil run"));
		assert.ok(out.includes("Do things"));
		assert.ok(!out.includes("\u001b"));
		assert.ok(!out.includes("\u0007"));
	});

	test("root help strips escape sequences from plugin and extension names", () => {
		const out = renderRootHelp(
			"1.0.0",
			["evil\u001b]52;c;SGk=\u0007cmd"],
			["ext\u001b[31m1"],
		);
		assert.ok(out.includes("evilcmd"));
		assert.ok(out.includes("ext1"));
		assert.ok(!out.includes("\u001b"));
	});

	test("env, agents and resources topics carry the moved sections", async () => {
		assert.ok(
			(await capture(() => showCommandHelp("env"))).includes(
				"CAMUNDA_BASE_URL",
			),
		);
		const agents = await capture(() => showCommandHelp("agents"));
		assert.ok(agents.includes("--fields"));
		assert.ok(agents.includes("--dry-run"));
		assert.ok(
			(await capture(() => showCommandHelp("resources"))).includes("pi"),
		);
	});
});
