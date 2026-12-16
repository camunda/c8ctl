/**
 * Guard for how releases are published (RELEASE.md, "How a release is published").
 *
 * c8ctl publishes with the runner's npm through `scripts/release/npm-publish.mjs`
 * (called by `@semantic-release/exec`), not with `@semantic-release/npm`. That
 * plugin installs its own npm, whose bundled tar, glob, minimatch and undici
 * carry advisories that can't be patched. semantic-release depends on it as a
 * default plugin, so `package.json` replaces it with a stub through
 * `overrides`. These tests keep it out of the config and the lockfile, and pin
 * the publish script's behaviour with a fake `npm` on PATH.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(PROJECT_ROOT, "scripts", "release", "npm-publish.mjs");
const STUB_DIR = "scripts/release/no-npm-plugin";

function readJson(...path: string[]): unknown {
	return JSON.parse(readFileSync(join(PROJECT_ROOT, ...path), "utf8"));
}

function record(value: unknown): Record<string, unknown> {
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	return Object.fromEntries(Object.entries(value));
}

function pluginNames(): string[] {
	const plugins = record(readJson(".releaserc.json")).plugins;
	assert.ok(Array.isArray(plugins));
	return plugins.map((p: unknown) =>
		Array.isArray(p) ? String(p[0]) : String(p),
	);
}

describe("release config", () => {
	test("does not use @semantic-release/npm and publishes through exec", () => {
		const names = pluginNames();
		assert.ok(!names.includes("@semantic-release/npm"), names.join(", "));
		assert.ok(names.includes("@semantic-release/exec"), names.join(", "));
		const release = readFileSync(join(PROJECT_ROOT, ".releaserc.json"), "utf8");
		assert.match(release, /scripts\/release\/npm-publish\.mjs publish /);
		assert.match(release, /scripts\/release\/npm-publish\.mjs add-channel /);
	});

	test("replaces @semantic-release/npm with the stub everywhere", () => {
		const pkg = record(readJson("package.json"));
		assert.strictEqual(
			record(pkg.devDependencies)["@semantic-release/npm"],
			`file:./${STUB_DIR}`,
		);
		assert.strictEqual(
			record(pkg.overrides)["@semantic-release/npm"],
			"$@semantic-release/npm",
		);
		const packages = record(record(readJson("package-lock.json")).packages);
		for (const [path, entry] of Object.entries(packages)) {
			if (path.endsWith("node_modules/@semantic-release/npm")) {
				assert.strictEqual(record(entry).resolved, STUB_DIR, path);
			}
			// The bundled npm, and with it the unpatchable copies, must not come back.
			assert.ok(
				!/(^|\/)node_modules\/npm$/.test(path),
				`${path} is in package-lock.json`,
			);
		}
	});

	test("the stub throws if semantic-release ever loads it", () => {
		const result = spawnSync(
			process.execPath,
			[
				"-e",
				`import(${JSON.stringify(pathToFileURL(join(PROJECT_ROOT, STUB_DIR, "index.js")).href)})`,
			],
			{ encoding: "utf8" },
		);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /replaced by a stub/);
	});
});

// The script runs only on the Linux release runner; a fake `npm` is a shell script.
describe("scripts/release/npm-publish.mjs", {
	skip: process.platform === "win32",
}, () => {
	const dirs: string[] = [];
	after(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * A package dir with `version`, and a fake `npm` on PATH that prints
	 * `npmVersion` for `--version` and logs every other call to calls.log.
	 */
	function fixture(version: string, npmVersion: string, publishExit = 0) {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-npm-publish-"));
		dirs.push(dir);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "@camunda8/cli", version }),
		);
		const bin = join(dir, "bin");
		const log = join(dir, "calls.log");
		const npm = join(bin, "npm");
		const js = join(dir, "fake-npm.mjs");
		writeFileSync(
			js,
			`import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(npmVersion)}); process.exit(0); }
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
console.log("+ @camunda8/cli");
process.exit(${publishExit});
`,
		);
		mkdirSync(bin);
		writeFileSync(npm, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
		chmodSync(npm, 0o755);
		const run = (...args: string[]) =>
			spawnSync(process.execPath, [SCRIPT, ...args], {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
			});
		const calls = () => {
			try {
				return readFileSync(log, "utf8").trim().split("\n");
			} catch {
				return [];
			}
		};
		return { run, calls };
	}

	test("publishes an alpha under the alpha dist-tag and reports the release", () => {
		const { run, calls } = fixture("4.8.0-alpha.55", "11.19.1");
		const result = run("publish", "4.8.0-alpha.55", "alpha");
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(calls(), ["publish --provenance --tag alpha"]);
		// stdout is only the JSON @semantic-release/exec reads; npm's output went to stderr.
		assert.deepStrictEqual(JSON.parse(result.stdout), {
			name: "npm package (@alpha dist-tag)",
			url: "https://www.npmjs.com/package/@camunda8/cli/v/4.8.0-alpha.55",
			channel: "alpha",
		});
	});

	test("publishes a stable release (empty channel) under latest", () => {
		const { run, calls } = fixture("4.8.0", "11.20.0");
		const result = run("publish", "4.8.0", "");
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(calls(), ["publish --provenance --tag latest"]);
		assert.strictEqual(
			JSON.parse(result.stdout).name,
			"npm package (@latest dist-tag)",
		);
	});

	test("refuses when package.json does not have the release version", () => {
		const { run, calls } = fixture("0.0.0-semantically-released", "11.19.1");
		const result = run("publish", "4.8.0", "");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /package\.json has version 0\.0\.0/);
		assert.deepStrictEqual(calls(), []);
	});

	test("refuses an npm without trusted publishing", () => {
		const { run, calls } = fixture("4.8.0", "10.9.2");
		const result = run("publish", "4.8.0", "");
		assert.strictEqual(result.status, 1);
		assert.match(
			result.stderr,
			/npm 10\.9\.2 cannot publish with trusted publishing/,
		);
		assert.deepStrictEqual(calls(), []);
	});

	test("fails when npm publish fails", () => {
		const { run } = fixture("4.8.0", "11.19.1", 1);
		const result = run("publish", "4.8.0", "");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /npm publish exited with 1/);
		assert.strictEqual(result.stdout, "");
	});

	test("refuses to move a dist-tag", () => {
		const { run, calls } = fixture("4.8.0", "11.19.1");
		const result = run("add-channel", "4.8.0", "");
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /never moves dist-tags/);
		assert.deepStrictEqual(calls(), []);
	});
});
