/**
 * Built-ins always win over plugin commands: a plugin command named like a
 * built-in verb, a verb alias or a help topic is not registered, is warned
 * about once (naming the plugin and the shadowed name), and stays out of
 * help and shell completion.
 */

import assert from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { asyncSpawn } from "../utils/spawn.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = "src/index.ts";
const FIXTURE = join(
	__dirname,
	"../fixtures/plugins/plugin-shadowing-builtins",
);

const DATA_DIR = (() => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-shadow-test-"));
	writeFileSync(
		join(dir, "session.json"),
		JSON.stringify({ outputMode: "text" }),
	);
	const dst = join(dir, "plugins", "node_modules", "plugin-shadowing-builtins");
	mkdirSync(dst, { recursive: true });
	cpSync(FIXTURE, dst, { recursive: true });
	return dir;
})();

function c8(...args: string[]) {
	return asyncSpawn("node", ["--experimental-strip-types", CLI, ...args], {
		env: {
			...process.env,
			CAMUNDA_BASE_URL: "http://test-cluster/v2",
			HOME: "/tmp/c8ctl-shadow-test-nonexistent-home",
			C8CTL_DATA_DIR: DATA_DIR,
		},
	});
}

function warningsFor(stderr: string, name: string): string[] {
	return stderr
		.split("\n")
		.filter(
			(l) =>
				l.includes("plugin-shadowing-builtins") &&
				l.includes(`command '${name}'`),
		);
}

describe("plugin commands never shadow built-ins", () => {
	for (const [kind, name] of [
		["verb", "deploy"],
		["alias", "w"],
		["help topic", "env"],
	] as const) {
		test(`a ${kind} collision ('${name}') is warned about once and not registered`, async () => {
			const result = await c8("help", "env");
			const warnings = warningsFor(result.stderr, name);
			assert.strictEqual(
				warnings.length,
				1,
				`expected one warning for '${name}', stderr: ${result.stderr}`,
			);
			assert.match(warnings[0], /built-in/);
			assert.ok(
				!result.stdout.includes(`SHADOW ${name}`),
				`help must not advertise the plugin's '${name}'`,
			);
		});
	}

	test("the help topic page is the built-in one", async () => {
		const result = await c8("help", "env");
		assert.strictEqual(result.status, 0, result.stderr);
		assert.ok(!result.stdout.includes("SHADOW"), result.stdout);
		assert.match(result.stdout, /CAMUNDA_BASE_URL/);
	});

	test("full help and completion advertise only the non-colliding command", async () => {
		const help = await c8("help", "all");
		assert.ok(help.stdout.includes("shadow-ok"), help.stdout);
		assert.ok(!/SHADOW (deploy|w|env)\b/.test(help.stdout), help.stdout);
		for (const shell of ["bash", "zsh", "fish"]) {
			const comp = await c8("completion", shell);
			assert.strictEqual(comp.status, 0, comp.stderr);
			assert.ok(comp.stdout.includes("shadow-ok"), `${shell} completion`);
			assert.ok(
				!/SHADOW (deploy|w|env)\b/.test(comp.stdout),
				`${shell} completion must not list shadowing commands`,
			);
		}
	});

	test("the control command still dispatches to the plugin", async () => {
		const result = await c8("shadow-ok", "x");
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(JSON.parse(result.stdout), {
			from: "plugin-shadowing-builtins",
			name: "shadow-ok",
			args: ["x"],
		});
	});
});
