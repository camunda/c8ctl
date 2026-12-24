/**
 * Start-up: `c8ctl help` and `c8ctl completion <shell>` answer from the
 * plugin command manifest without evaluating any plugin or the SDK (#1660),
 * and the services and framework layers load without the SDKs' main entries.
 */
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

const root = join(import.meta.dirname, "../..");

const SDK_MAIN_ENTRIES = [
	"@camunda8/orchestration-cluster-api/index.js",
	"@camunda8/hub-api/index.js",
	"@camunda8/console-api/index.js",
];

/** The `@camunda8/*` main entries a fresh Node process resolves running `code`. */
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

describe("lazy SDK loading in the services and framework layers", () => {
	for (const barrel of ["services", "framework"]) {
		test(`the ${barrel} barrel evaluates neither SDK's main entry`, () => {
			const loaded = camundaModulesLoadedBy(
				`import("./src/${barrel}/index.ts")`,
			);
			for (const entry of SDK_MAIN_ENTRIES) {
				assert.ok(!loaded.includes(entry), `loaded: ${loaded.join(", ")}`);
			}
		});
	}
});

/**
 * Run `src/index.ts` with `args` against `dataDir` and return its stdout and
 * the modules it resolved: `src/…` and `default-plugins/…` files, files under
 * the data directory, and the `@camunda8/*` main entries.
 */
function traceCli(
	args: string[],
	dataDir: string,
	extraEnv: Record<string, string> = {},
): { stdout: string; loaded: string[] } {
	const hook = `
		import { registerHooks } from "node:module";
		const hits = new Set();
		registerHooks({ resolve(s, c, next) {
			const r = next(s, c);
			const m = /node_modules\\/(@camunda8\\/[^/]+)\\/dist\\/([^/]+)$/.exec(r.url);
			if (m) hits.add(m[1] + "/" + m[2]);
			const local = /\\/((?:src|default-plugins)\\/.+\\.[jt]s)(?:\\?.*)?$/.exec(r.url);
			if (local && !r.url.includes("/node_modules/")) hits.add(local[1]);
			if (r.url.includes("c8ctl-plugin.js")) hits.add("plugin:" + r.url);
			return r;
		} });
		process.on("exit", () => process.stderr.write("\\nTRACE " + JSON.stringify([...hits]) + "\\n"));
	`;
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
				...extraEnv,
			},
		},
	);
	assert.strictEqual(result.status, 0, result.stderr);
	const line = result.stderr.split("\n").find((l) => l.startsWith("TRACE "));
	assert.ok(line, result.stderr);
	return { stdout: result.stdout, loaded: JSON.parse(line.slice(6)) };
}

function evaluatedPlugins(loaded: string[]): string[] {
	return loaded.filter(
		(m) => m.startsWith("default-plugins/") || m.startsWith("plugin:"),
	);
}

