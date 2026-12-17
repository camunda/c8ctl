/**
 * `load plugin --from <tarball>` names the plugin from the tarball's own
 * package.json (#1274): reloading an installed tarball, or loading one while a
 * registered plugin's directory is missing, never writes the tarball as the
 * source of another plugin.
 */

import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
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
	return runWith(true, dataDir, ...args);
}

function runOnline(dataDir: string, ...args: string[]) {
	return runWith(false, dataDir, ...args);
}

function runWith(offline: boolean, dataDir: string, ...args: string[]) {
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
				npm_config_offline: offline ? "true" : "false",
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

/** Serves `dir` over HTTP from a child process (the CLI runs via spawnSync). */
function serve(dir: string): { url: string; stop: () => void } {
	const script =
		"const h=require('node:http'),f=require('node:fs'),p=require('node:path');" +
		"const d=process.argv[1];" +
		"const s=h.createServer((q,r)=>{const u=decodeURIComponent(q.url);" +
		// `/x.tgz/` serves `x.tgz.slash`, so `/a` and `/a/` are distinct sources.
		"const t=p.join(d,p.basename(u)+(u.endsWith('/')?'.slash':''));" +
		"if(!f.existsSync(t)){r.statusCode=404;return r.end();}" +
		"r.setHeader('content-type','application/octet-stream');f.createReadStream(t).pipe(r);});" +
		"s.listen(0,'127.0.0.1',()=>{f.writeFileSync(p.join(d,'.port'),String(s.address().port));});";
	const child = spawn(process.execPath, ["-e", script, dir], {
		stdio: "ignore",
	});
	const portFile = join(dir, ".port");
	const deadline = Date.now() + 10_000;
	while (!existsSync(portFile) || readFileSync(portFile, "utf-8") === "") {
		if (Date.now() > deadline) {
			child.kill();
			throw new Error("tarball server did not start");
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	}
	const port = readFileSync(portFile, "utf-8");
	return { url: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

// A remote source has no package.json c8ctl can read before installing, so these
// exercise the remote branches: the store manifest spec, the registered source
// and the new-plugin filter (#1274).
describe("load plugin --from <remote source> selects the right registry entry", () => {
	let root: string;
	let dataDir: string;
	let server: { url: string; stop: () => void };
	let urlA: string;
	let urlB: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-remote-name-"));
		dataDir = join(root, "data");
		mkdirSync(dataDir);
		const served = join(root, "served");
		mkdirSync(served);
		server = serve(served);
		const name = (tgz: string) => tgz.split(/[\\/]/).pop() ?? "";
		urlA = `${server.url}/${name(packPlugin(served, "c8ctl-plugin-qa-remote-a"))}`;
		urlB = `${server.url}/${name(packPlugin(served, "c8ctl-plugin-qa-remote-b"))}`;
	});

	afterEach(() => {
		server.stop();
		rmSync(root, { recursive: true, force: true });
	});

	test("names remote installs by their manifest spec and keeps other sources", () => {
		const urlTgz = pathToFileURL(packPlugin(root, "@qa/plugin-x")).href;
		for (const url of [urlTgz, urlA, urlB, urlA]) {
			const r = runOnline(dataDir, "load", "plugin", "--from", url);
			assert.strictEqual(r.status, 0, r.output);
		}
		assert.deepStrictEqual(registry(dataDir), {
			"@qa/plugin-x": urlTgz,
			"c8ctl-plugin-qa-remote-a": urlA,
			"c8ctl-plugin-qa-remote-b": urlB,
		});
	});

	test("/a and /a/ stay distinct plugins across a reload (#1326)", () => {
		const served = join(root, "served");
		const fileA = urlA.split("/").pop() ?? "";
		const fileB = urlB.split("/").pop() ?? "";
		writeFileSync(
			join(served, `${fileA}.slash`),
			readFileSync(join(served, fileB)),
		);
		const slashed = `${urlA}/`;
		for (const url of [urlA, slashed, urlA, slashed]) {
			const r = runOnline(dataDir, "load", "plugin", "--from", url);
			assert.strictEqual(r.status, 0, r.output);
		}
		assert.deepStrictEqual(registry(dataDir), {
			"c8ctl-plugin-qa-remote-a": urlA,
			"c8ctl-plugin-qa-remote-b": slashed,
		});
	});

	test("a restored registered plugin is not taken for the new install", () => {
		assert.strictEqual(
			runOnline(dataDir, "load", "plugin", "--from", urlA).status,
			0,
		);
		rmSync(
			join(dataDir, "plugins", "node_modules", "c8ctl-plugin-qa-remote-a"),
			{ recursive: true, force: true },
		);
		const r = runOnline(dataDir, "load", "plugin", "--from", urlB);
		assert.strictEqual(r.status, 0, r.output);
		assert.deepStrictEqual(registry(dataDir), {
			"c8ctl-plugin-qa-remote-a": urlA,
			"c8ctl-plugin-qa-remote-b": urlB,
		});
	});

	test("an ambiguous source leaves plugins.json unchanged", () => {
		assert.strictEqual(
			runOnline(dataDir, "load", "plugin", "--from", urlA).status,
			0,
		);
		// A second store entry (an alias) with the same spec: two packages
		// now match the source, so the CLI must not pick one.
		const manifestPath = join(dataDir, "plugins", "package.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
		manifest.dependencies["c8ctl-plugin-qa-remote-alias"] = urlA;
		writeFileSync(manifestPath, JSON.stringify(manifest));
		const before = readFileSync(join(dataDir, "plugins.json"), "utf-8");
		const r = runOnline(dataDir, "load", "plugin", "--from", urlA);
		assert.notStrictEqual(r.status, 0, r.output);
		assert.match(r.output, /Could not determine which plugin/);
		assert.strictEqual(
			readFileSync(join(dataDir, "plugins.json"), "utf-8"),
			before,
		);
	});

	test("an ambiguous credential-bearing source never prints the password", () => {
		const secret = "s3cretPassw0rd";
		const urlCred = urlA.replace("http://", `http://user:${secret}@`);
		const first = runOnline(dataDir, "load", "plugin", "--from", urlCred);
		assert.strictEqual(first.status, 0, first.output);
		assert.ok(!first.output.includes(secret), first.output);
		const manifestPath = join(dataDir, "plugins", "package.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
		const [spec] = Object.values(manifest.dependencies);
		manifest.dependencies["c8ctl-plugin-qa-remote-alias"] = spec;
		writeFileSync(manifestPath, JSON.stringify(manifest));
		const r = runOnline(dataDir, "load", "plugin", "--from", urlCred);
		assert.notStrictEqual(r.status, 0, r.output);
		assert.match(r.output, /Could not determine which plugin/);
		assert.ok(!r.output.includes(secret), r.output);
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

describe("readManifestFromTar with several manifests", () => {
	function entry(path: string, text: string): Buffer {
		const body = Buffer.from(text);
		const header = Buffer.alloc(512);
		header.write(path, 0);
		header.write(body.length.toString(8).padStart(11, "0"), 124);
		header[156] = 0x30;
		const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
		body.copy(padded);
		return Buffer.concat([header, padded]);
	}
	const end = Buffer.alloc(1024);

	test("returns the single manifest", () => {
		const tar = Buffer.concat([
			entry("package/package.json", '{"name":"a"}'),
			end,
		]);
		assert.strictEqual(readManifestFromTar(tar), '{"name":"a"}');
	});

	for (const second of ["package/package.json", "other/package.json"]) {
		test(`returns null when ${second} repeats the manifest`, () => {
			const tar = Buffer.concat([
				entry("package/package.json", '{"name":"a"}'),
				entry(second, '{"name":"b"}'),
				end,
			]);
			assert.strictEqual(readManifestFromTar(tar), null);
		});
	}
});
