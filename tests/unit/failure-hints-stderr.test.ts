/**
 * In text mode, the hint printed with a failed command's error goes to stderr
 * like the error itself, so stdout stays empty for scripts and pipelines.
 */

import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

// Force text mode explicitly: an inherited C8CTL_OUTPUT_MODE would win over
// the session file and switch the suite to JSON output.
const textMode = (...args: string[]) =>
	c8WithOptions({ env: { C8CTL_OUTPUT_MODE: "text" } }, ...args);

describe("failure hints go to stderr in text mode", () => {
	const cases: Array<{ args: string[]; hint: string }> = [
		{ args: ["frobnicate"], hint: 'Run "c8 help" for usage information' },
		{ args: ["which", "tenant"], hint: 'Run "c8 help" for usage information' },
		{
			args: ["open", "nosuchapp"],
			hint: "Usage: c8 open <app> [--profile <name>]",
		},
		{
			args: ["unload", "plugin", "no-such-plugin"],
			hint: 'Run "c8ctl list plugins" to see installed plugins',
		},
		{
			args: ["upgrade", "plugin", "no-such-plugin"],
			hint: 'Run "c8ctl list plugins" to see installed plugins',
		},
		{
			args: ["downgrade", "plugin", "no-such-plugin", "1.0.0"],
			hint: 'Run "c8ctl list plugins" to see installed plugins',
		},
		// Handled by the bundled Modeler plugin before the core fallback. The
		// no-action case prints the plugin's own usage, which the core never
		// prints, so it also proves the plugin is loaded for the `frob` case.
		{ args: ["modeler"], hint: "Available commands:\n  install" },
		{ args: ["modeler", "frob"], hint: 'Run "c8 help" for usage information' },
		// Bundled plugins and plugin-management failure paths also print hints
		{ args: ["feel"], hint: "Run 'c8ctl feel --help' for full usage." },
		{ args: ["feel", "frob"], hint: "Unknown subcommand 'frob'." },
		{ args: ["bpmn"], hint: "Run 'c8ctl bpmn --help' for full usage." },
		{ args: ["bpmn", "frob"], hint: "Unknown subcommand 'frob'." },
		{ args: ["skills", "frob"], hint: 'Run "c8 help" for usage information' },
		{ args: ["mcp", "frob"], hint: 'Run "c8 help" for usage information' },
		{
			args: ["init", "plugin", "c8ctl-plugin-"],
			hint: "Example: c8ctl init plugin myplugin",
		},
	];

	for (const { args, hint } of cases) {
		test(`c8 ${args.join(" ")}: stdout is empty`, async () => {
			const result = await textMode(...args);
			assert.strictEqual(result.status, 1, result.stderr);
			assert.strictEqual(result.stdout, "");
			assert.ok(result.stderr.includes(hint), result.stderr);
		});
	}
});

describe("file-based plugin version hints go to stderr in text mode", () => {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-hints-"));
	writeFileSync(
		join(dataDir, "plugins.json"),
		JSON.stringify({
			plugins: [
				{ name: "fp", source: "file:///nonexistent/fp" },
				// Named local specs (`alias@file:…`) are file sources too (#1586)
				{ name: "np", source: "np@file:///nonexistent/np" },
				{ name: "@s/sp", source: "@s/sp@file:./nonexistent/sp" },
			],
		}),
	);
	const sources: Record<string, string> = {
		fp: "file:///nonexistent/fp",
		np: "np@file:///nonexistent/np",
		"@s/sp": "@s/sp@file:./nonexistent/sp",
	};
	for (const verb of ["upgrade", "downgrade"])
		for (const [name, source] of Object.entries(sources)) {
			test(`c8 ${verb} plugin ${name} 2.0.0: stdout is empty`, async () => {
				const result = await c8WithOptions(
					{ env: { C8CTL_OUTPUT_MODE: "text", C8CTL_DATA_DIR: dataDir } },
					verb,
					"plugin",
					name,
					"2.0.0",
				);
				assert.strictEqual(result.status, 1, result.stderr);
				assert.strictEqual(result.stdout, "");
				assert.ok(
					result.stderr.includes(`Plugin source is: ${source}`),
					result.stderr,
				);
				assert.ok(
					result.stderr.includes("c8ctl load plugin --from <file-url>"),
					result.stderr,
				);
			});
		}
});