/** Install a minimal plugin with one command into `dataDir`. */
function installFakePlugin(dataDir: string, command: string): void {
	const dir = join(dataDir, "plugins", "node_modules", `fake-${command}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: `fake-${command}`,
			version: "1.0.0",
			type: "module",
			keywords: ["c8ctl-plugin"],
		}),
	);
	writeFileSync(
		join(dir, "c8ctl-plugin.js"),
		`export const metadata = { commands: { "${command}": { description: "Fake ${command} command" } } };\nexport const commands = { "${command}": async () => {} };\n`,
	);
}

describe("help and completion fast paths (#1660)", () => {
	let dataDir = "";
	before(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-fast-path-"));
	});
	after(() => rmSync(dataDir, { recursive: true, force: true }));

	test("the first help loads the plugins and records the manifest", () => {
		installFakePlugin(dataDir, "fakealpha");
		const { stdout, loaded } = traceCli(["help", "--json"], dataDir);
		assert.match(stdout, /fakealpha/);
		assert.ok(evaluatedPlugins(loaded).length > 0, loaded.join(", "));
	});

	for (const args of [
		["help"],
		["help", "--json"],
		["--help"],
		["completion", "bash"],
		["completion", "zsh"],
		["completion", "fish"],
	]) {
		test(`c8ctl ${args.join(" ")} then evaluates no plugin and no SDK`, () => {
			const { stdout, loaded } = traceCli(args, dataDir);
			// The short text root help lists only a few plugin names.
			if (args.includes("--json") || args[0] === "completion")
				assert.match(stdout, /fakealpha/);
			else assert.match(stdout, /c8ctl/);
			assert.deepStrictEqual(evaluatedPlugins(loaded), []);
			for (const entry of SDK_MAIN_ENTRIES) {
				assert.ok(!loaded.includes(entry), `loaded ${entry}`);
			}
		});
	}

	test("the fast path prints what loading the plugins prints", () => {
		const fast = traceCli(["completion", "bash"], dataDir).stdout;
		rmSync(join(dataDir, "plugin-manifest.json"));
		const full = traceCli(["completion", "bash"], dataDir);
		assert.ok(evaluatedPlugins(full.loaded).length > 0);
		assert.strictEqual(fast, full.stdout);
	});

	test("installing a plugin makes the manifest stale", () => {
		installFakePlugin(dataDir, "fakebeta");
		const stale = traceCli(["help", "--json"], dataDir);
		assert.match(stale.stdout, /fakebeta/);
		assert.ok(evaluatedPlugins(stale.loaded).length > 0);
		const fresh = traceCli(["help", "--json"], dataDir);
		assert.match(fresh.stdout, /fakebeta/);
		assert.deepStrictEqual(evaluatedPlugins(fresh.loaded), []);
	});

	test("help for a topic still loads the plugins", () => {
		const { loaded } = traceCli(["help", "fakealpha"], dataDir);
		assert.ok(evaluatedPlugins(loaded).length > 0, loaded.join(", "));
	});

	test("a plugin that fails to load keeps the manifest from being written", () => {
		const manifest = join(dataDir, "plugin-manifest.json");
		rmSync(manifest, { force: true });
		const dir = join(dataDir, "plugins", "node_modules", "fake-fakebroken");
		installFakePlugin(dataDir, "fakebroken");
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			'throw new Error("no profile");\n',
		);
		const first = traceCli(["help", "--json"], dataDir);
		assert.ok(evaluatedPlugins(first.loaded).length > 0);
		assert.ok(!existsSync(manifest), "manifest written after a failed load");
		rmSync(dir, { recursive: true, force: true });
	});

	test("a changed CAMUNDA_ environment variable makes the manifest stale", () => {
		traceCli(["help", "--json"], dataDir);
		const fresh = traceCli(["help", "--json"], dataDir);
		assert.deepStrictEqual(evaluatedPlugins(fresh.loaded), []);
		const other = traceCli(["help", "--json"], dataDir, {
			CAMUNDA_DEFAULT_TENANT_ID: "fake-other-tenant",
		});
		assert.ok(evaluatedPlugins(other.loaded).length > 0);
	});

	test("a linked plugin is never served from the manifest", () => {
		const source = mkdtempSync(join(tmpdir(), "c8ctl-linked-plugin-"));
		try {
			installFakePlugin(source, "fakelinked");
			symlinkSync(
				join(source, "plugins", "node_modules", "fake-fakelinked"),
				join(dataDir, "plugins", "node_modules", "fake-fakelinked"),
				process.platform === "win32" ? "junction" : "dir",
			);
			traceCli(["help", "--json"], dataDir);
			const again = traceCli(["help", "--json"], dataDir);
			assert.match(again.stdout, /fakelinked/);
			assert.ok(evaluatedPlugins(again.loaded).length > 0);
		} finally {
			rmSync(join(dataDir, "plugins", "node_modules", "fake-fakelinked"), {
				force: true,
			});
			rmSync(source, { recursive: true, force: true });
		}
	});
	test("a plugin that warns while it loads keeps the manifest from being written", () => {
		const manifest = join(dataDir, "plugin-manifest.json");
		rmSync(manifest, { force: true });
		const dir = join(dataDir, "plugins", "node_modules", "fake-fakewarn");
		installFakePlugin(dataDir, "fakewarn");
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			'globalThis.c8ctl.getLogger().warn("fakewarn warning");\nexport const commands = { fakewarn: async () => {} };\n',
		);
		try {
			traceCli(["help", "--json"], dataDir);
			assert.ok(!existsSync(manifest), "manifest written after a warning");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failed load removes a manifest recorded earlier", () => {
		const manifest = join(dataDir, "plugin-manifest.json");
		const dir = join(dataDir, "plugins", "node_modules", "fake-fakeflaky");
		installFakePlugin(dataDir, "fakeflaky");
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			'if (process.env.FAKE_FLAKY) throw new Error("no profile");\nexport const commands = { fakeflaky: async () => {} };\n',
		);
		try {
			traceCli(["help", "--json"], dataDir);
			assert.ok(existsSync(manifest), "no manifest after a clean load");
			traceCli(["help", "fakealpha"], dataDir, { FAKE_FLAKY: "1" });
			assert.ok(!existsSync(manifest), "manifest kept after a failed load");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a plugin that changes while the plugins load leaves no fresh manifest", () => {
		const manifest = join(dataDir, "plugin-manifest.json");
		const dir = join(dataDir, "plugins", "node_modules", "fake-fakeracy");
		installFakePlugin(dataDir, "fakeracy");
		// Loading the plugin grows its package.json, as an upgrade landing
		// between the load and the save would.
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			`import { appendFileSync } from "node:fs";\nif (process.env.FAKE_RACE) appendFileSync(new URL("./package.json", import.meta.url), " ");\nexport const commands = { fakeracy: async () => {} };\n`,
		);
		try {
			traceCli(["help", "--json"], dataDir);
			assert.ok(existsSync(manifest), "no manifest after a clean load");
			traceCli(["help", "fakealpha"], dataDir, { FAKE_RACE: "1" });
			const next = traceCli(["help", "--json"], dataDir);
			assert.ok(
				evaluatedPlugins(next.loaded).length > 0,
				"manifest written during a racing load was treated as fresh",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a manifest recorded for one profile is not reused for another", () => {
		const dir = join(dataDir, "plugins", "node_modules", "fake-fakectx");
		installFakePlugin(dataDir, "fakectx");
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			`const name = "ctx-" + (globalThis.c8ctl?.invocationProfile ?? "none");\nexport const metadata = { commands: { [name]: { description: "ctx" } } };\nexport const commands = { [name]: async () => {} };\n`,
		);
		try {
			const east = traceCli(["help", "--json", "--profile", "east"], dataDir);
			assert.match(east.stdout, /ctx-east/);
			const west = traceCli(["help", "--json", "--profile", "west"], dataDir);
			assert.match(west.stdout, /ctx-west/);
			assert.doesNotMatch(west.stdout, /ctx-east/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a plugin with dynamicCommands loads on the fast path; the others stay cached (#1671)", () => {
		const dir = join(dataDir, "plugins", "node_modules", "fake-fakedyn");
		installFakePlugin(dataDir, "fakedyn");
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			`const name = "dyn-" + (process.env.FAKE_DYN ?? "a");\nexport const metadata = { dynamicCommands: true, commands: { [name]: { description: "dyn" } } };\nexport const commands = { [name]: async () => {} };\n`,
		);
		try {
			const first = traceCli(["help", "--json"], dataDir);
			assert.match(first.stdout, /dyn-a/);
			const second = traceCli(["help", "--json"], dataDir, { FAKE_DYN: "b" });
			assert.match(second.stdout, /dyn-b/);
			assert.doesNotMatch(second.stdout, /dyn-a/);
			assert.match(second.stdout, /fakealpha/);
			const evaluated = evaluatedPlugins(second.loaded);
			assert.ok(
				evaluated.length === 1 && evaluated[0].includes("fake-fakedyn"),
				evaluated.join(", "),
			);
			const completion = traceCli(["completion", "bash"], dataDir, {
				FAKE_DYN: "c",
			});
			assert.match(completion.stdout, /dyn-c/);
			assert.match(completion.stdout, /fakealpha/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("a dynamic plugin taking over a cached command name falls back to a full load (#1671)", () => {
		// `aaa-*` registers before `fake-*`, so first-registration-wins gives
		// it the name; the warm path must agree with a full load.
		installFakePlugin(dataDir, "fakeclash");
		const dir = join(dataDir, "plugins", "node_modules", "aaa-dyn");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "aaa-dyn",
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl-plugin"],
			}),
		);
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			`const name = process.env.FAKE_CLASH ? "fakeclash" : "aaa-own";\nexport const metadata = { dynamicCommands: true, commands: { [name]: { description: "from aaa-dyn" } } };\nexport const commands = { [name]: async () => {} };\n`,
		);
		try {
			traceCli(["help", "--json"], dataDir);
			const warm = traceCli(["help", "--json"], dataDir, { FAKE_CLASH: "1" });
			assert.match(warm.stdout, /from aaa-dyn/);
			assert.doesNotMatch(warm.stdout, /Fake fakeclash command/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
