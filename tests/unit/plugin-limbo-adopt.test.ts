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
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

const NAME = "c8ctl-plugin-limbo-adopt-test";

function run(dataDir: string, ...args: string[]) {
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
		const r = run(dataDir, "downgrade", "plugin", alias, "0.9.0");
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), [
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
		const r = run(dataDir, "downgrade", "plugin", alias, "0.9.0");
		assert.match(r.output, /git@npm:real-plugin-pkg@0\.9\.0/);
		assert.doesNotMatch(r.output, /git@npm:real-plugin-pkg#/);
	});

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
