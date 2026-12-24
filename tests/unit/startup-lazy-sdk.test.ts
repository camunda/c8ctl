/**
 * Start-up: the core barrel and the `--version` fast path do not evaluate the
 * SDKs' main entries.
 */
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
		assert.ok(
			!loaded.includes("@camunda8/console-api/index.js"),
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

/**
 * Run `src/index.ts` with `args` in a fresh process and return its stdout
 * and the repository modules (`src/…`) and `@camunda8/*` main entries it
 * resolved.
 */
function traceCli(
	args: string[],
	env: Record<string, string> = {},
): { stdout: string; loaded: string[] } {
	const hook = `
		import { registerHooks } from "node:module";
		const hits = new Set();
		registerHooks({ resolve(s, c, next) {
			const r = next(s, c);
			const m = /node_modules\\/(@camunda8\\/[^/]+)\\/dist\\/([^/]+)$/.exec(r.url);
			if (m) hits.add(m[1] + "/" + m[2]);
			const src = /\\/(src\\/.+\\.ts)$/.exec(r.url);
			if (src) hits.add(src[1]);
			return r;
		} });
		process.on("exit", () => process.stderr.write("\\nTRACE " + JSON.stringify([...hits]) + "\\n"));
	`;
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-version-trace-"));
	try {
		const result = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				`data:text/javascript,${encodeURIComponent(hook)}`,
				"src/index.ts",
				...args,
			],
			{
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					C8CTL_DATA_DIR: dataDir,
					C8CTL_OUTPUT_MODE: "",
					...env,
				},
			},
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const line = result.stderr.split("\n").find((l) => l.startsWith("TRACE "));
		assert.ok(line, result.stderr);
		return { stdout: result.stdout, loaded: JSON.parse(line.slice(6)) };
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

describe("--version through the entry point", () => {
	for (const args of [["--version"], ["-v"], ["--version", "--json"]]) {
		test(`c8ctl ${args.join(" ")} loads no registry, services or SDK`, () => {
			const { stdout, loaded } = traceCli(args);
			assert.match(stdout, /\d+\.\d+/);
			if (args.includes("--json")) {
				assert.doesNotThrow(() => JSON.parse(stdout.trim()), stdout);
			}
			assert.ok(loaded.includes("src/version-cli.ts"), loaded.join(", "));
			for (const forbidden of [
				"src/cli.ts",
				"src/framework/command-registry.ts",
				"src/services/index.ts",
				"@camunda8/orchestration-cluster-api/index.js",
				"@camunda8/hub-api/index.js",
				"@camunda8/console-api/index.js",
			]) {
				assert.ok(!loaded.includes(forbidden), `loaded ${forbidden}`);
			}
		});
	}
});
