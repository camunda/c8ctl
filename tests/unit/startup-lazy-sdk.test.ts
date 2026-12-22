/**
 * Start-up: the core barrel and the `--version` fast path do not evaluate the
 * SDKs' main entries (#1651).
 */
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, test } from "node:test";
import { isVersionOnly } from "../../src/version-cli.ts";

const root = join(import.meta.dirname, "../..");

/** The `@camunda8/*` modules a fresh Node process resolves while running `code`. */
function camundaModulesLoadedBy(code: string): string[] {
	const script = `
		const { registerHooks } = require("node:module");
		const hits = new Set();
		registerHooks({ resolve(s, c, next) {
			const r = next(s, c);
			const m = /node_modules\\/(@camunda8\\/[^/]+)\\/dist\\/([^/]+)$/.exec(r.url);
			if (m) hits.add(m[1] + "/" + m[2]);
			return r;
		} });
		${code}.then(() => console.log(JSON.stringify([...hits])));
	`;
	const result = spawnSync(process.execPath, ["-e", script], {
		cwd: root,
		encoding: "utf8",
	});
	assert.strictEqual(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "[]");
}

describe("lazy SDK loading", () => {
	test("the core barrel evaluates neither SDK's main entry", () => {
		const loaded = camundaModulesLoadedBy('import("./src/core/index.ts")');
		assert.ok(
			!loaded.includes("@camunda8/orchestration-cluster-api/index.js"),
			`loaded: ${loaded.join(", ")}`,
		);
		assert.ok(
			!loaded.includes("@camunda8/hub-api/index.js"),
			`loaded: ${loaded.join(", ")}`,
		);
	});

	test("loadClusterSdk loads the factory createClient uses", () => {
		const loaded = camundaModulesLoadedBy(
			'import("./src/core/index.ts").then((m) => m.loadClusterSdk())',
		);
		assert.ok(
			loaded.includes("@camunda8/orchestration-cluster-api/index.js"),
			`loaded: ${loaded.join(", ")}`,
		);
	});
});

describe("--version fast path", () => {
	test("recognises only a bare CLI version request", () => {
		assert.ok(isVersionOnly(["--version"]));
		assert.ok(isVersionOnly(["-v"]));
		assert.ok(isVersionOnly(["--version", "--json"]));
		assert.ok(isVersionOnly(["--json", "-v"]));
		assert.ok(!isVersionOnly([]));
		assert.ok(!isVersionOnly(["--json"]));
		assert.ok(!isVersionOnly(["list", "pi", "--version"]));
		assert.ok(!isVersionOnly(["--version=3"]));
		assert.ok(!isVersionOnly(["--version", "--profile", "x"]));
	});
});
