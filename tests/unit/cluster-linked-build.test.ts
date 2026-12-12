/**
 * Linked local c8run builds (#623): `cluster install --from`, symlinked
 * installs are discovered, and destructive operations never touch the build.
 */

import assert from "node:assert";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

// @ts-expect-error — JS plugin has no declaration file
const plugin = await import("../../default-plugins/cluster/c8ctl-plugin.js");

const C8RUN_BINARY = process.platform === "win32" ? "c8run.exe" : "c8run";
const linkType = process.platform === "win32" ? "junction" : "dir";

describe("Cluster Plugin – linked local builds", () => {
	let root: string;
	let cacheDir: string;
	let buildDir: string;
	let captured: string[];
	const originals = {
		log: console.log,
		info: console.info,
		warn: console.warn,
		error: console.error,
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-linked-"));
		cacheDir = join(root, "cache");
		buildDir = join(root, "src", "c8run");
		mkdirSync(cacheDir, { recursive: true });
		mkdirSync(join(buildDir, "camunda-zeebe-8.10.0", "data"), {
			recursive: true,
		});
		writeFileSync(join(buildDir, C8RUN_BINARY), "");
		captured = [];
		const capture = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		console.log = capture;
		console.info = capture;
		console.warn = capture;
		console.error = capture;
	});

	afterEach(() => {
		console.log = originals.log;
		console.info = originals.info;
		console.warn = originals.warn;
		console.error = originals.error;
		rmSync(root, { recursive: true, force: true });
	});

	test("linkLocalBuild links the build into the cache", () => {
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
		const link = join(cacheDir, "c8run-8.10.0");
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.ok(plugin.isLinkedInstall(cacheDir, "8.10.0"));
	});

	test("linkLocalBuild rejects a directory without a launcher", () => {
		const empty = join(root, "empty");
		mkdirSync(empty);
		assert.throws(
			() => plugin.linkLocalBuild(cacheDir, empty, "8.10.0"),
			/No c8run launcher/,
		);
	});

	test("linkLocalBuild refuses to shadow a downloaded install", () => {
		mkdirSync(join(cacheDir, "c8run-8.10.0"));
		assert.throws(
			() => plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0"),
			/already installed as a download/,
		);
	});

	test("deriveLinkedVersion uses a version-like directory name", () => {
		assert.strictEqual(plugin.deriveLinkedVersion("/x/c8run-8.10.0"), "8.10.0");
		assert.strictEqual(plugin.deriveLinkedVersion("/x/8.10"), "8.10");
		assert.strictEqual(plugin.deriveLinkedVersion("/x/c8run"), null);
	});

	test("cluster list shows a symlinked install", async () => {
		symlinkSync(buildDir, join(cacheDir, "c8run-8.10.0"), linkType);
		plugin._resetDynamicAliasCache();
		const originalFetch = globalThis.fetch;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new TypeError("fetch failed");
			},
			writable: true,
			configurable: true,
		});
		try {
			await plugin.listInstalledVersions(cacheDir);
		} finally {
			Object.defineProperty(globalThis, "fetch", {
				value: originalFetch,
				writable: true,
				configurable: true,
			});
			plugin._resetDynamicAliasCache();
		}
		const output = captured.join("\n");
		assert.match(output, /8\.10\.0 {2}\(linked → /);
		assert.doesNotMatch(output, /No versions installed/);
	});

	test("purge refuses to delete runtime data of a linked build", async () => {
		symlinkSync(buildDir, join(cacheDir, "c8run-8.10.0"), linkType);
		await assert.rejects(
			plugin.purgeClusterData(cacheDir, "8.10.0"),
			/linked local build/,
		);
		assert.ok(existsSync(join(buildDir, "camunda-zeebe-8.10.0", "data")));
	});

	test("delete removes only the link, never the build", async () => {
		symlinkSync(buildDir, join(cacheDir, "c8run-8.10.0"), linkType);
		await plugin.deleteVersion(cacheDir, "8.10.0");
		assert.strictEqual(existsSync(join(cacheDir, "c8run-8.10.0")), false);
		assert.ok(existsSync(join(buildDir, C8RUN_BINARY)));
		assert.ok(existsSync(join(buildDir, "camunda-zeebe-8.10.0", "data")));
	});

	test("purgeInstalledVersion refuses to replace a linked build", () => {
		symlinkSync(buildDir, join(cacheDir, "c8run-8.10.0"), linkType);
		assert.throws(
			() => plugin.purgeInstalledVersion({ cacheDir, version: "8.10.0" }),
			/linked local build/,
		);
		assert.ok(existsSync(join(buildDir, C8RUN_BINARY)));
	});

	test("parsePluginArgs reads --from and --as for install only", () => {
		const parsed = plugin.parsePluginArgs([
			"install",
			"--from",
			buildDir,
			"--as=8.10.0",
		]);
		assert.strictEqual(parsed.from, buildDir);
		assert.strictEqual(parsed.as, "8.10.0");
		assert.throws(
			() => plugin.parsePluginArgs(["start", "--from", buildDir]),
			/only be used with the install/,
		);
		assert.throws(
			() => plugin.parsePluginArgs(["install", "--as", "8.10.0"]),
			/--as requires --from/,
		);
	});
	test("ensureC8RunInstalled uses a linked build as-is", async () => {
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
		await plugin.ensureC8RunInstalled({ cacheDir, version: "8.10.0" });
		assert.ok(lstatSync(join(cacheDir, "c8run-8.10.0")).isSymbolicLink());
	});

	test("ensureC8RunInstalled refuses a linked prerelease build for stable", async () => {
		const pre = join(root, "pre");
		mkdirSync(join(pre, "c8run-8.10.0-alpha1"), { recursive: true });
		writeFileSync(join(pre, "c8run-8.10.0-alpha1", C8RUN_BINARY), "");
		symlinkSync(pre, join(cacheDir, "c8run-8.10.0"), linkType);
		await assert.rejects(
			plugin.ensureC8RunInstalled({
				cacheDir,
				version: "8.10.0",
				requireGA: true,
			}),
			/linked to a local prerelease build/,
		);
		assert.ok(lstatSync(join(cacheDir, "c8run-8.10.0")).isSymbolicLink());
	});

	test("ensureC8RunInstalled refuses a linked build without a launcher", async () => {
		const empty = join(root, "empty");
		mkdirSync(empty);
		symlinkSync(empty, join(cacheDir, "c8run-8.10.0"), linkType);
		await assert.rejects(
			plugin.ensureC8RunInstalled({ cacheDir, version: "8.10.0" }),
			/no c8run launcher was found/,
		);
		assert.ok(lstatSync(join(cacheDir, "c8run-8.10.0")).isSymbolicLink());
	});
});
