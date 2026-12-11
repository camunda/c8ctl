/** Unit tests for the cluster plugin (default-plugins/cluster) */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import { plugin } from "../utils/cluster-plugin-test-helpers.ts";

// ---------------------------------------------------------------------------
// metadata
// ---------------------------------------------------------------------------

describe("Cluster Plugin – metadata", () => {
	test('has name "cluster"', () => {
		assert.strictEqual(plugin.metadata.name, "cluster");
	});

	test("has a description", () => {
		assert.ok(
			typeof plugin.metadata.description === "string" &&
				plugin.metadata.description.length > 0,
			"metadata.description should be a non-empty string",
		);
	});

	test('declares the "cluster" command', () => {
		assert.ok(
			plugin.metadata.commands.cluster,
			'Should declare a "cluster" command',
		);
	});

	test("cluster command has a description", () => {
		const cmd = plugin.metadata.commands.cluster;
		assert.ok(
			typeof cmd.description === "string" && cmd.description.length > 0,
			"cluster command should have a non-empty description",
		);
	});

	test("cluster command is a passthrough command so the host delivers its flags", () => {
		// A bare-function command only receives parsed positionals; --purge,
		// --debug, --c8-version and c8run's own secrets flags would be dropped.
		const cmd = plugin.metadata.commands.cluster;
		assert.strictEqual(cmd.passthrough, true);
		assert.ok(
			typeof cmd.passthroughHint === "string" && cmd.passthroughHint.length > 0,
			"passthrough requires a non-empty passthroughHint",
		);
		assert.strictEqual(
			cmd.flags,
			undefined,
			"passthrough and declared flags are mutually exclusive",
		);
	});

	test("cluster command declares a secrets subcommand", () => {
		const subcommands = plugin.metadata.commands.cluster.subcommands;
		assert.ok(
			subcommands.some((s: { name: string }) => s.name === "secrets"),
			'subcommands should include "secrets"',
		);
	});

	test("cluster command provides examples", () => {
		const examples = plugin.metadata.commands.cluster.examples;
		assert.ok(Array.isArray(examples), "examples should be an array");
		assert.ok(examples.length >= 2, "Should have at least two examples");

		for (const ex of examples) {
			assert.ok(
				typeof ex.command === "string" && ex.command.length > 0,
				"Each example must have a command",
			);
			assert.ok(
				typeof ex.description === "string" && ex.description.length > 0,
				"Each example must have a description",
			);
		}
	});

	test("examples include start, stop, status, list, logs, list-remote, install, delete, and purge commands", () => {
		const examples = plugin.metadata.commands.cluster.examples;
		const cmds = examples.map((e: { command: string }) => e.command);
		assert.ok(
			cmds.some((c: string) => c.includes("start")),
			"Should have a start example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("stop")),
			"Should have a stop example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("status")),
			"Should have a status example",
		);
		assert.ok(
			cmds.some(
				(c: string) => c.includes(" list") && !c.includes("list-remote"),
			),
			"Should have a list example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("logs")),
			"Should have a logs example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("list-remote")),
			"Should have a list-remote example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("install")),
			"Should have an install example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("delete")),
			"Should have a delete example",
		);
		assert.ok(
			cmds.some((c: string) => c.includes("purge")),
			"Should have a purge example",
		);
	});
});

// ---------------------------------------------------------------------------
// commands export
// ---------------------------------------------------------------------------

describe("Cluster Plugin – commands export", () => {
	test('exports a commands object with a "cluster" key', () => {
		assert.ok(plugin.commands, "Should export commands");
		assert.ok(
			typeof plugin.commands.cluster === "function",
			'"cluster" should be a function',
		);
	});
});

// ---------------------------------------------------------------------------
// cluster command – usage / argument handling
// ---------------------------------------------------------------------------

describe("Cluster Plugin – command usage output", () => {
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		captured = [];
		originalLog = console.log;
		originalFetch = globalThis.fetch;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		// Stub fetch so usage tests never hit the network
		globalThis.fetch = async () => {
			throw new Error("offline");
		};
		plugin._resetDynamicAliasCache();
	});

	afterEach(() => {
		console.log = originalLog;
		globalThis.fetch = originalFetch;
		plugin._resetDynamicAliasCache();
	});

	test("prints usage when called with no arguments", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(output.includes("Usage"), "Should print usage header");
		assert.ok(output.includes("start"), 'Usage should mention "start"');
		assert.ok(output.includes("stop"), 'Usage should mention "stop"');
	});

	test("prints usage and fails when called with an invalid subcommand", async () => {
		const originalExitCode = process.exitCode;
		try {
			await plugin.commands.cluster(["invalid"]);
			assert.equal(process.exitCode, 1);
			assert.ok(captured.join("\n").includes("Usage"));
		} finally {
			process.exitCode = originalExitCode;
		}
	});

	test("usage mentions version option", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("--c8-version"),
			"Should document --c8-version flag",
		);
	});

	test("usage mentions --debug flag", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(output.includes("--debug"), "Should document --debug flag");
	});

	test("usage mentions secrets subcommand", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("secrets"),
			'Should document "secrets" subcommand',
		);
	});

	test("usage contains examples", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("Examples"),
			"Should contain an Examples section",
		);
	});

	test("usage lists version aliases", async () => {
		await plugin.commands.cluster([]);

		const output = captured.join("\n");
		assert.ok(
			output.includes("Version aliases:"),
			"Should contain a Version aliases section",
		);
		assert.ok(
			/^\s+alpha\s+→/m.test(output),
			"Should list the alpha alias with arrow separator",
		);
		assert.ok(
			/^\s+stable\s+→/m.test(output),
			"Should list the stable alias with arrow separator",
		);
	});
});
