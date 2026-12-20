/**
 * `load plugin <local path>`: npm installs the package under the
 * name in its package.json, so c8ctl checks and registers that package,
 * and cleans a refused one out of the plugin store.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	getPackageNameFromSourceUrl,
	localSourceUrlOfSpec,
} from "../../src/commands/helpers/plugin-helpers.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

function run(dataDir: string, cwd: string, ...args: string[]) {
	const result = spawnSync(
		"node",
		[
			"--experimental-strip-types",
			join(process.cwd(), "src/index.ts"),
			...args,
		],
		{
			cwd,
			encoding: "utf-8",
			stdio: "pipe",
			timeout: DEFAULT_CLI_TIMEOUT,
			env: {
				...process.env,
				C8CTL_DATA_DIR: dataDir,
				npm_config_registry: "http://127.0.0.1:9/",
				npm_config_fetch_retries: "0",
				npm_config_offline: "true",
			},
		},
	);
	return { ...result, output: `${result.stdout}${result.stderr}` };
}

function makePackage(root: string, name: string, keywords?: string[]) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: `c8ctl-plugin-qa-${name}`,
			version: "1.0.0",
			type: "module",
			...(keywords ? { keywords } : {}),
		}),
	);
	writeFileSync(
		join(dir, "c8ctl-plugin.js"),
		`export const commands = { qa${name}: async () => { console.log("${name} ok"); } };\n`,
	);
	return dir;
}

function registeredNames(dataDir: string): string[] {
	const file = join(dataDir, "plugins.json");
	if (!existsSync(file)) return [];
	const parsed = JSON.parse(readFileSync(file, "utf-8"));
	return (parsed.plugins ?? []).map((p: { name: string }) => p.name);
}

describe("load plugin <local path>", () => {
	let root: string;
	let dataDir: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "c8ctl-lpath-")));
		dataDir = join(root, "data");
		mkdirSync(dataDir, { recursive: true });
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("an absolute path to a valid plugin is loaded under its package name", () => {
		const dir = makePackage(root, "valid", ["c8ctl-plugin"]);
		const res = run(dataDir, root, "load", "plugin", dir);
		assert.strictEqual(res.status, 0, res.output);
		assert.match(res.output, /loaded successfully/);
		assert.deepStrictEqual(registeredNames(dataDir), ["c8ctl-plugin-qa-valid"]);
		const reg = JSON.parse(
			readFileSync(join(dataDir, "plugins.json"), "utf-8"),
		);
		assert.strictEqual(reg.plugins[0].source, pathToFileURL(dir).href);

		const list = run(dataDir, root, "list", "plugins");
		assert.doesNotMatch(list.output, /limbo/, list.output);
		const cmd = run(dataDir, root, "qavalid");
		assert.strictEqual(cmd.status, 0, cmd.output);
		assert.match(cmd.output, /valid ok/);
	});

	test("a relative path is recorded as an absolute file URL", () => {
		const dir = makePackage(root, "rel", ["c8ctl-plugin"]);
		const res = run(dataDir, root, "load", "plugin", "./rel");
		assert.strictEqual(res.status, 0, res.output);
		const reg = JSON.parse(
			readFileSync(join(dataDir, "plugins.json"), "utf-8"),
		);
		assert.strictEqual(reg.plugins[0].name, "c8ctl-plugin-qa-rel");
		assert.strictEqual(reg.plugins[0].source, pathToFileURL(dir).href);
	});

	test("a path to a package that is not a plugin is refused and removed from the store", () => {
		const dir = makePackage(root, "nokw");
		const res = run(dataDir, root, "load", "plugin", dir);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /c8ctl-plugin-qa-nokw is not a c8ctl plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), []);
		const pluginsDir = join(dataDir, "plugins");
		assert.ok(
			!existsSync(join(pluginsDir, "node_modules", "c8ctl-plugin-qa-nokw")),
		);
		const pkg = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8"),
		);
		assert.ok(!pkg.dependencies?.["c8ctl-plugin-qa-nokw"]);
	});

	test("a file: spec is recorded as an absolute file URL", () => {
		const dir = makePackage(root, "fspec", ["c8ctl-plugin"]);
		const res = run(dataDir, root, "load", "plugin", "file:./fspec");
		assert.strictEqual(res.status, 0, res.output);
		const reg = JSON.parse(
			readFileSync(join(dataDir, "plugins.json"), "utf-8"),
		);
		assert.strictEqual(reg.plugins[0].name, "c8ctl-plugin-qa-fspec");
		assert.strictEqual(reg.plugins[0].source, pathToFileURL(dir).href);
	});
});

describe("localSourceUrlOfSpec", () => {
	test("classifies paths and file: specs as local, Git shorthand as not", () => {
		const root = realpathSync.native(
			mkdtempSync(join(tmpdir(), "c8ctl-lspec-")),
		);
		const prev = process.cwd();
		try {
			mkdirSync(join(root, "org", "repo"), { recursive: true });
			process.chdir(root);
			const local = pathToFileURL(join(root, "org", "repo")).href;
			assert.strictEqual(localSourceUrlOfSpec("./org/repo"), local);
			assert.strictEqual(localSourceUrlOfSpec("file:./org/repo"), local);
			assert.strictEqual(
				localSourceUrlOfSpec(join(root, "org", "repo")),
				local,
			);
			// npm reads `org/repo` as GitHub shorthand even when the directory exists.
			assert.strictEqual(localSourceUrlOfSpec("org/repo"), null);
			assert.strictEqual(localSourceUrlOfSpec("github:org/repo"), null);
			assert.strictEqual(localSourceUrlOfSpec("some-package"), null);
			// Nor is a same-named directory's manifest read for Git shorthand.
			writeFileSync(
				join(root, "org", "repo", "package.json"),
				JSON.stringify({ name: "wrong-plugin" }),
			);
			assert.strictEqual(getPackageNameFromSourceUrl("org/repo"), null);
			assert.strictEqual(
				getPackageNameFromSourceUrl("./org/repo"),
				"wrong-plugin",
			);
		} finally {
			process.chdir(prev);
			rmSync(root, { recursive: true, force: true });
		}
	});
});
