/**
 * #1450: in text mode, the hint printed with a failed command's error goes to
 * stderr like the error itself, so stdout stays empty (#1254).
 */

import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

const DATA_DIR = (() => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-hints-stderr-"));
	writeFileSync(
		join(dir, "session.json"),
		JSON.stringify({ outputMode: "text" }),
	);
	return dir;
})();

const textMode = (...args: string[]) =>
	c8WithOptions({ env: { C8CTL_DATA_DIR: DATA_DIR } }, ...args);

describe("failure hints go to stderr in text mode (#1450)", () => {
	const cases: Array<{ args: string[]; hint: string }> = [
		{ args: ["frobnicate"], hint: 'Run "c8 help" for usage information' },
		{ args: ["which", "tenant"], hint: 'Run "c8 help" for usage information' },
		{ args: ["open", "nosuchapp"], hint: "" },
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
	];

	for (const { args, hint } of cases) {
		test(`c8 ${args.join(" ")}: stdout is empty`, async () => {
			const result = await textMode(...args);
			assert.strictEqual(result.status, 1, result.stderr);
			assert.strictEqual(result.stdout, "");
			if (hint) assert.ok(result.stderr.includes(hint), result.stderr);
		});
	}
});
