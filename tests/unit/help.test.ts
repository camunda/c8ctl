/**
 * Unit tests for help module
 */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import { c8ctl } from "../../src/core/runtime.ts";
import { GLOBAL_FLAGS } from "../../src/framework/command-registry.ts";
import {
	getVersion,
	resolvePluginSections,
	showCommandHelp,
	showFullHelp,
	showVerbResources,
	showVersion,
} from "../../src/framework/ui/help.ts";
import { buildVerbHelp } from "../../src/framework/ui/help-levels.ts";
import { c8 } from "../utils/cli.ts";
import { isRecord } from "../utils/guards.ts";

/**
 * Show a verb's help and then the help of each of its resources, like a
 * user drilling down (`help list`, then `list pi --help`, …). Verb help
 * lists resources only (#1194); their flags live one level down.
 */
async function showVerbDrillDown(verb: string): Promise<void> {
	await showCommandHelp(verb);
	const level = buildVerbHelp(verb);
	for (const child of level?.json.children ?? []) {
		await showCommandHelp(verb, [child.name]);
	}
}

describe("Help Module", () => {
	let consoleLogSpy: string[];
	let originalLog: typeof console.log;
	let originalOutputMode: typeof c8ctl.outputMode;

	beforeEach(() => {
		consoleLogSpy = [];
		originalLog = console.log;
		originalOutputMode = c8ctl.outputMode;
		c8ctl.outputMode = "text";

		console.log = (...args: unknown[]) => {
			consoleLogSpy.push(args.join(" "));
		};
	});

	afterEach(() => {
		console.log = originalLog;
		c8ctl.outputMode = originalOutputMode;
	});

	test("getVersion returns package version", async () => {
		const version = getVersion();
		assert.ok(version);
		assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
	});

	test("showVersion outputs version", async () => {
		showVersion();

		assert.strictEqual(consoleLogSpy.length, 1);
		assert.ok(consoleLogSpy[0].includes("c8ctl"));
		assert.ok(consoleLogSpy[0].includes("v"));
	});

	test("showHelp outputs full help text", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");

		// Check for key sections
		assert.ok(output.includes("c8ctl - Camunda 8 CLI"));
		assert.ok(output.includes("Usage:"));
		assert.ok(output.includes("Commands:"));
		assert.ok(output.includes("Flags:"));

		// Check for main commands
		assert.ok(output.includes("list"));
		assert.ok(output.includes("get"));
		assert.ok(output.includes("create"));
		assert.ok(output.includes("await"));
		assert.ok(output.includes("deploy"));
		assert.ok(output.includes("run"));
		assert.ok(output.includes("load"));
		assert.ok(output.includes("unload"));

		// Check for aliases
		assert.ok(output.includes("pi"));
		assert.ok(output.includes("ut"));
		assert.ok(output.includes("inc"));
		assert.ok(output.includes("msg"));

		// Check for global flags only (per #321 — command-specific flags belong
		// in `c8ctl help <verb>`, not the top-level Flags section).
		assert.ok(output.includes("--profile"));
		assert.ok(output.includes("--version"));
		assert.ok(output.includes("--help"));
		assert.ok(output.includes("--dry-run"));
		assert.ok(output.includes("--verbose"));
		assert.ok(output.includes("--fields"));
		// Search flags still render in their dedicated Search Flags section.
		assert.ok(output.includes("--sortBy"));
		assert.ok(output.includes("--asc"));
		assert.ok(output.includes("--desc"));
		assert.ok(output.includes("--limit"));

		// Check for case-insensitive search flags
		assert.ok(output.includes("--iname"));
		assert.ok(output.includes("--iid"));
		assert.ok(output.includes("--iassignee"));
		assert.ok(output.includes("--ierrorMessage"));
		assert.ok(output.includes("--itype"));
		assert.ok(output.includes("--ivalue"));

		// Check for date range filter flags
		assert.ok(output.includes("--between"));
		assert.ok(output.includes("--dateField"));

		// Check for verbose flag
		assert.ok(output.includes("--verbose"));
	});

	test("showVerbResources shows resources for list", async () => {
		showVerbResources("list");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl list"));
		assert.ok(output.includes("process-instance"));
		assert.ok(output.includes("user-task"));
		assert.ok(output.includes("incident"));
		assert.ok(output.includes("jobs"));
		assert.ok(output.includes("profile"));
		assert.ok(output.includes("plugin"));
	});

	test("showVerbResources shows resources for get", async () => {
		showVerbResources("get");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl get"));
		assert.ok(output.includes("process-instance"));
		assert.ok(output.includes("incident"));
		assert.ok(output.includes("topology"));
		assert.ok(output.includes("form"));
	});

	test("showVerbResources shows resources for create", async () => {
		showVerbResources("create");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl create"));
		assert.ok(output.includes("process-instance"));
	});

	test("showVerbResources shows resources for complete", async () => {
		showVerbResources("complete");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl complete"));
		assert.ok(output.includes("user-task"));
		assert.ok(output.includes("job"));
	});

	test("showVerbResources shows resources for await", async () => {
		showVerbResources("await");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl await"));
		assert.ok(output.includes("process-instance"));
	});

	test("showVerbResources shows resources for use", async () => {
		showVerbResources("use");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl use"));
		assert.ok(output.includes("profile"));
		assert.ok(output.includes("tenant"));
	});

	test("showVerbResources shows resources for output", async () => {
		showVerbResources("output");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl output"));
		assert.ok(output.includes("json"));
		assert.ok(output.includes("text"));
	});

	test("showVerbResources handles unknown verb", async () => {
		showVerbResources("unknown");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("Unknown command"));
		assert.ok(output.includes("c8ctl help"));
	});

	test("showVerbResources shows resources for load", async () => {
		showVerbResources("load");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl load"));
		assert.ok(output.includes("plugin"));
	});

	test("showVerbResources shows resources for unload", async () => {
		showVerbResources("unload");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl unload"));
		assert.ok(output.includes("plugin"));
	});

	test("showVerbResources shows resources for upgrade", async () => {
		showVerbResources("upgrade");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl upgrade"));
		assert.ok(output.includes("plugin"));
	});

	test("showVerbResources shows resources for downgrade", async () => {
		showVerbResources("downgrade");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl downgrade"));
		assert.ok(output.includes("plugin"));
	});

	test("showVerbResources shows resources for init", async () => {
		showVerbResources("init");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl init"));
		assert.ok(output.includes("plugin"));
	});

	test("showVerbResources shows resources for completion", async () => {
		showVerbResources("completion");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl completion"));
		assert.ok(output.includes("bash"));
		assert.ok(output.includes("zsh"));
		assert.ok(output.includes("fish"));
	});

	test("showVerbResources shows argument placeholder for run (resources: [], requiresResource: true)", async () => {
		showVerbResources("run");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl run"), "should show usage line");
		assert.ok(
			output.includes("Argument:"),
			"should show Argument section, not empty Available resources",
		);
		assert.ok(
			output.includes("<path>"),
			"should show <path> placeholder from helpResource",
		);
		assert.ok(
			!output.includes("Available resources:"),
			"should not show empty Available resources list",
		);
	});

	test("showVerbResources shows argument placeholder for deploy (resources: [], requiresResource: false)", async () => {
		showVerbResources("deploy");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl deploy"), "should show usage line");
		assert.ok(output.includes("Argument:"), "should show Argument section");
		assert.ok(
			output.includes("[path...]"),
			"should show [path...] placeholder from helpResource",
		);
		assert.ok(
			!output.includes("Available resources:"),
			"should not show empty Available resources list",
		);
	});

	test("showHelp includes completion command", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("completion"));
		assert.ok(output.includes("bash|zsh|fish"));
	});

	test("showCommandHelp shows list help with resources and flags", async () => {
		await showVerbDrillDown("list");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl list"));
		assert.ok(output.includes("process-instance (pi)"));
		assert.ok(output.includes("--bpmnProcessId"));
		assert.ok(output.includes("--state"));
		assert.ok(output.includes("--assignee"));
		assert.ok(output.includes("--sortBy"));
		assert.ok(output.includes("--asc"));
		assert.ok(output.includes("--desc"));
		assert.ok(output.includes("--limit"));
		assert.ok(output.includes("user-task (ut)"));
		assert.ok(output.includes("incident (inc)"));
		assert.ok(output.includes("jobs"));
		assert.ok(output.includes("profile"));
		assert.ok(output.includes("plugin"));
		assert.ok(
			output.includes("--between"),
			"list help should include --between flag",
		);
		assert.ok(
			output.includes("--dateField"),
			"list help should include --dateField flag",
		);
	});

	test("showCommandHelp shows get help with resources and flags", async () => {
		await showVerbDrillDown("get");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl get"));
		assert.ok(output.includes("process-instance (pi)"));
		assert.ok(output.includes("--variables"));
		assert.ok(output.includes("process-definition (pd)"));
		assert.ok(output.includes("--xml"));
		assert.ok(output.includes("incident (inc)"));
		assert.ok(output.includes("topology"));
		assert.ok(output.includes("form"));
		assert.ok(output.includes("--userTask"));
		assert.ok(output.includes("--processDefinition"));
	});

	test("showCommandHelp shows create help with resources and flags", async () => {
		await showVerbDrillDown("create");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl create"));
		assert.ok(output.includes("process-instance"));
		assert.ok(
			output.includes("--processDefinitionId") ||
				output.includes("--bpmnProcessId"),
		);
		assert.ok(output.includes("--variables"));
	});

	test("showCommandHelp shows complete help with resources and flags", async () => {
		await showVerbDrillDown("complete");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl complete"));
		assert.ok(output.includes("user-task (ut)"));
		assert.ok(output.includes("job"));
		assert.ok(output.includes("--variables"));
	});

	test("showCommandHelp shows search help with resources and flags", async () => {
		await showVerbDrillDown("search");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl search"));
		assert.ok(output.includes("process-instance (pi)"));
		assert.ok(output.includes("process-definition (pd)"));
		assert.ok(output.includes("user-task (ut)"));
		assert.ok(output.includes("incident (inc)"));
		assert.ok(output.includes("jobs"));
		assert.ok(output.includes("variable"));
		assert.ok(output.includes("--bpmnProcessId"));
		assert.ok(output.includes("--id"));
		assert.ok(output.includes("--iid"));
		assert.ok(output.includes("--iname"));
		assert.ok(output.includes("--sortBy"));
		assert.ok(output.includes("--asc"));
		assert.ok(output.includes("--desc"));
		assert.ok(output.includes("--limit"));
		assert.ok(
			output.includes("--between"),
			"search help should include --between flag",
		);
		assert.ok(
			output.includes("--dateField"),
			"search help should include --dateField flag",
		);
		assert.ok(
			output.includes("wait-state (ws)"),
			"search help should include the ws alias for wait-state",
		);
		assert.ok(output.includes("element-instance (ei)"));
		assert.ok(output.includes("message-subscription"));
		assert.ok(output.includes("--includeCalled"));
		assert.ok(output.includes("cluster-variable"));
		assert.ok(output.includes("--fullValue"));
		assert.ok(output.includes("--own"));
	});

	test("showCommandHelp shows deploy help", async () => {
		await showVerbDrillDown("deploy");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl deploy"));
		assert.ok(output.includes("Deploy files"));
		assert.ok(output.includes("--extensions"));
		assert.ok(output.includes("--all-extensions"));
	});

	test("showCommandHelp shows run help", async () => {
		await showVerbDrillDown("run");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl run"));
		assert.ok(output.includes("Deploy and start"));
		assert.ok(output.includes("--variables"));
	});

	test("showCommandHelp shows watch help", async () => {
		await showVerbDrillDown("watch");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl watch"));
		assert.ok(output.includes("Watch files"));
		assert.ok(output.includes("Alias: w"));
		assert.ok(output.includes("--force"));
		assert.ok(output.includes("--extensions"));
		assert.ok(output.includes("--all-extensions"));
	});

	test("showCommandHelp shows open help", async () => {
		await showVerbDrillDown("open");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl open"));
		assert.ok(output.includes("operate"));
		assert.ok(output.includes("tasklist"));
		assert.ok(output.includes("modeler"));
		assert.ok(output.includes("optimize"));
		assert.ok(output.includes("--profile"));
	});

	test("showVerbResources shows resources for open", async () => {
		showVerbResources("open");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl open"));
		assert.ok(output.includes("operate"));
		assert.ok(output.includes("tasklist"));
		assert.ok(output.includes("modeler"));
		assert.ok(output.includes("optimize"));
	});

	test("showHelp includes open command", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("open"), "help should include open command");
		assert.ok(
			output.includes("c8ctl help open"),
			"help should include c8ctl help open link",
		);
	});

	test("showHelp includes feedback command and URL", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(
			output.includes("feedback"),
			"help should include feedback command",
		);
		assert.match(
			output,
			/(^|\s)https:\/\/github\.com\/camunda\/c8ctl\/issues\b/,
			"help should include feedback URL",
		);
		assert.ok(
			output.includes("c8ctl feedback"),
			"help should include c8ctl feedback hint",
		);
	});

	test("showCommandHelp shows cancel help", async () => {
		await showVerbDrillDown("cancel");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl cancel"));
		assert.ok(output.includes("process-instance (pi)"));
	});

	test("showCommandHelp shows migrate help with its flags", async () => {
		await showVerbDrillDown("migrate");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl migrate"));
		assert.ok(output.includes("process-instance (pi)"));
		assert.ok(output.includes("--targetProcessDefinitionKey"));
		assert.ok(output.includes("--map"));
		assert.ok(output.includes("--processDefinitionKey"));
	});

	test("showCommandHelp shows modify help with its flags", async () => {
		await showVerbDrillDown("modify");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl modify"));
		assert.ok(output.includes("process-instance (pi)"));
		for (const flag of [
			"--activate",
			"--terminate",
			"--move",
			"--instructions",
			"--processDefinitionKey",
			"--operationReference",
		]) {
			assert.ok(output.includes(flag), `missing ${flag}`);
		}
	});

	test("showCommandHelp shows resolve help", async () => {
		await showVerbDrillDown("resolve");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl resolve"));
		assert.ok(output.includes("incident"));
	});

	test("showCommandHelp shows fail help", async () => {
		await showVerbDrillDown("fail");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl fail"));
		assert.ok(output.includes("job"));
		assert.ok(output.includes("--retries"));
		assert.ok(output.includes("--errorMessage"));
	});

	test("showCommandHelp shows update help", async () => {
		await showVerbDrillDown("update");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl update"));
		assert.ok(output.includes("job"));
		assert.ok(output.includes("--retries"));
		assert.ok(output.includes("--timeout"));
		assert.ok(output.includes("cluster-variable <name>"));
		assert.ok(output.includes("--value"));
		assert.ok(output.includes("--metadata"));
	});

	test("showCommandHelp shows activate help", async () => {
		await showVerbDrillDown("activate");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl activate"));
		assert.ok(output.includes("jobs"));
		assert.ok(output.includes("--maxJobsToActivate"));
		assert.ok(output.includes("--timeout"));
		assert.ok(output.includes("--worker"));
		assert.ok(output.includes("--customHeaders"));
		assert.ok(output.includes("--fetchVariable"));
	});

	test("showCommandHelp shows publish help", async () => {
		await showVerbDrillDown("publish");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl publish"));
		assert.ok(output.includes("message"));
		assert.ok(output.includes("--correlationKey"));
		assert.ok(output.includes("--timeToLive"));
	});

	test("showCommandHelp shows correlate help", async () => {
		await showVerbDrillDown("correlate");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl correlate"));
		assert.ok(output.includes("message"));
		assert.ok(output.includes("--correlationKey"));
	});

	test("showCommandHelp handles watch alias w", async () => {
		await showVerbDrillDown("w");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl watch"));
		assert.ok(output.includes("Alias: w"));
	});

	test("showHelp includes all help commands", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl help search"));
		assert.ok(output.includes("c8ctl help deploy"));
		assert.ok(output.includes("c8ctl help run"));
		assert.ok(output.includes("c8ctl help watch"));
		assert.ok(output.includes("c8ctl help open"));
		assert.ok(output.includes("c8ctl help cancel"));
		assert.ok(output.includes("c8ctl help migrate"));
		assert.ok(output.includes("c8ctl help modify"));
		assert.ok(output.includes("c8ctl help resolve"));
		assert.ok(output.includes("c8ctl help fail"));
		assert.ok(output.includes("c8ctl help activate"));
		assert.ok(output.includes("c8ctl help update"));
		assert.ok(output.includes("c8ctl help publish"));
		assert.ok(output.includes("c8ctl help correlate"));
		assert.ok(output.includes("c8ctl help profiles"));
		assert.ok(output.includes("c8ctl help plugin"));
		assert.ok(output.includes("c8ctl help plugins"));
	});

	test("showVerbResources shows resources for help", async () => {
		showVerbResources("help");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl help"));
		assert.ok(output.includes("list"));
		assert.ok(output.includes("get"));
		assert.ok(output.includes("create"));
		assert.ok(output.includes("complete"));
		assert.ok(output.includes("await"));
		assert.ok(output.includes("search"));
		assert.ok(output.includes("deploy"));
		assert.ok(output.includes("run"));
		assert.ok(output.includes("watch"));
		assert.ok(output.includes("open"));
		assert.ok(output.includes("cancel"));
		assert.ok(output.includes("resolve"));
		assert.ok(output.includes("fail"));
		assert.ok(output.includes("activate"));
		assert.ok(output.includes("update"));
		assert.ok(output.includes("publish"));
		assert.ok(output.includes("correlate"));
		assert.ok(output.includes("profiles"));
		assert.ok(output.includes("profile"));
		assert.ok(output.includes("plugin"));
		assert.ok(output.includes("plugins"));
	});

	test("showCommandHelp shows profile management help", async () => {
		await showVerbDrillDown("profiles");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("profiles"));
		assert.ok(output.includes("list"));
		assert.ok(output.includes("add"));
		assert.ok(output.includes("remove"));
		assert.ok(output.includes("use"));
		assert.ok(output.includes("profile"));
	});

	test("showCommandHelp shows profile management help for profile alias", async () => {
		await showVerbDrillDown("profile");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("profiles"));
		assert.ok(output.includes("add"));
		assert.ok(output.includes("use"));
		assert.ok(output.includes("profile"));
	});

	test("showCommandHelp shows plugin management help", async () => {
		await showVerbDrillDown("plugin");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("plugin"));
		assert.ok(output.includes("load"));
		assert.ok(output.includes("list"));
		assert.ok(output.includes("upgrade"));
		assert.ok(output.includes("downgrade"));
	});

	test("showCommandHelp shows plugin help for plugins alias", async () => {
		await showVerbDrillDown("plugins");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("plugin"));
		assert.ok(output.includes("sync"));
		assert.ok(output.includes("init"));
	});

	test("showCommandHelp handles unknown command", async () => {
		const errors: string[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args.join(" "));
		};
		const savedExitCode = process.exitCode;
		try {
			await showVerbDrillDown("unknown");
			assert.strictEqual(process.exitCode, 1);
		} finally {
			console.error = originalError;
			process.exitCode = savedExitCode;
		}

		const output = errors.join("\n");
		assert.ok(output.includes("No detailed help available"));
		assert.ok(output.includes("unknown"));
	});

	// ── Agent Flags ──────────────────────────────────────────────────────────

	test("showHelp includes agent flags section", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(
			output.includes("Agent Flags"),
			"help should include Agent Flags section header",
		);
		assert.ok(output.includes("--fields"), "help should include --fields flag");
		assert.ok(
			output.includes("--dry-run"),
			"help should include --dry-run flag",
		);
	});

	test("showHelp agent flags section is clearly separated", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		// Section header should be visually separated (uses ━ or similar separator)
		assert.ok(output.includes("Agent Flags"), "should have Agent Flags header");
		// Should appear after standard flags section
		const agentPos = output.indexOf("Agent Flags");
		const flagsPos = output.indexOf("--profile");
		assert.ok(
			agentPos > flagsPos,
			"Agent Flags section should appear after standard flags",
		);
	});

	test("showHelp --fields description explains context window purpose", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(
			output.includes("context window") || output.includes("context"),
			"--fields description should mention context window",
		);
	});

	test("showHelp --dry-run description explains it applies to all commands", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(
			output.includes("all commands"),
			"--dry-run description should mention it applies to all commands",
		);
	});

	// ── JSON Mode Help ────────────────────────────────────────────────────────

	test("showHelp emits JSON structure in JSON mode", async () => {
		c8ctl.outputMode = "json";
		const jsonSpy: string[] = [];
		const originalConsoleLog = console.log;
		console.log = (...args: unknown[]) => {
			jsonSpy.push(args.join(" "));
		};

		showFullHelp();

		console.log = originalConsoleLog;
		assert.ok(jsonSpy.length > 0, "should have output");
		const parsed = JSON.parse(jsonSpy[0]);
		assert.ok(parsed.version, "JSON help should include version");
		assert.strictEqual(parsed.level, "root");
		assert.ok(
			Array.isArray(parsed.children),
			"JSON help should include children array",
		);
		assert.ok(Array.isArray(parsed.next), "JSON help should include next");
		assert.ok(
			Array.isArray(parsed.flags),
			"JSON help should include flags array",
		);
		assert.ok(
			parsed.resourceAliases,
			"JSON help should include resourceAliases",
		);
	});

	test("JSON help global flags carry agent descriptions for --fields and --dry-run", async () => {
		c8ctl.outputMode = "json";
		const jsonSpy: string[] = [];
		const originalConsoleLog = console.log;
		console.log = (...args: unknown[]) => {
			jsonSpy.push(args.join(" "));
		};

		showFullHelp();

		console.log = originalConsoleLog;
		const parsed = JSON.parse(jsonSpy[0]);
		const flagNames = parsed.flags
			.filter((f: { agentDescription?: string }) => f.agentDescription)
			.map((f: { name: string }) => f.name);
		assert.ok(
			flagNames.includes("--fields"),
			"agent flags should include --fields",
		);
		assert.ok(
			flagNames.includes("--dry-run"),
			"agent flags should include --dry-run",
		);
	});

	test("JSON help commands marks mutating commands", async () => {
		c8ctl.outputMode = "json";
		const jsonSpy: string[] = [];
		const originalConsoleLog = console.log;
		console.log = (...args: unknown[]) => {
			jsonSpy.push(args.join(" "));
		};

		showFullHelp();

		console.log = originalConsoleLog;
		const parsed = JSON.parse(jsonSpy[0]);
		const createCmd = parsed.children.find(
			(c: { name: string }) => c.name === "create",
		);
		assert.ok(createCmd, "commands should include create");
		assert.strictEqual(createCmd.mutating, true, "create should be mutating");
		const listCmd = parsed.children.find(
			(c: { name: string }) => c.name === "list",
		);
		assert.ok(listCmd, "commands should include list");
		assert.strictEqual(listCmd.mutating, false, "list should not be mutating");
	});

	test("showCommandHelp emits JSON in JSON mode", async () => {
		c8ctl.outputMode = "json";
		const jsonSpy: string[] = [];
		const originalConsoleLog = console.log;
		console.log = (...args: unknown[]) => {
			jsonSpy.push(args.join(" "));
		};

		showCommandHelp("list");

		console.log = originalConsoleLog;
		assert.ok(jsonSpy.length > 0, "should have output");
		const parsed = JSON.parse(jsonSpy[0]);
		assert.strictEqual(parsed.command, "c8ctl list");
		assert.strictEqual(parsed.level, "verb");
		assert.ok(Array.isArray(parsed.next), "should include next");
	});

	// ── Identity Resources ──────────────────────────────────────────────────

	test("showVerbResources shows identity resources for list", async () => {
		showVerbResources("list");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("users"), "list resources should include users");
		assert.ok(output.includes("roles"), "list resources should include roles");
		assert.ok(
			output.includes("groups"),
			"list resources should include groups",
		);
		assert.ok(
			output.includes("tenants"),
			"list resources should include tenants",
		);
		assert.ok(
			output.includes("auth"),
			"list resources should include auth alias",
		);
		assert.ok(
			output.includes("mapping-rules"),
			"list resources should include mapping-rules",
		);
	});

	test("showVerbResources shows identity resources for search", async () => {
		showVerbResources("search");

		const output = consoleLogSpy.join("\n");
		assert.ok(
			output.includes("users"),
			"search resources should include users",
		);
		assert.ok(
			output.includes("roles"),
			"search resources should include roles",
		);
		assert.ok(
			output.includes("groups"),
			"search resources should include groups",
		);
		assert.ok(
			output.includes("tenants"),
			"search resources should include tenants",
		);
		assert.ok(
			output.includes("auth"),
			"search resources should include auth alias",
		);
		assert.ok(
			output.includes("mapping-rules"),
			"search resources should include mapping-rules",
		);
	});

	test("showVerbResources shows identity resources for get", async () => {
		showVerbResources("get");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("user"), "get resources should include user");
		assert.ok(output.includes("role"), "get resources should include role");
		assert.ok(output.includes("group"), "get resources should include group");
		assert.ok(output.includes("tenant"), "get resources should include tenant");
		assert.ok(
			output.includes("auth"),
			"get resources should include auth alias",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"get resources should include mapping-rule",
		);
	});

	test("showVerbResources shows identity resources for create", async () => {
		showVerbResources("create");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("user"), "create resources should include user");
		assert.ok(output.includes("role"), "create resources should include role");
		assert.ok(
			output.includes("group"),
			"create resources should include group",
		);
		assert.ok(
			output.includes("tenant"),
			"create resources should include tenant",
		);
		assert.ok(
			output.includes("auth"),
			"create resources should include auth alias",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"create resources should include mapping-rule",
		);
	});

	test("showVerbResources shows resources for delete", async () => {
		showVerbResources("delete");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl delete"));
		assert.ok(output.includes("user"), "delete resources should include user");
		assert.ok(output.includes("role"), "delete resources should include role");
		assert.ok(
			output.includes("group"),
			"delete resources should include group",
		);
		assert.ok(
			output.includes("tenant"),
			"delete resources should include tenant",
		);
		assert.ok(
			output.includes("auth"),
			"delete resources should include auth alias",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"delete resources should include mapping-rule",
		);
	});

	test("showVerbResources shows resources for assign", async () => {
		showVerbResources("assign");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl assign"));
		assert.ok(output.includes("role"), "assign resources should include role");
		assert.ok(output.includes("user"), "assign resources should include user");
		assert.ok(
			output.includes("group"),
			"assign resources should include group",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"assign resources should include mapping-rule",
		);
	});

	test("showVerbResources shows resources for unassign", async () => {
		showVerbResources("unassign");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl unassign"));
		assert.ok(
			output.includes("role"),
			"unassign resources should include role",
		);
		assert.ok(
			output.includes("user"),
			"unassign resources should include user",
		);
		assert.ok(
			output.includes("group"),
			"unassign resources should include group",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"unassign resources should include mapping-rule",
		);
	});

	test("showCommandHelp shows delete help", async () => {
		await showVerbDrillDown("delete");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl delete"));
		assert.ok(output.includes("user"));
		assert.ok(output.includes("role"));
		assert.ok(output.includes("group"));
		assert.ok(output.includes("tenant"));
		assert.ok(output.includes("authorization"));
		assert.ok(output.includes("mapping-rule"));
	});

	test("showCommandHelp shows assign help", async () => {
		await showVerbDrillDown("assign");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl assign"));
		assert.ok(output.includes("--to-user"));
		assert.ok(output.includes("--to-group"));
		assert.ok(output.includes("--to-tenant"));
		assert.ok(output.includes("--to-mapping-rule"));
	});

	test("showCommandHelp shows unassign help", async () => {
		await showVerbDrillDown("unassign");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("c8ctl unassign"));
		assert.ok(output.includes("--from-user"));
		assert.ok(output.includes("--from-group"));
		assert.ok(output.includes("--from-tenant"));
		assert.ok(output.includes("--from-mapping-rule"));
	});

	test("showHelp includes identity resources", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("users"), "help should include users resource");
		assert.ok(output.includes("roles"), "help should include roles resource");
		assert.ok(output.includes("groups"), "help should include groups resource");
		assert.ok(
			output.includes("tenants"),
			"help should include tenants resource",
		);
		assert.ok(output.includes("auth"), "help should include auth alias");
		assert.ok(
			output.includes("mapping-rule"),
			"help should include mapping-rule resource",
		);
	});

	test("showHelp includes delete, assign, unassign commands", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("delete"), "help should include delete command");
		assert.ok(output.includes("assign"), "help should include assign command");
		assert.ok(
			output.includes("unassign"),
			"help should include unassign command",
		);
	});

	test("showHelp includes identity resource aliases", () => {
		showFullHelp();

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("auth"), "help should include auth alias");
		assert.ok(output.includes("mr"), "help should include mr alias");
	});

	test("showCommandHelp list includes identity resources", async () => {
		await showVerbDrillDown("list");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("user"), "list help should include user");
		assert.ok(output.includes("role"), "list help should include role");
		assert.ok(output.includes("group"), "list help should include group");
		assert.ok(output.includes("tenant"), "list help should include tenant");
		assert.ok(
			output.includes("authorization"),
			"list help should include authorization",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"list help should include mapping-rule",
		);
	});

	test("showCommandHelp get includes identity resources", async () => {
		await showVerbDrillDown("get");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("user"), "get help should include user");
		assert.ok(output.includes("role"), "get help should include role");
		assert.ok(output.includes("group"), "get help should include group");
		assert.ok(output.includes("tenant"), "get help should include tenant");
		assert.ok(
			output.includes("authorization"),
			"get help should include authorization",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"get help should include mapping-rule",
		);
	});

	test("showCommandHelp create includes identity resources", async () => {
		await showVerbDrillDown("create");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("user"), "create help should include user");
		assert.ok(
			output.includes("--username"),
			"create help should include --username flag",
		);
		assert.ok(
			output.includes("--email"),
			"create help should include --email flag",
		);
		assert.ok(
			output.includes("--password"),
			"create help should include --password flag",
		);
		assert.ok(output.includes("role"), "create help should include role");
		assert.ok(output.includes("group"), "create help should include group");
		assert.ok(output.includes("tenant"), "create help should include tenant");
		assert.ok(
			output.includes("--tenantId"),
			"create help should include --tenantId flag",
		);
		assert.ok(
			output.includes("authorization"),
			"create help should include authorization",
		);
		assert.ok(
			output.includes("--ownerId"),
			"create help should include --ownerId flag",
		);
		assert.ok(
			output.includes("--ownerType"),
			"create help should include --ownerType flag",
		);
		assert.ok(
			output.includes("--resourceType"),
			"create help should include --resourceType flag",
		);
		assert.ok(
			output.includes("--permissions"),
			"create help should include --permissions flag",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"create help should include mapping-rule",
		);
		assert.ok(
			output.includes("--claimName"),
			"create help should include --claimName flag",
		);
		assert.ok(
			output.includes("--claimValue"),
			"create help should include --claimValue flag",
		);
	});

	test("showCommandHelp search includes identity resources", async () => {
		await showVerbDrillDown("search");

		const output = consoleLogSpy.join("\n");
		assert.ok(output.includes("user"), "search help should include user");
		assert.ok(
			output.includes("--username"),
			"search help should include --username flag",
		);
		assert.ok(
			output.includes("--email"),
			"search help should include --email flag",
		);
		assert.ok(output.includes("role"), "search help should include role");
		assert.ok(output.includes("group"), "search help should include group");
		assert.ok(output.includes("tenant"), "search help should include tenant");
		assert.ok(
			output.includes("authorization"),
			"search help should include authorization",
		);
		assert.ok(
			output.includes("--ownerId"),
			"search help should include --ownerId flag",
		);
		assert.ok(
			output.includes("mapping-rule"),
			"search help should include mapping-rule",
		);
		assert.ok(
			output.includes("--claimName"),
			"search help should include --claimName flag",
		);
	});

	test("showVerbResources help includes identity verbs", async () => {
		showVerbResources("help");

		const output = consoleLogSpy.join("\n");
		// help verb now shows verbs with hasDetailedHelp + virtual topics
		assert.ok(
			output.includes("delete"),
			"help resources should include delete",
		);
		assert.ok(
			output.includes("assign"),
			"help resources should include assign",
		);
		assert.ok(
			output.includes("unassign"),
			"help resources should include unassign",
		);
	});

	test("JSON help includes identity resources and verbs", async () => {
		c8ctl.outputMode = "json";
		const jsonSpy: string[] = [];
		const originalConsoleLog = console.log;
		console.log = (...args: unknown[]) => {
			jsonSpy.push(args.join(" "));
		};

		showFullHelp();

		console.log = originalConsoleLog;
		const parsed = JSON.parse(jsonSpy[0]);

		// Check for new verbs
		const verbs = parsed.children.map((c: { name: string }) => c.name);
		assert.ok(verbs.includes("delete"), "JSON help should include delete verb");
		assert.ok(verbs.includes("assign"), "JSON help should include assign verb");
		assert.ok(
			verbs.includes("unassign"),
			"JSON help should include unassign verb",
		);

		// Check for identity resource aliases
		assert.ok(
			parsed.resourceAliases.auth,
			"JSON help should include auth alias",
		);
		assert.ok(parsed.resourceAliases.mr, "JSON help should include mr alias");

		// Check identity resources in the list verb's level
		const listLevel = buildVerbHelp("list");
		assert.ok(listLevel, "list has verb help");
		const listResources = (listLevel.json.children ?? []).flatMap((c) => [
			c.name,
			...c.aliases,
		]);
		assert.ok(
			listResources.includes("users"),
			"list resources should include users",
		);
		assert.ok(
			listResources.includes("roles"),
			"list resources should include roles",
		);
		assert.ok(
			listResources.includes("auth"),
			"list resources should include auth",
		);

		// Check delete is mutating
		const deleteCmd = parsed.children.find(
			(c: { name: string }) => c.name === "delete",
		);
		assert.ok(deleteCmd, "commands should include delete");
		assert.strictEqual(deleteCmd.mutating, true, "delete should be mutating");
	});
});

