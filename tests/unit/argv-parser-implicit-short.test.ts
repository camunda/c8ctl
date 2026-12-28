/**
 * `parseArgs` treats a single-character option name without an explicit
 * `short` as its own short form (`-xdev` is `x = "dev"`). The flag-value
 * protection scan must recognise it the same way, or it walks into the value
 * and rewrites it as a cluster of global flags.
 */
import assert from "node:assert";
import { test } from "node:test";
import { globalOptions, parseFlags } from "../../src/framework/index.ts";

const options = () => ({
	...globalOptions(),
	x: { type: "string" as const },
});

test("-xdev keeps its value when x has no explicit short", () => {
	const { values } = parseFlags({
		args: ["-xdev", "--profile", "p0"],
		options: options(),
	});
	assert.strictEqual(values.x, "dev");
	assert.strictEqual(values.profile, "p0");
});

test("-x -dev keeps -dev as x's value", () => {
	const { values } = parseFlags({
		args: ["-x", "-dev", "--profile", "p0"],
		options: options(),
	});
	assert.strictEqual(values.x, "-dev");
	assert.strictEqual(values.profile, "p0");
});

test("-x before a known flag reads as given without a value", () => {
	const { values } = parseFlags({
		args: ["-x", "--profile", "p0"],
		options: options(),
	});
	assert.strictEqual(values.x, true);
	assert.strictEqual(values.profile, "p0");
});

test("--profile -5 selects profile -5 even when a plugin declares short 5", () => {
	// The import-time pass cannot see plugin flags, so the plugin-aware parse
	// must read a dash-digit after --profile as its value, like that pass does.
	for (const args of [
		["--profile", "-5"],
		["--profile", "-5", "--label"],
	]) {
		const { values } = parseFlags({
			args,
			options: {
				...globalOptions(),
				label: { type: "boolean" as const, short: "5" },
			},
		});
		assert.strictEqual(values.profile, "-5");
		assert.strictEqual(
			values.label,
			args.includes("--label") ? true : undefined,
		);
	}
});
