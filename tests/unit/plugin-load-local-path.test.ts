/**
 * `load plugin <local path>`: npm installs the package under the
 * name in its package.json, so c8ctl checks and registers that package,
 * and cleans a refused one out of the plugin store.
 */

import assert from "node:assert";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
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
import { buildNpmInvocation } from "../../src/utils/shared/npm-exec.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

function run(dataDir: string, cwd: string, ...args: string[]) {
	return runWithEnv({}, dataDir, cwd, ...args);
}

function runWithEnv(
	extraEnv: Record<string, string>,
	dataDir: string,
	cwd: string,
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
				...extraEnv,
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

function gitInit(dir: string) {
	for (const args of [
		["init", "-q"],
		["add", "."],
		[
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			"commit",
			"-qm",
			"init",
		],
	]) {
		const r = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
		assert.strictEqual(r.status, 0, r.stderr);
	}
}

/** Serve one file from a separate process (the CLI runs synchronously). */
function serveFile(
	file: string,
): Promise<{ server: ChildProcess; url: string }> {
	const server = spawn(
		"node",
		[
			"-e",
			`const fs=require("node:fs");const s=require("node:http").createServer((q,r)=>{r.writeHead(200,{"content-type":"application/octet-stream"});r.end(fs.readFileSync(process.argv[1]));});s.listen(0,"127.0.0.1",()=>console.log(s.address().port));`,
			file,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	return new Promise((resolvePort, reject) => {
		server.once("error", reject);
		server.stdout?.once("data", (chunk) => {
			resolvePort({
				server,
				url: `http://127.0.0.1:${String(chunk).trim()}/p.tgz`,
			});
		});
	});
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

describe("load plugin: positional source classification", () => {
	let root: string;
	let dataDir: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "c8ctl-lspec-")));
		dataDir = join(root, "data");
		mkdirSync(dataDir, { recursive: true });
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("a named local spec is loaded and recorded under its explicit name", () => {
		const dir = makePackage(root, "named", ["c8ctl-plugin"]);
		const res = run(
			dataDir,
			root,
			"load",
			"plugin",
			"c8ctl-plugin-qa-alias@file:./named",
		);
		assert.strictEqual(res.status, 0, res.output);
		const reg = JSON.parse(
			readFileSync(join(dataDir, "plugins.json"), "utf-8"),
		);
		assert.strictEqual(reg.plugins[0].name, "c8ctl-plugin-qa-alias");
		assert.strictEqual(
			reg.plugins[0].source,
			`c8ctl-plugin-qa-alias@${pathToFileURL(dir).href}`,
		);
	});

	test("a named Git spec is validated and recorded under its explicit name", () => {
		const dir = makePackage(root, "gitpkg", ["c8ctl-plugin"]);
		gitInit(dir);
		const spec = `c8ctl-plugin-qa-gitalias@git+${pathToFileURL(dir).href}`;
		const res = runWithEnv(
			{ npm_config_offline: "false" },
			dataDir,
			root,
			"load",
			"plugin",
			spec,
		);
		assert.strictEqual(res.status, 0, res.output);
		assert.deepStrictEqual(registeredNames(dataDir), [
			"c8ctl-plugin-qa-gitalias",
		]);
		assert.ok(
			existsSync(
				join(dataDir, "plugins", "node_modules", "c8ctl-plugin-qa-gitalias"),
			),
		);
	});

	test("a named Git spec that is not a plugin is removed under its explicit name", () => {
		const dir = makePackage(root, "gitnotplugin");
		gitInit(dir);
		const spec = `c8ctl-plugin-qa-gitnp@git+${pathToFileURL(dir).href}`;
		const res = runWithEnv(
			{ npm_config_offline: "false" },
			dataDir,
			root,
			"load",
			"plugin",
			spec,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.deepStrictEqual(registeredNames(dataDir), []);
		assert.ok(
			!existsSync(
				join(dataDir, "plugins", "node_modules", "c8ctl-plugin-qa-gitnp"),
			),
			res.output,
		);
	});

	test("a named remote spec is recorded under its explicit name", async () => {
		const dir = makePackage(root, "remotepkg", ["c8ctl-plugin"]);
		const inv = buildNpmInvocation({
			args: ["pack", "--pack-destination", root],
		});
		// On Windows (shell: true) pass one pre-built command line.
		const packed = spawnSync(
			inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
			inv.shell ? [] : inv.args,
			{ cwd: dir, encoding: "utf-8", shell: inv.shell },
		);
		assert.strictEqual(packed.status, 0, packed.stderr);
		const tgz = join(root, packed.stdout.trim().split("\n").pop() ?? "");
		const { server, url } = await serveFile(tgz);
		try {
			const res = runWithEnv(
				{ npm_config_offline: "false" },
				dataDir,
				root,
				"load",
				"plugin",
				`c8ctl-plugin-qa-remotealias@${url}`,
			);
			assert.strictEqual(res.status, 0, res.output);
			assert.deepStrictEqual(registeredNames(dataDir), [
				"c8ctl-plugin-qa-remotealias",
			]);
		} finally {
			server.kill();
		}
	});

	test("Git shorthand is not read as a same-named local directory", () => {
		// npm reads `org/repo` as GitHub shorthand even when the directory
		// exists: the offline install fails and nothing is registered.
		const dir = join(root, "org", "repo");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "wrong-plugin", keywords: ["c8ctl-plugin"] }),
		);
		const res = run(dataDir, root, "load", "plugin", "org/repo");
		assert.notStrictEqual(res.status, 0, res.output);
		assert.doesNotMatch(res.output, /wrong-plugin/);
		assert.deepStrictEqual(registeredNames(dataDir), []);
	});
});

describe("downgrade plugin: unnamed Git shorthand source", () => {
	test("pins the Git ref instead of installing <name>@<version> from the registry", {
		skip: process.platform === "win32",
	}, () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-git-shorthand-"));
		try {
			const dataDir = join(root, "data");
			const bin = join(root, "bin");
			mkdirSync(dataDir, { recursive: true });
			mkdirSync(bin, { recursive: true });
			writeFileSync(
				join(dataDir, "plugins.json"),
				JSON.stringify({
					plugins: [{ name: "foo-js", source: "user/foo-js" }],
				}),
			);
			const log = join(root, "npm-args.log");
			const fakeNpm = join(bin, "npm");
			writeFileSync(fakeNpm, `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`);
			chmodSync(fakeNpm, 0o755);
			runWithEnv(
				{ PATH: `${bin}:${process.env.PATH ?? ""}` },
				dataDir,
				root,
				"downgrade",
				"plugin",
				"foo-js",
				"1.0.0",
			);
			const calls = existsSync(log) ? readFileSync(log, "utf-8") : "";
			assert.match(calls, /user\/foo-js#1\.0\.0/);
			assert.doesNotMatch(calls, /(^|\s)foo-js@1\.0\.0/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
