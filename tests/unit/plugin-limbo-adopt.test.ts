/**
 * Limbo plugins (#1049): installed in the plugin store but missing from
 * plugins.json. upgrade/downgrade/sync adopt them; list marks them.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { buildNpmInvocation } from "../../src/utils/shared/npm-exec.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

const NAME = "c8ctl-plugin-limbo-adopt-test";

function run(dataDir: string, ...args: string[]) {
	return runWithEnv(dataDir, {}, ...args);
}

function runWithEnv(
	dataDir: string,
	extraEnv: Record<string, string>,
	...args: string[]
) {
	const result = spawnSync(
		"node",
		[
			"--experimental-strip-types",
			join(process.cwd(), "src/index.ts"),
			...args,
		],
		{
			encoding: "utf-8",
			stdio: "pipe",
			timeout: DEFAULT_CLI_TIMEOUT,
			env: {
				...process.env,
				C8CTL_DATA_DIR: dataDir,
				// Never reach the real registry: installs fail fast, offline.
				npm_config_registry: "http://127.0.0.1:9/",
				npm_config_fetch_retries: "0",
				npm_config_offline: "true",
				...extraEnv,
			},
		},
	);
	return { ...result, output: `${result.stdout}${result.stderr}` };
}

function registeredNames(dataDir: string): string[] {
	const path = join(dataDir, "plugins.json");
	if (!existsSync(path)) return [];
	const parsed: { plugins: Array<{ name: string; source: string }> } =
		JSON.parse(readFileSync(path, "utf-8"));
	return parsed.plugins.map((p) => `${p.name}=${p.source}`);
}

describe("limbo plugins are adopted (#1049)", () => {
	let dataDir: string;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-limbo-"));
		const pkgDir = join(dataDir, "plugins", "node_modules", NAME);
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(
			join(pkgDir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({
				name: NAME,
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl-plugin"],
			}),
		);
	});

	beforeEach(() => {
		// A store manifest listing the plugins from the registry: adoption
		// requires a known registry source (fail closed otherwise).
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: {
					[NAME]: "^1.0.0",
				},
			}),
		);
	});

	function writeRegistry(plugins: Array<{ name: string; source: string }>) {
		writeFileSync(
			join(dataDir, "plugins.json"),
			JSON.stringify({
				plugins: plugins.map((p) => ({
					...p,
					installedAt: new Date(0).toISOString(),
				})),
			}),
		);
	}

	for (const [label, arg] of [
		["the full spec", `${NAME}@1.0.0`],
		["the bare name", NAME],
	]) {
		test(`unload plugin by ${label} removes a version-pinned registration`, () => {
			writeRegistry([{ name: `${NAME}@1.0.0`, source: `${NAME}@1.0.0` }]);
			const r = run(dataDir, "unload", "plugin", arg);
			assert.strictEqual(r.status, 0, r.output);
			assert.deepStrictEqual(registeredNames(dataDir), []);
			assert.ok(
				!existsSync(join(dataDir, "plugins", "node_modules", NAME)),
				r.output,
			);
		});
	}

	test("unload plugin removes every registration sharing the store directory", () => {
		writeRegistry([
			{ name: NAME, source: NAME },
			{ name: `${NAME}@1.0.0`, source: `${NAME}@1.0.0` },
		]);
		const r = run(dataDir, "unload", "plugin", NAME);
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});

	test("unload plugin by alias spec removes the alias registration", () => {
		const spec = `${NAME}@npm:real-pkg@1.0.0`;
		writeRegistry([{ name: spec, source: spec }]);
		const r = run(dataDir, "unload", "plugin", spec);
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});

	for (const scoped of ["@scope/_plugin", "@scope/.plugin"]) {
		test(`unload --force accepts the valid scoped npm name ${scoped}`, () => {
			const dir = join(
				dataDir,
				"plugins",
				"node_modules",
				...scoped.split("/"),
			);
			mkdirSync(dir, { recursive: true });
			writeRegistry([{ name: scoped, source: scoped }]);
			const r = run(dataDir, "unload", "plugin", scoped, "--force");
			assert.strictEqual(r.status, 0, r.output);
			assert.doesNotMatch(r.output, /Invalid plugin name/);
			assert.deepStrictEqual(registeredNames(dataDir), []);
			assert.ok(!existsSync(dir), r.output);
		});
	}

	test("unload plugin removes the directory when npm uninstall succeeds but leaves it", {
		skip: process.platform === "win32",
	}, () => {
		// Some npm versions (10.9 and 11.19 on Linux and Windows) exit 0
		// without removing a package the store's package.json doesn't list.
		const binDir = join(dataDir, "stub-bin");
		mkdirSync(binDir, { recursive: true });
		const stub = join(binDir, "npm");
		writeFileSync(stub, "#!/bin/sh\nexit 0\n");
		chmodSync(stub, 0o755);
		const dir = join(dataDir, "plugins", "node_modules", NAME);
		mkdirSync(dir, { recursive: true });
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = runWithEnv(
			dataDir,
			{ PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
			"unload",
			"plugin",
			NAME,
		);
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(registeredNames(dataDir), []);
		assert.ok(!existsSync(dir), r.output);
	});

	for (const { label, manifest, warning } of [
		{
			label: "another store package depends on it",
			manifest: JSON.stringify({
				name: "dependent-plugin",
				version: "1.0.0",
				dependencies: { [NAME]: "^1.0.0" },
			}),
			warning: "because dependent-plugin depends on it",
		},
		{
			label: "a store manifest can't be read",
			manifest: "{ not json",
			warning: "the manifest of dependent-plugin could not be read",
		},
	]) {
		test(`unload plugin keeps a leftover directory when ${label}`, {
			skip: process.platform === "win32",
		}, () => {
			const binDir = join(dataDir, "stub-bin");
			mkdirSync(binDir, { recursive: true });
			const stub = join(binDir, "npm");
			writeFileSync(stub, "#!/bin/sh\nexit 0\n");
			chmodSync(stub, 0o755);
			const nm = join(dataDir, "plugins", "node_modules");
			const dir = join(nm, NAME);
			mkdirSync(dir, { recursive: true });
			const dependent = join(nm, "dependent-plugin");
			mkdirSync(dependent, { recursive: true });
			writeFileSync(join(dependent, "package.json"), manifest);
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = runWithEnv(
				dataDir,
				{ PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
				"unload",
				"plugin",
				NAME,
			);
			assert.strictEqual(r.status, 0, r.output);
			assert.deepStrictEqual(registeredNames(dataDir), []);
			assert.ok(existsSync(dir), r.output);
			assert.ok(
				r.output.includes(`npm uninstall left ${NAME} in the plugin store`),
				r.output,
			);
			assert.ok(r.output.includes(warning), r.output);
		});
	}

	for (const bad of ["../escape", "@scope/..", "@../x", "_plugin", ".plugin"]) {
		test(`unload --force rejects the invalid name ${bad}`, () => {
			const r = run(dataDir, "unload", "plugin", bad, "--force");
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /Invalid plugin name/);
			assert.ok(existsSync(join(dataDir, "plugins", "node_modules", NAME)));
		});
	}

	test("upgrade plugin without a version ignores a pin left by a downgrade", () => {
		writeRegistry([{ name: NAME, source: `${NAME}@0.9.0` }]);
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.match(r.output, new RegExp(`${NAME}@latest`));
		assert.doesNotMatch(r.output, new RegExp(`${NAME}@0\\.9\\.0`));
	});

	/**
	 * Run a CLI upgrade against a stub `npm` on PATH that records its install
	 * spec and succeeds, so the registry write after a successful install runs.
	 */
	function upgradeWithStubNpm(...args: string[]) {
		const binDir = join(dataDir, "stub-bin");
		mkdirSync(binDir, { recursive: true });
		const log = join(dataDir, "npm-args.log");
		const stub = join(binDir, "npm");
		writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`);
		chmodSync(stub, 0o755);
		const r = spawnSync(
			"node",
			[
				"--experimental-strip-types",
				join(process.cwd(), "src/index.ts"),
				...args,
			],
			{
				encoding: "utf-8",
				stdio: "pipe",
				timeout: DEFAULT_CLI_TIMEOUT,
				env: {
					...process.env,
					C8CTL_DATA_DIR: dataDir,
					PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
				},
			},
		);
		const installs = existsSync(log)
			? readFileSync(log, "utf-8")
					.split("\n")
					.filter((l) => l.startsWith("install "))
			: [];
		return { status: r.status, output: `${r.stdout}${r.stderr}`, installs };
	}

	const posixOnly = { skip: process.platform === "win32" };

	for (const c of [
		{
			label: "package name",
			reg: { name: NAME, source: `${NAME}@0.9.0` },
			spec: `${NAME}@latest`,
			saved: NAME,
		},
		{
			label: "version-qualified registry name",
			reg: { name: `${NAME}@0.9.0`, source: `${NAME}@0.9.0` },
			spec: `${NAME}@latest`,
			saved: NAME,
		},
		{
			label: "npm alias",
			reg: { name: NAME, source: `${NAME}@npm:real-pkg@0.9.0` },
			spec: `${NAME}@npm:real-pkg@latest`,
			saved: `${NAME}@npm:real-pkg`,
		},
		{
			label: "Git ref",
			reg: { name: NAME, source: "git+https://example.com/x.git#v0.9.0" },
			spec: "git+https://example.com/x.git",
			saved: "git+https://example.com/x.git",
		},
		{
			label: "npm package named git",
			reg: { name: "git", source: "git@0.9.0" },
			spec: "git@latest",
			saved: "git",
		},
		{
			label: "SSH Git source",
			reg: { name: NAME, source: "git@example.com:o/x.git#v0.9.0" },
			spec: "git@example.com:o/x.git",
			saved: "git@example.com:o/x.git",
		},
		{
			label: "SSH Git source with a non-git user",
			reg: {
				name: NAME,
				source: "deploy@git.example.com:org/plugin.git#v0.9.0",
			},
			spec: "deploy@git.example.com:org/plugin.git",
			saved: "deploy@git.example.com:org/plugin.git",
		},
		{
			label: "Git source with a ref ending in .tgz",
			reg: { name: NAME, source: "git+https://example.com/x.git#release.tgz" },
			spec: "git+https://example.com/x.git",
			saved: "git+https://example.com/x.git",
		},
		{
			label: "local .tgz archive",
			reg: { name: NAME, source: "my-plugin.tgz" },
			spec: "my-plugin.tgz",
			saved: "my-plugin.tgz",
		},
		{
			label: "local .tar.gz archive",
			reg: { name: NAME, source: "my-plugin.tar.gz" },
			spec: "my-plugin.tar.gz",
			saved: "my-plugin.tar.gz",
		},
	]) {
		test(
			`successful plain upgrade saves the unpinned source (${c.label})`,
			posixOnly,
			() => {
				writeRegistry([c.reg]);
				// The store guard blocks while the fixture plugin sits
				// unregistered in the store; drop it when another name is upgraded.
				if (c.reg.name !== NAME)
					rmSync(join(dataDir, "plugins", "node_modules", NAME), {
						recursive: true,
						force: true,
					});
				const r = upgradeWithStubNpm("upgrade", "plugin", c.reg.name);
				assert.strictEqual(r.status, 0, r.output);
				assert.ok(
					r.installs.some((l) => l.split(" ").includes(c.spec)),
					`expected install of ${c.spec}, got ${JSON.stringify(r.installs)}`,
				);
				assert.deepStrictEqual(registeredNames(dataDir), [
					`${c.reg.name}=${c.saved}`,
				]);
			},
		);
	}

	test("successful versioned upgrade still saves its pin", posixOnly, () => {
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = upgradeWithStubNpm("upgrade", "plugin", NAME, "1.2.3");
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(registeredNames(dataDir), [`${NAME}=${NAME}@1.2.3`]);
	});

	test("sync plugins does not re-adopt a version-pinned registration", () => {
		writeRegistry([{ name: `${NAME}@1.0.0`, source: `${NAME}@1.0.0` }]);
		const r = run(dataDir, "sync", "plugins");
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), [
			`${NAME}@1.0.0=${NAME}@1.0.0`,
		]);
	});

	test("sync plugins does not re-adopt a scoped version-pinned registration", () => {
		const scoped = "@limbo-scope/c8ctl-plugin-x";
		const dir = join(dataDir, "plugins", "node_modules", ...scoped.split("/"));
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: scoped,
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl"],
			}),
		);
		writeRegistry([
			{ name: NAME, source: NAME },
			{ name: `${scoped}@^1`, source: `${scoped}@^1` },
		]);
		const r = run(dataDir, "sync", "plugins");
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.strictEqual(registeredNames(dataDir).length, 2);
	});

	test("adopting an npm-aliased plugin records an alias source", () => {
		const alias = "c8ctl-plugin-limbo-alias";
		const dir = join(dataDir, "plugins", "node_modules", alias);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "real-plugin-pkg",
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl"],
			}),
		);
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: { [alias]: "npm:real-plugin-pkg@^1.0.0" },
			}),
		);
		// Register the base plugin: an unregistered unlisted one blocks the store.
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "downgrade", "plugin", alias, "0.9.0");
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), [
			`${NAME}=${NAME}`,
			`${alias}=${alias}@npm:real-plugin-pkg`,
		]);
		assert.match(
			r.output,
			/c8ctl-plugin-limbo-alias@npm:real-plugin-pkg@0\.9\.0/,
		);
	});

	test("an npm alias named git is not mistaken for an SSH Git source", () => {
		const alias = "git";
		const dir = join(dataDir, "plugins", "node_modules", alias);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "real-plugin-pkg",
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl"],
			}),
		);
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: { [alias]: "npm:real-plugin-pkg@^1.0.0" },
			}),
		);
		// Register the base plugin: an unregistered unlisted one blocks the store.
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "downgrade", "plugin", alias, "0.9.0");
		assert.match(r.output, /git@npm:real-plugin-pkg@0\.9\.0/);
		assert.doesNotMatch(r.output, /git@npm:real-plugin-pkg#/);
	});

	function writePlugin(
		dir: string,
		name: string,
		deps?: Record<string, string>,
	) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name,
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl"],
				...(deps ? { dependencies: deps } : {}),
			}),
		);
	}

	// A dependency of a registered plugin does not block: npm keeps it (#1284).
	for (const [label, hoisted] of [
		["a registered plugin's hoisted dependency does not block", true],
		["an unrelated unknown-source plugin still blocks", false],
	] as const) {
		test(`store guard: ${label}`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(
				join(dataDir, "plugins", "node_modules", other),
				other,
				hoisted ? { [dep]: "^1.0.0" } : undefined,
			);
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			if (hoisted)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
			assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
		});
	}

	test("store guard: any unregistered plugin blocks, even one the store manifest lists at a matching version", () => {
		const other = "c8ctl-plugin-other";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
		writePlugin(join(dataDir, "plugins", "node_modules", other), other);
		writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.match(r.output, /Not modifying the plugin store/);
		assert.match(r.output, /c8ctl-plugin-other/);
		assert.match(r.output, /c8ctl unload plugin <name> --force/);
		assert.match(r.output, /pass --force/);
		assert.doesNotMatch(r.output, /Upgrading plugin/);
	});

	for (const args of [
		["upgrade", "plugin", NAME],
		["downgrade", "plugin", NAME, "1.0.0"],
		["sync", "plugin"],
		["load", "plugin", NAME],
	]) {
		test(`store guard: ${args[0]} --force proceeds past unregistered plugins with a warning`, () => {
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir, "plugins", "node_modules", other), other);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "file:../other" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = run(dataDir, ...args, "--force");
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			assert.match(
				r.output,
				/unregistered plugin\(s\) c8ctl-plugin-other \(--force\)/,
			);
		});
	}

	for (const [label, overrides] of [
		["a top-level override", { "c8ctl-plugin-other": "2.0.0" }],
		["a version-keyed override", { "c8ctl-plugin-other@^1": "2.0.0" }],
		["a nested override", { "some-parent": { "c8ctl-plugin-other": "2.0.0" } }],
		["a non-object overrides field", "broken"],
	] as const) {
		test(`store guard: an unregistered manifest-listed plugin with ${label} blocks`, () => {
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir, "plugins", "node_modules", other), other);
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				JSON.stringify({
					dependencies: { [NAME]: "^1.0.0", [other]: "^1.0.0" },
					overrides,
				}),
			);
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	for (const [label, manifest] of [
		[
			"listed with a file spec",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "file:../other",
				},
			},
		],
		[
			"listed only as an optional peer with a file spec",
			{
				dependencies: { [NAME]: "^1.0.0" },
				peerDependencies: { "c8ctl-plugin-other": "file:../other" },
				peerDependenciesMeta: { "c8ctl-plugin-other": { optional: true } },
			},
		],
		[
			"listed only as an optional peer with a matching range",
			{
				dependencies: { [NAME]: "^1.0.0" },
				peerDependencies: { "c8ctl-plugin-other": "^1.0.0" },
				peerDependenciesMeta: { "c8ctl-plugin-other": { optional: true } },
			},
		],
		[
			"listed at a range its installed version does not match",
			{
				dependencies: { [NAME]: "^1.0.0", "c8ctl-plugin-other": "^2.0.0" },
			},
		],
	] as const) {
		test(`store guard: an unregistered plugin ${label} blocks`, () => {
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir, "plugins", "node_modules", other), other);
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				JSON.stringify(manifest),
			);
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	test("store guard: load --from does not exempt an unregistered dependency of the plugin it replaces", () => {
		const dep = "c8ctl-plugin-hoisted-dep";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME, {
			[dep]: "^1.0.0",
		});
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "^1.0.0" });
		writeRegistry([{ name: NAME, source: NAME }]);
		const src = join(dataDir, "src-plugin");
		writePlugin(src, NAME);
		const r = run(dataDir, "load", "plugin", "--from", `file://${src}`);
		assert.match(r.output, /Not modifying the plugin store/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	test("unload --force of an unregistered file-spec plugin drops its store manifest entry", () => {
		const other = "c8ctl-plugin-other";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
		writePlugin(join(dataDir, "plugins", "node_modules", other), other);
		writeStoreManifest({ [NAME]: "^1.0.0", [other]: "file:../other" });
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "unload", "plugin", other, "--force");
		assert.ok(
			!existsSync(join(dataDir, "plugins", "node_modules", other)),
			r.output,
		);
		const manifest = JSON.parse(
			readFileSync(join(dataDir, "plugins", "package.json"), "utf-8"),
		);
		assert.deepStrictEqual(manifest.dependencies, { [NAME]: "^1.0.0" });
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", NAME)));
	});

	test("store guard: a dependency satisfied by a nested copy does not exempt the top-level plugin of that name", () => {
		const dep = "c8ctl-plugin-hoisted-dep";
		const parent = join(dataDir, "plugins", "node_modules", NAME);
		writePlugin(parent, NAME, { [dep]: "^1.0.0" });
		writePlugin(join(parent, "node_modules", dep), dep);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.match(r.output, /Not modifying the plugin store/);
	});

	for (const [label, otherSpec, peerOnly, exempt] of [
		["an optional peer edge", "^1.0.0", true, false],
		// npm replaces a parent its store spec rejects, and the new version
		// may drop the dependency: not exempt (a satisfied spec is).
		[
			"a parent installed at a version its store spec rejects",
			"^2.0.0",
			false,
			false,
		],
		[
			"a parent installed at a version its store spec accepts",
			"^1.0.0",
			false,
			true,
		],
		["a parent whose store spec is a dist-tag", "next", false, true],
	] as const) {
		test(`store guard: ${label} ${exempt ? "exempts" : "does not exempt"} the dependency`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			const otherDir = join(dataDir, "plugins", "node_modules", other);
			writePlugin(otherDir, other, peerOnly ? undefined : { [dep]: "^1.0.0" });
			if (peerOnly) {
				const pj = join(otherDir, "package.json");
				writeFileSync(
					pj,
					JSON.stringify({
						...JSON.parse(readFileSync(pj, "utf-8")),
						peerDependencies: { [dep]: "^1.0.0" },
						peerDependenciesMeta: { [dep]: { optional: true } },
					}),
				);
			}
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: otherSpec });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			if (exempt)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	test("store guard: a required peer edge exempts the dependency (npm installs it)", () => {
		const dep = "c8ctl-plugin-hoisted-dep";
		const other = "c8ctl-plugin-other";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
		const otherDir = join(dataDir, "plugins", "node_modules", other);
		writePlugin(otherDir, other);
		const pj = join(otherDir, "package.json");
		writeFileSync(
			pj,
			JSON.stringify({
				...JSON.parse(readFileSync(pj, "utf-8")),
				peerDependencies: { [dep]: "^1.0.0" },
			}),
		);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
		writeRegistry([
			{ name: NAME, source: NAME },
			{ name: other, source: other },
		]);
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.doesNotMatch(r.output, /Not modifying the plugin store/);
	});

	for (const [label, registered] of [
		["a full-spec registration", `${NAME}@1.0.0`],
		["an alias registration", `${NAME}@npm:real-pkg@^1`],
	] as const) {
		test(`store guard: sync of ${label} does not exempt the reinstalled plugin's dependencies`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			// The plugin is not installed, so sync reinstalls it.
			writeRegistry([{ name: registered, source: registered }]);
			const r = run(dataDir, "sync", "plugins");
			assert.match(r.output, /Not modifying the plugin store/);
		});

		test(`store guard: sync of an installed ${label.slice(label.indexOf(" ") + 1)} exempts its own dependencies (rebuild)`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME, {
				[dep]: "^1.0.0",
			});
			writeRegistry([{ name: registered, source: registered }]);
			const r = run(dataDir, "sync", "plugins");
			// The guard does not block the rebuild (a failed rebuild in this
			// sandbox falls through to the guarded fresh install).
			assert.match(r.output, /attempting rebuild/);
		});
	}

	function writeStoreManifest(
		deps: Record<string, string>,
		optional?: Record<string, string>,
	) {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: deps,
				...(optional ? { optionalDependencies: optional } : {}),
			}),
		);
	}

	for (const [label, depVersion, deps, optional, manifest] of [
		[
			"a parent registered but not listed in the store manifest",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "^1.0.0" },
			undefined,
			false,
		],
		// npm keeps (or replaces) the dependency for its parent: it is never
		// pruned, whatever its version or spec.
		[
			"a prerelease outside the requested range",
			"1.1.0-beta.1",
			{ "c8ctl-plugin-hoisted-dep": "^1.0.0" },
			undefined,
			true,
		],
		[
			"a satisfied regular spec overridden by an optional file spec",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "1.0.0" },
			{ "c8ctl-plugin-hoisted-dep": "file:../dep" },
			true,
		],
	] as const) {
		test(`store guard: ${label} ${manifest ? "exempts" : "does not exempt"} the dependency`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			const otherDir = join(dataDir, "plugins", "node_modules", other);
			writePlugin(otherDir, other, deps);
			if (optional) {
				const pj = join(otherDir, "package.json");
				writeFileSync(
					pj,
					JSON.stringify({
						...JSON.parse(readFileSync(pj, "utf-8")),
						optionalDependencies: optional,
					}),
				);
			}
			const depDir = join(dataDir, "plugins", "node_modules", dep);
			writePlugin(depDir, dep);
			const depPj = join(depDir, "package.json");
			writeFileSync(
				depPj,
				JSON.stringify({
					...JSON.parse(readFileSync(depPj, "utf-8")),
					version: depVersion,
				}),
			);
			if (manifest) writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			else writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			if (manifest)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	for (const [label, range] of [
		["a version that does not satisfy the requested range", "^2.0.0"],
		["a non-semver (local) spec", "file:../dep"],
	] as const) {
		test(`store guard: a dependency resolved to ${label} does not exempt it`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir, "plugins", "node_modules", other), other, {
				[dep]: range,
			});
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	for (const args of [
		["upgrade", "plugin", NAME],
		["downgrade", "plugin", NAME, "0.9.0"],
		["unload", "plugin", NAME],
	]) {
		test(`store guard: ${args[0]} does not exempt dependencies of the plugin it may remove`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = run(dataDir, ...args);
			assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	for (const [label, manifest, exempt] of [
		[
			"a root whose devDependencies spec (npm's precedence) it does not satisfy",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "^1.0.0",
				},
				devDependencies: { "c8ctl-plugin-other": "^2.0.0" },
			},
			false,
		],
		[
			"a root whose devDependencies spec it satisfies over a failing dependencies spec",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "^2.0.0",
				},
				devDependencies: { "c8ctl-plugin-other": "^1.0.0" },
			},
			true,
		],
		[
			"a root with overrides (not modeled)",
			{
				dependencies: { [NAME]: "^1.0.0", "c8ctl-plugin-other": "^1.0.0" },
				overrides: { "c8ctl-plugin-hoisted-dep": "^2.0.0" },
			},
			false,
		],
		[
			"a root whose npm alias names another version",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "npm:c8ctl-plugin-other@^2.0.0",
				},
			},
			false,
		],
		[
			"a root whose npm alias the copy satisfies",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "npm:c8ctl-plugin-other@^1.0.0",
				},
			},
			true,
		],
		[
			"a root listed only as an optional peer",
			{
				dependencies: { [NAME]: "^1.0.0" },
				peerDependencies: { "c8ctl-plugin-other": "^1.0.0" },
				peerDependenciesMeta: { "c8ctl-plugin-other": { optional: true } },
			},
			false,
		],
	] as const) {
		test(`store guard: ${label} ${exempt ? "exempts" : "does not exempt"} its dependency`, () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir, "plugins", "node_modules", other), other, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				JSON.stringify(manifest),
			);
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			if (exempt)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	test("store guard: a dependency reached only through the mutation target is not exempt", () => {
		const dep = "c8ctl-plugin-hoisted-dep";
		const other = "c8ctl-plugin-other";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME, {
			[dep]: "^1.0.0",
		});
		writePlugin(join(dataDir, "plugins", "node_modules", other), other, {
			[NAME]: "^1.0.0",
		});
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
		writeRegistry([
			{ name: NAME, source: NAME },
			{ name: other, source: other },
		]);
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.match(r.output, /Not modifying the plugin store/);
	});

	test("unload --force refuses to delete a dependency of a registered plugin (#1283)", () => {
		const dep = "c8ctl-plugin-hoisted-dep";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME, {
			[dep]: "^1.0.0",
		});
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "^1.0.0" });
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.notStrictEqual(r.status, 0, r.output);
		assert.match(r.output, /Not removing "c8ctl-plugin-hoisted-dep"/);
		assert.match(r.output, /c8ctl-plugin-limbo-adopt-test depends on it/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	test("unload --force keeps a package a nested store package depends on (#1278)", () => {
		const dep = "c8ctl-plugin-qa-b";
		const parent = join(dataDir, "plugins", "node_modules", NAME);
		writePlugin(parent, NAME, { "qa-lib-c": "^2.0.0" });
		const nested = join(parent, "node_modules", "qa-lib-c");
		mkdirSync(nested, { recursive: true });
		writeFileSync(
			join(nested, "package.json"),
			JSON.stringify({
				name: "qa-lib-c",
				version: "2.0.0",
				dependencies: { [dep]: "^1.0.0" },
			}),
		);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "^1.0.0" });
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.notStrictEqual(r.status, 0, r.output);
		assert.match(r.output, /qa-lib-c depends on it/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	test("unload --force keeps a package when a store manifest is missing", () => {
		const dep = "c8ctl-plugin-qa-b";
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		mkdirSync(join(dataDir, "plugins", "node_modules", "no-manifest"), {
			recursive: true,
		});
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.notStrictEqual(r.status, 0, r.output);
		assert.match(r.output, /manifest of no-manifest could not be read/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	test("unload --force keeps a package a dot-named scoped package depends on", () => {
		const dep = "c8ctl-plugin-qa-b";
		const scoped = join(dataDir, "plugins", "node_modules", "@qa", ".dotted");
		mkdirSync(scoped, { recursive: true });
		writeFileSync(
			join(scoped, "package.json"),
			JSON.stringify({ name: "@qa/.dotted", dependencies: { [dep]: "^1" } }),
		);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.notStrictEqual(r.status, 0, r.output);
		assert.match(r.output, /@qa\/\.dotted depends on it/);
	});

	test("unload --force keeps a package whose only dependent has a nested copy (subpaths may still resolve to it)", () => {
		const dep = "c8ctl-plugin-qa-b";
		const parent = join(dataDir, "plugins", "node_modules", NAME);
		writePlugin(parent, NAME, { [dep]: "^2.0.0" });
		writePlugin(join(parent, "node_modules", dep), dep);
		writeFileSync(join(parent, "node_modules", dep, "index.js"), "");
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.match(r.output, /depends on it/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	test("unload --force keeps a package whose nested copy has no entry point", () => {
		const dep = "c8ctl-plugin-qa-b";
		const parent = join(dataDir, "plugins", "node_modules", NAME);
		writePlugin(parent, NAME, { [dep]: "^1.0.0" });
		// require() falls back to the top-level copy past this one.
		const nested = join(parent, "node_modules", dep);
		mkdirSync(nested, { recursive: true });
		writeFileSync(
			join(nested, "package.json"),
			JSON.stringify({ name: dep, version: "1.0.0" }),
		);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.match(r.output, /depends on it/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	test("unload --force keeps a package whose nested copy has only a c8ctl-plugin entry", () => {
		const dep = "c8ctl-plugin-qa-b";
		const parent = join(dataDir, "plugins", "node_modules", NAME);
		writePlugin(parent, NAME, { [dep]: "^1.0.0" });
		// require() does not load c8ctl-plugin.js: it falls back past this copy.
		writePlugin(join(parent, "node_modules", dep), dep);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeFileSync(
			join(dataDir, "plugins", "node_modules", dep, "index.js"),
			"",
		);
		const r = run(dataDir, "unload", "plugin", dep, "--force");
		assert.match(r.output, /depends on it/);
		assert.ok(existsSync(join(dataDir, "plugins", "node_modules", dep)));
	});

	for (const [label, deps, optional, exempt] of [
		[
			"an optionalDependencies range the copy fails overrides dependencies",
			{ "c8ctl-plugin-shared": "^1.0.0" },
			{ "c8ctl-plugin-shared": "^2.0.0" },
			false,
		],
		[
			"an optionalDependencies range the copy satisfies overrides dependencies",
			{ "c8ctl-plugin-shared": "^2.0.0" },
			{ "c8ctl-plugin-shared": "^1.0.0" },
			true,
		],
	] as const) {
		test(`store guard: ${label}`, () => {
			const shared = "c8ctl-plugin-shared";
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir, "plugins", "node_modules", other), other);
			const otherPj = join(
				dataDir,
				"plugins",
				"node_modules",
				other,
				"package.json",
			);
			writeFileSync(
				otherPj,
				JSON.stringify({
					...JSON.parse(readFileSync(otherPj, "utf-8")),
					dependencies: deps,
					optionalDependencies: optional,
				}),
			);
			writePlugin(join(dataDir, "plugins", "node_modules", shared), shared, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			if (exempt)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	for (const order of ["rejecting first", "accepting first"]) {
		test(`store guard: a copy one registered plugin accepts exempts its dependencies (${order})`, () => {
			const shared = "c8ctl-plugin-shared";
			const dep = "c8ctl-plugin-hoisted-dep";
			// Registered plugins are visited in directory order: a-… before b-….
			const [first, second] =
				order === "rejecting first"
					? ["c8ctl-plugin-a-rejects", "c8ctl-plugin-b-accepts"]
					: ["c8ctl-plugin-a-accepts", "c8ctl-plugin-b-rejects"];
			writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME);
			for (const name of [first, second])
				writePlugin(join(dataDir, "plugins", "node_modules", name), name, {
					[shared]: name.endsWith("rejects") ? "^2.0.0" : "^1.0.0",
				});
			writePlugin(join(dataDir, "plugins", "node_modules", shared), shared, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
			writeStoreManifest({
				[NAME]: "^1.0.0",
				[first]: "^1.0.0",
				[second]: "^1.0.0",
			});
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: first, source: first },
				{ name: second, source: second },
			]);
			const r = run(dataDir, "upgrade", "plugin", NAME);
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
		});
	}

	test("store guard: load --from a source without a package name exempts no dependency", () => {
		const dep = "c8ctl-plugin-hoisted-dep";
		writePlugin(join(dataDir, "plugins", "node_modules", NAME), NAME, {
			[dep]: "^1.0.0",
		});
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "^1.0.0" });
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			"https://example.invalid/plugin.tgz",
		);
		assert.match(r.output, /Not modifying the plugin store/);
	});

	test("store guard: a dependency reached through a nested package of a registered plugin does not block", () => {
		const dep = "c8ctl-plugin-qa-b";
		const parent = join(dataDir, "plugins", "node_modules", NAME);
		writePlugin(parent, NAME, { "qa-lib-c": "^2.0.0" });
		const nested = join(parent, "node_modules", "qa-lib-c");
		mkdirSync(nested, { recursive: true });
		writeFileSync(
			join(nested, "package.json"),
			JSON.stringify({
				name: "qa-lib-c",
				version: "2.0.0",
				dependencies: { [dep]: "^1.0.0" },
			}),
		);
		writePlugin(join(dataDir, "plugins", "node_modules", dep), dep);
		writeStoreManifest({ [NAME]: "file:../a.tgz" });
		writeRegistry([{ name: NAME, source: "file:///a.tgz" }]);
		const r = run(dataDir, "sync", "plugins");
		assert.doesNotMatch(r.output, /Not modifying the plugin store/);
	});

	// Each omission setting on its own, and all together: `--omit=optional`
	// alone is the path a user's npmrc most often sets. The unit matrix runs
	// this on Windows with the newest Node (and its bundled npm), where npm
	// prints config deprecation warnings; they must never fail the command.
	for (const [label, omitEnv] of [
		["npm_config_omit=optional", { npm_config_omit: "optional" }],
		["npm_config_omit=dev", { npm_config_omit: "dev" }],
		["npm_config_production=true", { npm_config_production: "true" }],
		["NODE_ENV=production", { NODE_ENV: "production" }],
		[
			"omit=dev,optional with production config",
			{
				npm_config_omit: "dev,optional",
				npm_config_production: "true",
				NODE_ENV: "production",
			},
		],
	] as const) {
		test(`npm config ${label} never prunes existing plugins`, () => {
			const keepDev = "c8ctl-plugin-keep-dev";
			const keepOpt = "c8ctl-plugin-keep-opt";
			writePlugin(join(dataDir, "src-dev"), keepDev);
			writePlugin(join(dataDir, "src-opt"), keepOpt);
			const pluginsDir = join(dataDir, "plugins");
			rmSync(join(pluginsDir, "node_modules"), {
				recursive: true,
				force: true,
			});
			const victim = join(dataDir, "src-victim");
			writePlugin(victim, NAME);
			writeFileSync(
				join(pluginsDir, "package.json"),
				JSON.stringify({
					dependencies: { [NAME]: "file:../src-victim" },
					devDependencies: { [keepDev]: "file:../src-dev" },
					optionalDependencies: { [keepOpt]: "file:../src-opt" },
				}),
			);
			const inv = buildNpmInvocation({
				args: ["install", "--prefix", pluginsDir],
			});
			// On Windows (shell: true) pass one pre-built command line with no
			// argument array, as npm-exec.ts does, to avoid DEP0190.
			const setup = spawnSync(
				inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
				inv.shell ? [] : inv.args,
				{
					encoding: "utf-8",
					shell: inv.shell,
					...(inv.cwd ? { cwd: inv.cwd } : {}),
					env: { ...process.env, npm_config_offline: "true" },
				},
			);
			assert.strictEqual(setup.status, 0, `${setup.stdout}${setup.stderr}`);
			for (const kept of [keepDev, keepOpt, NAME]) {
				assert.ok(
					existsSync(join(pluginsDir, "node_modules", kept)),
					`setup must install ${kept}: ${setup.stdout}${setup.stderr}`,
				);
			}
			writeRegistry([
				{ name: NAME, source: "file:../src-victim" },
				{ name: keepDev, source: "file:../src-dev" },
				{ name: keepOpt, source: "file:../src-opt" },
			]);
			const r = runWithEnv(dataDir, omitEnv, "unload", "plugin", NAME);
			assert.strictEqual(r.status, 0, r.output);
			assert.doesNotMatch(r.output, /npm (ERR!|error)/i, r.output);
			for (const kept of [keepDev, keepOpt]) {
				assert.ok(
					existsSync(join(pluginsDir, "node_modules", kept)),
					`${kept} must stay installed: ${r.output}`,
				);
			}
			assert.ok(!existsSync(join(pluginsDir, "node_modules", NAME)), r.output);
			const manifest: { optionalDependencies?: Record<string, string> } =
				JSON.parse(readFileSync(join(pluginsDir, "package.json"), "utf-8"));
			assert.ok(
				manifest.optionalDependencies?.[keepOpt],
				`the store manifest must keep ${keepOpt}: ${JSON.stringify(manifest)}`,
			);
		});
	}

	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true });
	});

	test("list plugins marks a limbo plugin", () => {
		const r = run(dataDir, "list", "plugins");
		assert.match(r.output, /Not in registry \(limbo\)/);
		assert.ok(r.output.includes(NAME));
	});

	test("upgrade plugin adopts a limbo plugin instead of failing as not registered", () => {
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.ok(!r.output.includes("is not registered"), r.output);
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), [`${NAME}=${NAME}`]);
	});

	test("downgrade plugin adopts a limbo plugin", () => {
		const r = run(dataDir, "downgrade", "plugin", NAME, "0.9.0");
		assert.ok(!r.output.includes("is not registered"), r.output);
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.strictEqual(registeredNames(dataDir).length, 1);
		assert.ok(registeredNames(dataDir)[0].startsWith(`${NAME}=`));
	});

	test("sync plugins adopts a limbo plugin", () => {
		const r = run(dataDir, "sync", "plugins");
		assert.ok(!r.output.includes("No plugins registered"), r.output);
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), [`${NAME}=${NAME}`]);
	});

	for (const spec of [
		"file:../c8ctl-plugin-limbo-adopt-test-1.0.0.tgz",
		"file:/tmp/local-checkout",
		"git+https://github.com/example/plugin.git",
		"github:example/plugin",
		"https://example.com/plugin.tgz",
		".",
		"..",
		".local-plugin",
		"local-plugin.tar.zst",
		"local-plugin.tzst",
	]) {
		for (const [verb, extra] of [
			["upgrade", []],
			["downgrade", ["0.9.0"]],
			["sync", []],
		] as const) {
			test(`${verb} does not adopt a limbo plugin installed from ${spec}`, () => {
				writeFileSync(
					join(dataDir, "plugins", "package.json"),
					JSON.stringify({ dependencies: { [NAME]: spec } }),
				);
				const args =
					verb === "sync"
						? ["sync", "plugins"]
						: [verb, "plugin", NAME, ...extra];
				const r = run(dataDir, ...args);
				assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
				assert.match(r.output, /non-registry source/);
				assert.doesNotMatch(r.output, /Upgrading plugin|Downgrading plugin/);
				assert.deepStrictEqual(registeredNames(dataDir), []);
				assert.ok(
					existsSync(join(dataDir, "plugins", "node_modules", NAME)),
					"the plugin must stay installed",
				);
			});
		}
	}

	test("a local spec in devDependencies wins over a registry range in dependencies", () => {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: { [NAME]: "^1.0.0" },
				devDependencies: { [NAME]: "file:../local-plugin" },
			}),
		);
		const r = run(dataDir, "upgrade", "plugin", NAME);
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.match(r.output, /non-registry source/);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});

	for (const spec of [
		"^1.0.0",
		"1.0.0+build.1",
		"^1.0.0+build.1",
		">=1.0.0\t<2.0.0",
		">=1.0.0\n<2.0.0",
		"next!",
		"canary(1)",
	]) {
		test(`a limbo plugin installed from registry spec ${spec} is adopted`, () => {
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				JSON.stringify({ dependencies: { [NAME]: spec } }),
			);
			const r = run(dataDir, "sync", "plugins");
			assert.match(r.output, /Adopted unregistered plugin/);
			assert.deepStrictEqual(registeredNames(dataDir), [`${NAME}=${NAME}`]);
		});
	}

	test("optionalDependencies overrides dependencies when checking the source", () => {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: { [NAME]: "^1.0.0" },
				optionalDependencies: { [NAME]: "file:/tmp/local-checkout" },
			}),
		);
		const r = run(dataDir, "sync", "plugins");
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.match(r.output, /non-registry source/);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});

	test("peerDependencies non-registry spec is not adopted", () => {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				peerDependencies: { [NAME]: "file:/tmp/local-checkout" },
			}),
		);
		const r = run(dataDir, "sync", "plugins");
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.match(r.output, /non-registry source/);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});

	test("the non-registry warning does not print the spec (may hold credentials)", () => {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({
				dependencies: { [NAME]: "git+https://user:s3cret@host/p.git" },
			}),
		);
		const r = run(dataDir, "sync", "plugins");
		assert.match(r.output, /non-registry source/);
		assert.doesNotMatch(r.output, /s3cret/);
	});

	for (const verb of ["upgrade", "sync"] as const) {
		test(`${verb} honors a BOM-prefixed store manifest when checking the source`, () => {
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				`\uFEFF${JSON.stringify({ dependencies: { [NAME]: "file:/tmp/local-checkout" } })}`,
			);
			const args =
				verb === "sync" ? ["sync", "plugins"] : [verb, "plugin", NAME];
			const r = run(dataDir, ...args);
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			assert.match(r.output, /non-registry source/);
			assert.deepStrictEqual(registeredNames(dataDir), []);
		});
	}

	test("upgrade plugin still fails for a plugin that is nowhere", () => {
		const r = run(dataDir, "upgrade", "plugin", "c8ctl-plugin-nowhere-xyz");
		assert.notStrictEqual(r.status, 0);
		assert.match(r.output, /is not registered/);
	});

	for (const [label, verb, extra] of [
		["upgrade", "upgrade", []],
		["downgrade", "downgrade", ["0.9.0"]],
	] as const) {
		test(`${label} plugin does not adopt a non-plugin package in the store`, () => {
			const dep = join(
				dataDir,
				"plugins",
				"node_modules",
				"some-transitive-dep",
			);
			mkdirSync(dep, { recursive: true });
			writeFileSync(
				join(dep, "package.json"),
				JSON.stringify({ name: "some-transitive-dep", version: "1.0.0" }),
			);
			const r = run(dataDir, verb, "plugin", "some-transitive-dep", ...extra);
			assert.notStrictEqual(r.status, 0);
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			assert.deepStrictEqual(registeredNames(dataDir), []);
		});
	}

	const unknownSources: Array<[string, () => void]> = [
		["a missing", () => rmSync(join(dataDir, "plugins", "package.json"))],
		[
			"a malformed",
			() =>
				writeFileSync(join(dataDir, "plugins", "package.json"), "{ not json"),
		],
		[
			"a non-object",
			() => writeFileSync(join(dataDir, "plugins", "package.json"), "[]"),
		],
		[
			"an unreadable",
			() => {
				const manifest = join(dataDir, "plugins", "package.json");
				rmSync(manifest);
				// A directory in its place: reading it fails (EISDIR) on every platform.
				mkdirSync(manifest);
			},
		],
		[
			"a manifest not listing the plugin, i.e. an unknown-source",
			() =>
				writeFileSync(
					join(dataDir, "plugins", "package.json"),
					JSON.stringify({ dependencies: { other: "^1.0.0" } }),
				),
		],
	];
	for (const [label, setup] of unknownSources) {
		for (const [verb, extra] of [
			["upgrade", []],
			["downgrade", ["0.9.0"]],
			["sync", []],
		] as const) {
			test(`${verb} does not adopt a limbo plugin with ${label} store manifest`, () => {
				setup();
				const args =
					verb === "sync"
						? ["sync", "plugins"]
						: [verb, "plugin", NAME, ...extra];
				const r = run(dataDir, ...args);
				assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
				assert.match(r.output, /install source is unknown/);
				assert.ok(r.output.includes(NAME), "the warning names the plugin");
				assert.ok(
					r.output.includes(join(dataDir, "plugins", "package.json")),
					"the warning names the manifest path",
				);
				// Never fetched from npm: no upgrade/downgrade/install is attempted.
				assert.doesNotMatch(
					r.output,
					/Upgrading plugin|Downgrading plugin|npm install|Installing/,
				);
				assert.deepStrictEqual(registeredNames(dataDir), []);
				assert.ok(
					existsSync(join(dataDir, "plugins", "node_modules", NAME)),
					"the plugin must stay installed",
				);
			});
		}
	}

	for (const [verb, extra] of [
		["sync", []],
		["upgrade", ["other-registered-plugin"]],
		["downgrade", ["other-registered-plugin", "0.9.0"]],
	] as const) {
		test(`${verb} does not modify the store while an unknown-source plugin could be pruned`, () => {
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				JSON.stringify({ dependencies: {} }),
			);
			writeRegistry([
				{ name: "other-registered-plugin", source: "other-registered-plugin" },
			]);
			const args =
				verb === "sync" ? ["sync", "plugins"] : [verb, "plugin", ...extra];
			const r = run(dataDir, ...args);
			assert.notStrictEqual(r.status, 0);
			assert.match(r.output, /Not modifying the plugin store/);
			assert.doesNotMatch(
				r.output,
				/Upgrading plugin|Downgrading plugin|not found, installing/,
			);
			assert.ok(existsSync(join(dataDir, "plugins", "node_modules", NAME)));
		});
	}

	for (const args of [
		["load", "plugin", "another-plugin"],
		["load", "plugin", "--from", "file:///nonexistent/another-plugin"],
		["unload", "plugin", "other-registered-plugin"],
	]) {
		test(`${args.join(" ")} does not modify the store while an unknown-source plugin could be pruned`, () => {
			writeFileSync(
				join(dataDir, "plugins", "package.json"),
				JSON.stringify({ dependencies: {} }),
			);
			writeRegistry([
				{ name: "other-registered-plugin", source: "other-registered-plugin" },
			]);
			const r = run(dataDir, ...args);
			assert.notStrictEqual(r.status, 0);
			assert.match(r.output, /Not modifying the plugin store/);
			assert.doesNotMatch(r.output, /Loading plugin|Unloading plugin/);
			assert.ok(existsSync(join(dataDir, "plugins", "node_modules", NAME)));
		});
	}

	test("unload --force of the unknown-source plugin itself is allowed", () => {
		const r = run(dataDir, "unload", "plugin", NAME, "--force");
		assert.doesNotMatch(r.output, /Not modifying the plugin store/);
	});

	test("load plugin with the npm alias spec of the unknown-source plugin is not blocked by it", () => {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({ dependencies: {} }),
		);
		const r = run(dataDir, "load", "plugin", `${NAME}@npm:real-pkg@1.0.0`);
		assert.doesNotMatch(r.output, /Not modifying the plugin store/);
	});

	test("two unknown-source plugins can each be force-removed without pruning the other", () => {
		writeFileSync(
			join(dataDir, "plugins", "package.json"),
			JSON.stringify({ dependencies: {} }),
		);
		const other = "c8ctl-plugin-other-limbo";
		const otherDir = join(dataDir, "plugins", "node_modules", other);
		mkdirSync(otherDir, { recursive: true });
		writeFileSync(
			join(otherDir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(otherDir, "package.json"),
			JSON.stringify({
				name: other,
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl-plugin"],
			}),
		);
		const r = run(dataDir, "unload", "plugin", NAME, "--force");
		assert.strictEqual(r.status, 0, r.output);
		assert.doesNotMatch(
			r.output,
			/Not modifying the plugin store|npm uninstall failed/,
		);
		assert.ok(!existsSync(join(dataDir, "plugins", "node_modules", NAME)));
		assert.ok(
			existsSync(otherDir),
			"the other unknown-source plugin must survive",
		);
		const r2 = run(dataDir, "unload", "plugin", other, "--force");
		assert.strictEqual(r2.status, 0, r2.output);
		assert.ok(!existsSync(otherDir));
	});

	test("a manifest without the plugin keyword is neither adopted nor loaded", () => {
		const name = "c8ctl-plugin-no-keyword";
		const dir = join(dataDir, "plugins", "node_modules", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			"console.log('NOKW-LOADED');\nexport const commands = { 'nokw-cmd': async () => {} };\n",
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name, version: "1.0.0", type: "module", keywords: [] }),
		);
		writeRegistry([{ name: NAME, source: NAME }]);

		const sync = run(dataDir, "sync", "plugins");
		assert.doesNotMatch(sync.output, /Adopted unregistered plugin/);
		assert.doesNotMatch(sync.output, /NOKW-LOADED/);
		for (const [verb, extra] of [
			["upgrade", []],
			["downgrade", ["0.9.0"]],
		] as const) {
			const r = run(dataDir, verb, "plugin", name, ...extra);
			assert.notStrictEqual(r.status, 0, r.output);
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		}
		assert.ok(
			registeredNames(dataDir).every((entry) => !entry.startsWith(name)),
			registeredNames(dataDir).join(","),
		);

		const list = run(dataDir, "list", "plugins");
		assert.ok(!list.output.includes(name), list.output);
		assert.doesNotMatch(list.output, /NOKW-LOADED/);
		const load = run(dataDir, "nokw-cmd");
		assert.doesNotMatch(load.output, /NOKW-LOADED/);
	});

	test("upgrade plugin does not adopt a traversal name", () => {
		const r = run(dataDir, "upgrade", "plugin", `../node_modules/${NAME}`);
		assert.notStrictEqual(r.status, 0);
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});
});