// ─── #321: top-level Flags scoped to GLOBAL_FLAGS only ──────────────────────
//
// Class-scoped regression guard for camunda/c8ctl#321. The top-level
// `c8ctl --help` Flags section must list only truly global flags. Every
// command-specific flag must continue to be reachable via `c8ctl help <verb>`.
// Tests in this block were written red-first against the pre-fix code path;
// they pin the contract so the same category of leak cannot recur.

describe("Top-level help is scoped to global flags (#321)", () => {
	let consoleLogSpy: string[];
	let originalLog: typeof console.log;
	let originalOutputMode: typeof c8ctl.outputMode;

	beforeEach(() => {
		consoleLogSpy = [];
		originalLog = console.log;
		originalOutputMode = c8ctl.outputMode;
		c8ctl.outputMode = "text";
		console.log = (...args: unknown[]) => {
			consoleLogSpy.push(args.join(" "));
		};
	});

	afterEach(() => {
		console.log = originalLog;
		c8ctl.outputMode = originalOutputMode;
	});

	/** Extract the `Flags:` section (between the `Flags:` heading and the next blank-line-then-heading). */
	function extractFlagsSection(output: string): string {
		const lines = output.split("\n");
		const start = lines.findIndex((l) => l.trim() === "Flags:");
		assert.ok(start >= 0, "expected a Flags: section in help output");
		const tail = lines.slice(start + 1);
		// Section ends at the first blank line followed by another heading
		// (e.g. "Search Flags:"), or at end of output.
		let end = tail.length;
		for (let i = 0; i < tail.length - 1; i++) {
			if (tail[i].trim() === "" && /^[A-Z][^\n]*:$/.test(tail[i + 1])) {
				end = i;
				break;
			}
		}
		return tail.slice(0, end).join("\n");
	}

	test("Flags section contains exactly the GLOBAL_FLAGS keys", () => {
		showFullHelp();
		const flagsSection = extractFlagsSection(consoleLogSpy.join("\n"));

		// Strongest possible guard: extract every `--<name>` token that
		// appears as a flag declaration in the section, then compare it
		// against the registry. Any command-specific flag that leaks in
		// (e.g. --xml, --id, --variables, --awaitCompletion, --from, --local)
		// will fail this assertion regardless of which one it is.
		const flagDeclarations = (
			flagsSection.match(/^\s*(--[a-zA-Z][\w-]*)/gm) ?? []
		)
			.map((m) => m.trim())
			.sort();
		const expected = Object.keys(GLOBAL_FLAGS)
			.map((name) => `--${name}`)
			.sort();
		assert.deepStrictEqual(
			flagDeclarations,
			expected,
			"top-level Flags section must contain exactly the GLOBAL_FLAGS keys — " +
				"any command-specific flag leaking in (e.g. --id, --variables, --xml, " +
				"--awaitCompletion, --from, --local) is a regression of #321",
		);
	});

	test("top-level help output contains no '(use with' context hints", () => {
		showFullHelp();
		const output = consoleLogSpy.join("\n");
		assert.ok(
			!output.includes("(use with '"),
			"per #321, the '(use with ...)' parenthetical workaround must not appear in top-level help",
		);
	});

	test("JSON help payload globalFlags contains exactly the GLOBAL_FLAGS keys", async () => {
		c8ctl.outputMode = "json";
		// The existing console.log spy from beforeEach continues to capture
		// logger.json output in this test harness after the mode switch.
		showFullHelp();
		const raw = consoleLogSpy.join("\n");
		const parsed: { flags: Array<{ name: string; scope: string }> } =
			JSON.parse(raw);
		const flagNames = parsed.flags
			.filter((f) => f.scope === "global")
			.map((f) => f.name)
			.sort();
		const expected = Object.keys(GLOBAL_FLAGS)
			.map((name) => `--${name}`)
			.sort();
		assert.deepStrictEqual(
			flagNames,
			expected,
			"JSON globalFlags must equal the GLOBAL_FLAGS keys (no command-specific leak)",
		);
	});

	// Class-scoped guard: every flag previously opted in via showInTopLevelHelp
	// must remain reachable through `c8ctl help <verb>`. Iterating the list
	// proves the per-resource help surface covers the whole class, not just
	// one instance — so a future addition to that list is automatically tested
	// once it's also added here.
	const perVerbFlagCoverage: Array<[verb: string, flag: string]> = [
		["get", "--xml"],
		["get", "--userTask"],
		["get", "--processDefinition"],
		["get", "--variables"],
		["create", "--id"],
		["create", "--awaitCompletion"],
		["create", "--fetchVariables"],
		["create", "--requestTimeout"],
		["set", "--variables"],
		["set", "--local"],
		["load", "--from"],
	];

	for (const [verb, flag] of perVerbFlagCoverage) {
		test(`c8ctl help ${verb} surfaces ${flag} (was previously top-level)`, async () => {
			await showVerbDrillDown(verb);
			const output = consoleLogSpy.join("\n");
			// Match the flag as a declaration at the start of a line so short
			// flag names (e.g. --id) are not satisfied by longer flags that
			// happen to contain them as a substring (e.g. --iid, --identityType).
			const flagDecl = new RegExp(
				`^\\s*${flag.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\b`,
				"m",
			);
			assert.ok(
				flagDecl.test(output),
				`'c8ctl help ${verb}' must surface ${flag}; otherwise removing it from top-level help loses discoverability`,
			);
		});
	}
});

