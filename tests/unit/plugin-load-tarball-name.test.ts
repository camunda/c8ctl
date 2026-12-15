/**
 * `load plugin --from <tarball>` names the plugin from the tarball's own
 * package.json (#1274): reloading an installed tarball, or loading one while a
 * registered plugin's directory is missing, never writes the tarball as the
 * source of another plugin.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildNpmInvocation } from "../../src/utils/shared/npm-exec.ts";
import {
	getPackageNameFromTarball,
	readManifestFromTar,
} from "../../src/utils/shared/tarball-package.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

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
				npm_config_registry: "http://127.0.0.1:9/",
				npm_config_fetch_retries: "0",
				npm_config_offline: "true",
			},
		},
	);
	return { ...result, output: `${result.stdout}${result.stderr}` };
}

function packPlugin(root: string, name: string): string {
	const dir = join(root, `src-${name.replace(/[@/]/g, "_")}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name,
			version: "1.0.0",
			type: "module",
			main: "c8ctl-plugin.js",
			keywords: ["c8ctl-plugin"],
		}),
	);
	writeFileSync(
		join(dir, "c8ctl-plugin.js"),
		"export const metadata = { commands: {} };\nexport const commands = {};\n",
	);
	const inv = buildNpmInvocation({
		args: ["pack", "--pack-destination", root],
	});
	// On Windows (shell: true) pass one pre-built, quoted command line, as
	// npm-exec.ts does, so a path with spaces stays one argument (and no DEP0190).
	const r = spawnSync(
		inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
		inv.shell ? [] : inv.args,
		{ cwd: dir, encoding: "utf-8", shell: inv.shell },
	);
	assert.strictEqual(r.status, 0, r.stderr);
	const file = r.stdout.trim().split(/\r?\n/).pop() ?? "";
	return join(root, file);
}

function registry(dataDir: string): Record<string, string> {
	const path = join(dataDir, "plugins.json");
	if (!existsSync(path)) return {};
	const parsed: { plugins: Array<{ name: string; source: string }> } =
		JSON.parse(readFileSync(path, "utf-8"));
	return Object.fromEntries(parsed.plugins.map((p) => [p.name, p.source]));
}

describe("load plugin --from <tarball> names the plugin from the tarball (#1274)", () => {
	let root: string;
	let dataDir: string;
	let tgzX: string;
	let tgzKw: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-tgz-name-"));
		dataDir = join(root, "data");
		mkdirSync(dataDir);
		tgzX = packPlugin(root, "@qa/plugin-x");
		tgzKw = packPlugin(root, "c8ctl-plugin-qa-kw");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("reads the package name from a tarball", () => {
		assert.strictEqual(getPackageNameFromTarball(tgzX), "@qa/plugin-x");
		assert.strictEqual(getPackageNameFromTarball(join(root, "nope.tgz")), null);
	});

	test("reloading an installed tarball keeps every other plugin's source", () => {
		const urlX = pathToFileURL(tgzX).href;
		const urlKw = pathToFileURL(tgzKw).href;
		for (const url of [urlX, urlKw, urlKw]) {
			const r = run(dataDir, "load", "plugin", "--from", url);
			assert.strictEqual(r.status, 0, r.output);
		}
		assert.deepStrictEqual(registry(dataDir), {
			"@qa/plugin-x": urlX,
			"c8ctl-plugin-qa-kw": urlKw,
		});
	});

	test("a registered plugin with a missing directory keeps its source", () => {
		const urlX = pathToFileURL(tgzX).href;
		const urlKw = pathToFileURL(tgzKw).href;
		assert.strictEqual(
			run(dataDir, "load", "plugin", "--from", urlX).status,
			0,
		);
		rmSync(join(dataDir, "plugins", "node_modules", "@qa", "plugin-x"), {
			recursive: true,
			force: true,
		});
		const r = run(dataDir, "load", "plugin", "--from", urlKw);
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(registry(dataDir), {
			"@qa/plugin-x": urlX,
			"c8ctl-plugin-qa-kw": urlKw,
		});
	});
});

describe("readManifestFromTar rejects malformed entry sizes", () => {
	for (const size of ["-0000001000", "77777777777", "zzz"]) {
		test(`size field ${JSON.stringify(size)} returns null without hanging`, () => {
			const header = Buffer.alloc(512);
			header.write("package/README", 0);
			header.write(size, 124);
			header[156] = 0x30;
			assert.strictEqual(
				readManifestFromTar(Buffer.concat([header, Buffer.alloc(1024)])),
				null,
			);
		});
	}
});
