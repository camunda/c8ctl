/**
 * In text mode, the hint printed with a failed command's error goes to stderr
 * like the error itself, so stdout stays empty for scripts and pipelines.
 */

import assert from "node:assert";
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