// Reviewer follow-up on PR #322: SEARCH_FLAGS were duplicated under every
// resource block in `c8ctl help list` / `c8ctl help search`. They are a
// coherent shared shape across all list/search resources, so they belong in
// a single dedicated section per verb — not repeated 13× per resource.
describe("Search flags are consolidated into a single section per verb (#322 follow-up)", () => {
	let consoleLogSpy: string[];
	let originalLog: typeof console.log;
	let originalOutputMode: typeof c8ctl.outputMode;

	beforeEach(() => {
		consoleLogSpy = [];
		originalLog = console.log;
		originalOutputMode = c8ctl.outputMode;
		// Force text mode — other suites may flip outputMode to 'json' and the
		// runtime mutation would otherwise leak into this suite (order-dependent).
		c8ctl.outputMode = "text";
		console.log = (...args: unknown[]) => {
			consoleLogSpy.push(
				args
					.map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
					.join(" "),
			);
		};
	});

	afterEach(() => {
		console.log = originalLog;
		c8ctl.outputMode = originalOutputMode;
	});

	const sharedSearchFlags = [
		"--sortBy",
		"--asc",
		"--desc",
		"--limit",
		"--between",
		"--dateField",
	];

	for (const verb of ["list", "search"] as const) {
		for (const flag of sharedSearchFlags) {
			test(`c8ctl ${verb} pi --help emits ${flag} exactly once`, async () => {
				await showCommandHelp(verb, ["pi"]);
				const output = consoleLogSpy.join("\n");
				// Match the flag only when it appears as a flag declaration
				// (start of a line, after indent) — not when it is referenced
				// inside another flag's description text. Escape regex metachars
				// (including backslash) defensively, even though SEARCH_FLAGS
				// names contain none today.
				const flagLine = new RegExp(
					`^\\s*${flag.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}\\b`,
					"gm",
				);
				const occurrences = (output.match(flagLine) ?? []).length;
				assert.strictEqual(
					occurrences,
					1,
					`'c8ctl help ${verb}' must emit ${flag} once (consolidated section), got ${occurrences} occurrences`,
				);
			});
		}

		test(`c8ctl ${verb} pi --help groups search flags under a dedicated header`, async () => {
			await showCommandHelp(verb, ["pi"]);
			const output = consoleLogSpy.join("\n");
			assert.ok(
				/Search flags/i.test(output),
				`'c8ctl help ${verb}' must include a 'Search flags' section header`,
			);
		});
	}
});

