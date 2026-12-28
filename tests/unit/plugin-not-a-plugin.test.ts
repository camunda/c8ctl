/**
 * A package without the c8ctl plugin keyword: `load plugin --from`
 * refuses it, `list plugins` does not tell the user to run sync, and
 * `sync plugins` does not report success for a registered one.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildNpmInvocation } from "../../src/utils/shared/npm-exec.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

function run(dataDir: string, ...args: string[]) {
	return runWith({}, dataDir, ...args);
}

function runWith(
	extraEnv: Record<string, string>,
	dataDir: string,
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
				npm_config_registry: "http://127.0.0.1:9/",
				npm_config_fetch_retries: "0",
				npm_config_offline: "true",
				...extraEnv,
			},
		},
	);
	return { ...result, output: `${result.stdout}${result.stderr}` };
}

function makePackage(root: string, keywords?: string[]): string {
	const dir = join(root, "nokw");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: "c8ctl-plugin-qa-nokw",
			version: "1.0.0",
			type: "module",
			...(keywords ? { keywords } : {}),
		}),
	);
	writeFileSync(
		join(dir, "c8ctl-plugin.js"),
		"export const metadata = { commands: {} };\nexport const commands = {};\n",
	);
	return dir;
}

describe("packages that are not c8ctl plugins", () => {
	let root: string;
	let dataDir: string;

	beforeEach(() => {
		// realpathSync.native expands Windows 8.3 short names (RUNNER~1):
		// pathToFileURL encodes "~" as %7E, which npm then reads literally.
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "c8ctl-nokw-")));
		dataDir = join(root, "data");
		mkdirSync(dataDir, { recursive: true });
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("load --from refuses a package without the keyword", () => {
		const dir = makePackage(root);
		const res = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /is not a c8ctl plugin/);
		assert.doesNotMatch(res.output, /loaded successfully/);

		const list = run(dataDir, "list", "plugins");
		assert.doesNotMatch(list.output, /c8ctl-plugin-qa-nokw/);
	});

	/** A plugin whose only manifest is `c8ctl-plugin.ts`. */
	function makeTsOnlyPackage(): string {
		const dir = join(root, "tsonly");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "c8ctl-plugin-qa-tsonly",
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl-plugin"],
			}),
		);
		writeFileSync(
			join(dir, "c8ctl-plugin.ts"),
			'export const commands = { qatsonly: async (): Promise<void> => { console.log("tsonly ok"); } };\n',
		);
		return dir;
	}

	test("load --from refuses a tarball with only c8ctl-plugin.ts", () => {
		const tgz = pack(makeTsOnlyPackage());
		const res = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(tgz).href,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /is not a c8ctl plugin/);
		assert.match(res.output, /node_modules/);
		assert.doesNotMatch(res.output, /loaded successfully/);
		const list = run(dataDir, "list", "plugins");
		assert.doesNotMatch(list.output, /c8ctl-plugin-qa-tsonly/);
	});

	test("a directory plugin with only c8ctl-plugin.ts loads and runs", () => {
		const dir = makeTsOnlyPackage();
		const res = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.strictEqual(res.status, 0, res.output);
		const list = run(dataDir, "list", "plugins");
		assert.match(list.output, /c8ctl-plugin-qa-tsonly.*Installed/);
		const cmd = run(dataDir, "qatsonly");
		assert.strictEqual(cmd.status, 0, cmd.output);
		assert.match(cmd.output, /tsonly ok/);
	});

	/**
	 * A tarball of a package without the keyword that depends on a store-only
	 * package (also a tarball, so npm installs both into the store).
	 */
	function makePackageWithDependency(): string {
		const dep = join(root, "qa-dep");
		mkdirSync(dep, { recursive: true });
		writeFileSync(
			join(dep, "package.json"),
			JSON.stringify({ name: "c8ctl-qa-store-only-dep", version: "1.0.0" }),
		);
		const depTgz = pack(dep);
		const dir = makePackage(root);
		const pj = join(dir, "package.json");
		writeFileSync(
			pj,
			JSON.stringify({
				...JSON.parse(readFileSync(pj, "utf-8")),
				dependencies: {
					"c8ctl-qa-store-only-dep": pathToFileURL(depTgz).href,
				},
			}),
		);
		return pack(dir);
	}

	function pack(dir: string): string {
		const inv = buildNpmInvocation({
			args: ["pack", "--pack-destination", root],
		});
		// On Windows (shell: true) pass one pre-built, quoted command line, so a
		// path with spaces stays one argument (and no DEP0190).
		const res = spawnSync(
			inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
			inv.shell ? [] : inv.args,
			{ cwd: dir, encoding: "utf-8", shell: inv.shell },
		);
		assert.strictEqual(res.status, 0, res.stderr);
		return join(root, res.stdout.trim().split("\n").pop() ?? "");
	}

	/**
	 * A PATH whose `npm` runs `uninstall` as given by `uninstall` (a shell
	 * snippet) and delegates everything else to the real npm.
	 */
	function npmShimPath(uninstall: string): Record<string, string> {
		const realNpm = spawnSync("sh", ["-c", "command -v npm"], {
			encoding: "utf-8",
		}).stdout.trim();
		const bin = join(root, "shim-bin");
		mkdirSync(bin, { recursive: true });
		const shim = join(bin, "npm");
		writeFileSync(
			shim,
			`#!/bin/sh\nif [ "$1" = uninstall ]; then ${uninstall}; fi\nexec "${realNpm}" "$@"\n`,
		);
		chmodSync(shim, 0o755);
		return { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
	}

	test("a rejected package leaves nothing behind in the store", () => {
		const dir = makePackageWithDependency();
		const res = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /is not a c8ctl plugin/);
		assert.doesNotMatch(res.output, /removing it from the plugin store failed/);
		const nm = join(dataDir, "plugins", "node_modules");
		assert.strictEqual(existsSync(join(nm, "c8ctl-plugin-qa-nokw")), false);
		assert.strictEqual(existsSync(join(nm, "c8ctl-qa-store-only-dep")), false);
	});

	for (const [label, uninstall] of [
		["fails", "echo uninstall broke >&2; exit 1"],
		["leaves the package behind", "exit 0"],
	] as const) {
		test(`a rejected package whose uninstall ${label} is reported as an error`, {
			skip: process.platform === "win32" ? "POSIX npm shim" : false,
		}, () => {
			const dir = makePackageWithDependency();
			const res = runWith(
				npmShimPath(uninstall),
				dataDir,
				"load",
				"plugin",
				"--from",
				pathToFileURL(dir).href,
			);
			assert.notStrictEqual(res.status, 0, res.output);
			assert.match(res.output, /removing it from the plugin store failed/);
			const nm = join(dataDir, "plugins", "node_modules");
			assert.ok(
				res.output.includes(join(nm, "c8ctl-plugin-qa-nokw")),
				res.output,
			);
			assert.ok(
				res.output.includes(join(nm, "c8ctl-qa-store-only-dep")),
				res.output,
			);
			assert.doesNotMatch(res.output, /loaded successfully/);
		});
	}

	test("a rejected package a registered plugin depends on is retained, not a cleanup failure", () => {
		const nokwTgz = pack(makePackage(root));
		const host = join(root, "host");
		mkdirSync(host, { recursive: true });
		writeFileSync(
			join(host, "package.json"),
			JSON.stringify({
				name: "c8ctl-plugin-qa-host",
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl-plugin"],
				dependencies: { "c8ctl-plugin-qa-nokw": pathToFileURL(nokwTgz).href },
			}),
		);
		writeFileSync(
			join(host, "c8ctl-plugin.js"),
			"export const metadata = { commands: {} };\nexport const commands = {};\n",
		);
		const load = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(pack(host)).href,
		);
		assert.strictEqual(load.status, 0, load.output);
		const nm = join(dataDir, "plugins", "node_modules");
		assert.ok(existsSync(join(nm, "c8ctl-plugin-qa-nokw")));

		const res = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(nokwTgz).href,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /is not a c8ctl plugin/);
		assert.match(res.output, /a registered plugin depends on it/);
		assert.doesNotMatch(res.output, /removing it from the plugin store failed/);
		assert.ok(existsSync(join(nm, "c8ctl-plugin-qa-nokw")));
		assert.ok(existsSync(join(nm, "c8ctl-plugin-qa-host")));
	});

	test("list and sync report a registered non-plugin package without success", () => {
		// Load it as a plugin, then drop the keyword: the registry entry now
		// points at a package on disk that is not a c8ctl plugin.
		const dir = makePackage(root, ["c8ctl-plugin"]);
		const load = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.strictEqual(load.status, 0, load.output);
		writeFileSync(
			join(
				dataDir,
				"plugins",
				"node_modules",
				"c8ctl-plugin-qa-nokw",
				"package.json",
			),
			JSON.stringify({ name: "c8ctl-plugin-qa-nokw", version: "1.0.0" }),
		);

		const list = run(dataDir, "list", "plugins");
		assert.match(list.output, /Not a c8ctl plugin/);
		assert.doesNotMatch(list.output, /Run "c8ctl sync plugins"/);
		assert.match(list.output, /c8ctl unload plugin c8ctl-plugin-qa-nokw/);

		const sync = run(dataDir, "sync", "plugins");
		assert.notStrictEqual(sync.status, 0, sync.output);
		assert.doesNotMatch(sync.output, /All plugins synced successfully/);
		assert.match(sync.output, /is not a c8ctl plugin/);
	});
	test("list shows every registration sharing one installed plugin as installed", () => {
		const dir = makePackage(root, ["c8ctl-plugin"]);
		const load = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.strictEqual(load.status, 0, load.output);
		// A second, pinned registration for the same package directory.
		const registryPath = join(dataDir, "plugins.json");
		const registry = JSON.parse(readFileSync(registryPath, "utf-8"));
		const [entry] = registry.plugins;
		registry.plugins.push({ ...entry, name: "c8ctl-plugin-qa-nokw@1.0.0" });
		writeFileSync(registryPath, JSON.stringify(registry));

		const list = run(dataDir, "list", "plugins");
		assert.strictEqual(list.status, 0, list.output);
		assert.doesNotMatch(list.output, /Not a c8ctl plugin/);
		assert.doesNotMatch(list.output, /c8ctl unload plugin/);
		assert.strictEqual(
			list.output.match(/✓ Installed/g)?.length,
			2,
			list.output,
		);
	});

	test("load accepts a plugin given as a versioned npm spec", () => {
		const dir = makePackage(root, ["c8ctl-plugin"]);
		const res = run(
			dataDir,
			"load",
			"plugin",
			`c8ctl-plugin-qa-nokw@${pathToFileURL(dir).href}`,
		);
		assert.strictEqual(res.status, 0, res.output);
		assert.doesNotMatch(res.output, /is not a c8ctl plugin/);
	});

	test("sync reinstalls a named local spec from a path with spaces", () => {
		const built = makePackage(root, ["c8ctl-plugin"]);
		const dir = join(root, "my plugin");
		renameSync(built, dir);
		const load = run(
			dataDir,
			"load",
			"plugin",
			`c8ctl-plugin-qa-nokw@file:${dir}`,
		);
		assert.strictEqual(load.status, 0, load.output);
		const registry = JSON.parse(
			readFileSync(join(dataDir, "plugins.json"), "utf-8"),
		);
		assert.match(registry.plugins[0].source, /my%20plugin/);
		rmSync(join(dataDir, "plugins"), { recursive: true, force: true });

		const sync = run(dataDir, "sync", "plugins");
		assert.strictEqual(sync.status, 0, sync.output);
		assert.ok(
			existsSync(
				join(dataDir, "plugins", "node_modules", "c8ctl-plugin-qa-nokw"),
			),
			sync.output,
		);
	});

	test("re-loading a registered plugin with a non-plugin says it replaced it", () => {
		const good = makePackage(root, ["c8ctl-plugin"]);
		const load = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(good).href,
		);
		assert.strictEqual(load.status, 0, load.output);
		const bad = join(root, "bad");
		mkdirSync(bad);
		writeFileSync(
			join(bad, "package.json"),
			JSON.stringify({ name: "c8ctl-plugin-qa-nokw", version: "2.0.0" }),
		);
		writeFileSync(
			join(bad, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		const res = run(
			dataDir,
			"load",
			"plugin",
			"--force",
			"--from",
			pathToFileURL(bad).href,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /is not a c8ctl plugin/);
		assert.match(res.output, /c8ctl unload plugin c8ctl-plugin-qa-nokw/);
		assert.doesNotMatch(res.output, /It was not registered/);
	});
});