// ─── SDK environment variable documentation ─────────────────────────────────
//
// SDK-standard variables (`CAMUNDA_REST_ADDRESS`,
// `CAMUNDA_AUTH_STRATEGY`) were silently ignored, and the supported
// `CAMUNDA_*` variables were documented nowhere in `c8ctl help`. These tests
// pin the env-var documentation surface: a dedicated section in the top-level
// help (kept out of the Flags section, which is reserved for GLOBAL_FLAGS)
// and the connection/mcp-path details in `c8ctl help mcp-proxy`.
describe("Help documents the CAMUNDA_* environment variables", () => {
	let consoleLogSpy: string[];
	let originalLog: typeof console.log;
	let originalOutputMode: typeof c8ctl.outputMode;

	beforeEach(() => {
		consoleLogSpy = [];
		originalLog = console.log;
		originalOutputMode = c8ctl.outputMode;
		c8ctl.outputMode = "text";
		console.log = (...args: unknown[]) => {
			consoleLogSpy.push(args.join(" "));
		};
	});

	afterEach(() => {
		console.log = originalLog;
		c8ctl.outputMode = originalOutputMode;
	});

	test("top-level help lists the supported CAMUNDA_* variables", () => {
		showFullHelp();
		const output = consoleLogSpy.join("\n");

		for (const envVar of [
			"CAMUNDA_BASE_URL",
			"CAMUNDA_REST_ADDRESS",
			"CAMUNDA_AUTH_STRATEGY",
			"CAMUNDA_CLIENT_ID",
			"CAMUNDA_CLIENT_SECRET",
			"CAMUNDA_USERNAME",
			"CAMUNDA_PASSWORD",
			"CAMUNDA_DEFAULT_TENANT_ID",
		]) {
			assert.ok(
				output.includes(envVar),
				`top-level help must document ${envVar}`,
			);
		}
		assert.match(output, /Environment Variables:/);
	});

	test("top-level help documents the CAMUNDA_BASE_URL > CAMUNDA_REST_ADDRESS precedence", () => {
		showFullHelp();
		const output = consoleLogSpy.join("\n");

		// The alias relationship must be stated, not just both names listed.
		assert.match(
			output,
			/CAMUNDA_REST_ADDRESS[^\n]*(alias|CAMUNDA_BASE_URL)|alias[^\n]*CAMUNDA_REST_ADDRESS/i,
			"top-level help must state that CAMUNDA_REST_ADDRESS is an alias",
		);
	});

	test("c8ctl help mcp-proxy documents the mcp-path values and connection selection", async () => {
		await showVerbDrillDown("mcp-proxy");
		const output = consoleLogSpy.join("\n");

		assert.ok(
			output.includes("/mcp/cluster"),
			"mcp-proxy help must name the default /mcp/cluster path",
		);
		assert.ok(
			output.includes("/mcp/processes"),
			"mcp-proxy help must name the /mcp/processes path",
		);
		for (const envVar of [
			"CAMUNDA_BASE_URL",
			"CAMUNDA_REST_ADDRESS",
			"CAMUNDA_AUTH_STRATEGY",
		]) {
			assert.ok(
				output.includes(envVar),
				`mcp-proxy help must document ${envVar}`,
			);
		}
	});

	function parseJsonOutput(): Record<string, unknown> {
		const parsed: unknown = JSON.parse(consoleLogSpy.join("\n"));
		assert.ok(isRecord(parsed), "help JSON must be an object");
		return parsed;
	}

	function envVarNames(value: unknown): string[] {
		assert.ok(Array.isArray(value), "environmentVariables must be an array");
		return value.map((entry: unknown) =>
			isRecord(entry) && typeof entry.name === "string" ? entry.name : "",
		);
	}

	test("top-level JSON help carries the environment variables", async () => {
		c8ctl.outputMode = "json";
		showFullHelp();
		const help = parseJsonOutput();
		const names = envVarNames(help.environmentVariables);
		for (const envVar of [
			"CAMUNDA_BASE_URL",
			"CAMUNDA_REST_ADDRESS",
			"CAMUNDA_AUTH_STRATEGY",
		]) {
			assert.ok(names.includes(envVar), `JSON help must list ${envVar}`);
		}
	});

	test("mcp-proxy JSON help carries its usage notes and the environment variables", async () => {
		c8ctl.outputMode = "json";
		await showCommandHelp("mcp-proxy");
		const help = parseJsonOutput();
		assert.ok(
			Array.isArray(help.notes),
			"mcp-proxy JSON help must carry notes",
		);
		const notes = help.notes.join("\n");
		assert.ok(notes.includes("/mcp/cluster"));
		assert.ok(notes.includes("/mcp/processes"));
		assert.ok(
			envVarNames(help.environmentVariables).includes("CAMUNDA_REST_ADDRESS"),
		);
	});
});

describe("resolvePluginSections", () => {
	test("puts static lines before rendered lines", () => {
		const sections = resolvePluginSections({
			sections: [{ title: "T", lines: ["a"], render: () => ["b"] }],
		});
		assert.deepStrictEqual(sections, [{ title: "T", lines: ["a", "b"] }]);
	});

	test("reports a failing render instead of throwing", () => {
		const sections = resolvePluginSections({
			sections: [
				{
					title: "T",
					render: () => {
						throw new Error("boom");
					},
				},
			],
		});
		assert.deepStrictEqual(sections, [
			{ title: "T", lines: ["(could not render: boom)"] },
		]);
	});
});

describe("help for an unknown topic (CLI)", () => {
	test("help nosuch --json exits 1 and prints a valid topic document", async () => {
		const result = await c8("help", "nosuch", "--json");
		assert.strictEqual(result.status, 1);
		const doc: unknown = JSON.parse(result.stdout);
		assert.ok(isRecord(doc));
		assert.strictEqual(doc.level, "topic");
		assert.strictEqual(doc.command, "c8ctl nosuch");
		assert.ok(String(doc.description).includes("nosuch"));
	});
});
