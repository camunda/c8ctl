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
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { pollUntil } from "../utils/polling.ts";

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

	test("stable start preview explains the refusal of a linked prerelease with data instead of recommending a purge", () => {
		const pre = join(root, "pre");
		const build = join(pre, "c8run-8.10.0-alpha1");
		mkdirSync(join(build, "camunda-zeebe-8.10.0-alpha1", "data"), {
			recursive: true,
		});
		writeFileSync(join(build, C8RUN_BINARY), "");
		symlinkSync(pre, join(cacheDir, "c8run-8.10.0"), linkType);
		const { cachedVersion, note } = plugin.resolveCachedStartVersion(
			cacheDir,
			"8.10.0",
			{ requireGA: true },
		);
		assert.strictEqual(cachedVersion, null);
		assert.strictEqual(
			note,
			'A real start would refuse: c8run 8.10.0 is linked to a local prerelease build; "stable" needs a GA build. ' +
				'Start it by its version with "c8ctl cluster start 8.10.0", or unlink it with "c8ctl cluster delete 8.10.0".',
		);
		assert.doesNotMatch(note, /purge/);
	});

	test("stable start preview still prints when the cache link points to a regular file", () => {
		// Link a directory with the usual (Windows-safe) link type, then swap the
		// target for a regular file so reads through the link fail.
		const file = join(root, "not-a-dir");
		mkdirSync(file);
		symlinkSync(file, join(cacheDir, "c8run-8.10.0"), linkType);
		rmSync(file, { recursive: true });
		writeFileSync(file, "");
		for (const requireGA of [true, false]) {
			const { cachedVersion, note } = plugin.resolveCachedStartVersion(
				cacheDir,
				"8.10.0",
				{ requireGA },
			);
			assert.strictEqual(cachedVersion, null);
			assert.match(note ?? "", /^A real start would refuse: /);
			// On Windows a junction to a regular file does not make the reads
			// throw: the launcher lookup just finds nothing there.
			assert.match(
				note ?? "",
				process.platform === "win32"
					? /is (a malformed link .*Remove it with "c8ctl cluster delete 8\.10\.0"|linked to a local build, but no c8run launcher was found there)/
					: /is a malformed link .*Remove it with "c8ctl cluster delete 8\.10\.0"/,
			);
		}
	});

	test("stable resolution skips a rolling cache link that points to a regular file", () => {
		// `cluster start stable` resolves through findLinkedAliasTarget before
		// its dry-run preview; a malformed link must not make it throw.
		const file = join(root, "not-a-dir");
		mkdirSync(file);
		symlinkSync(file, join(cacheDir, "c8run-8.10"), linkType);
		rmSync(file, { recursive: true });
		writeFileSync(file, "");
		for (const alias of ["stable", "8.10"]) {
			assert.strictEqual(
				plugin.findLinkedAliasTarget(cacheDir, "8.10", alias),
				null,
			);
			assert.strictEqual(
				plugin._findInstalledAliasTarget(cacheDir, "8.10", alias),
				null,
			);
		}
		// A valid link in the same line still wins.
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
		assert.strictEqual(
			plugin.findLinkedAliasTarget(cacheDir, "8.10", "stable"),
			"8.10.0",
		);
		assert.strictEqual(
			plugin._findInstalledAliasTarget(cacheDir, "8.10", "stable"),
			"8.10.0",
		);
	});

	test("ensureC8RunInstalled refuses a root-level linked prerelease named by --as", async () => {
		const pre = join(root, "c8run-8.10.0-alpha1");
		mkdirSync(pre);
		writeFileSync(join(pre, C8RUN_BINARY), "");
		symlinkSync(pre, join(cacheDir, "c8run-8.10"), linkType);
		await assert.rejects(
			plugin.ensureC8RunInstalled({
				cacheDir,
				version: "8.10",
				requireGA: true,
			}),
			/linked to a local prerelease build/,
		);
		await plugin.ensureC8RunInstalled({ cacheDir, version: "8.10" });
	});

	test("ensureC8RunInstalled refuses an unprefixed linked prerelease named by --as", async () => {
		const pre = join(root, "8.10.0-alpha1");
		mkdirSync(pre);
		writeFileSync(join(pre, C8RUN_BINARY), "");
		symlinkSync(pre, join(cacheDir, "c8run-8.10"), linkType);
		await assert.rejects(
			plugin.ensureC8RunInstalled({
				cacheDir,
				version: "8.10",
				requireGA: true,
			}),
			/linked to a local prerelease build/,
		);
	});

	test("stable alias selection skips a linked prerelease for an installed GA", () => {
		const pre = join(root, "c8run-8.10.0-alpha1");
		mkdirSync(pre);
		writeFileSync(join(pre, C8RUN_BINARY), "");
		symlinkSync(pre, join(cacheDir, "c8run-8.10"), linkType);
		mkdirSync(join(cacheDir, "c8run-8.10.2"));
		writeFileSync(join(cacheDir, "c8run-8.10.2", C8RUN_BINARY), "");
		assert.strictEqual(
			plugin._findInstalledAliasTarget(cacheDir, "8.10", "stable"),
			"8.10.2",
		);
		assert.strictEqual(
			plugin._findInstalledAliasTarget(cacheDir, "8.10", "latest"),
			"8.10",
		);
	});

	test("assertPlanCurrent rejects a link swapped for its target directory", async () => {
		const link = join(cacheDir, "c8run-8.10.0");
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
		const plan = await plugin.planInstallTarget(cacheDir, "8.10.0", {
			persist: false,
		});
		rmSync(link);
		renameSync(buildDir, link);
		assert.throws(() => plugin.assertPlanCurrent(plan), /changed on disk/);
		assert.ok(existsSync(join(link, C8RUN_BINARY)));
	});

	test("resolveCachedStartVersion previews a refusal for a linked build without a launcher", () => {
		const empty = join(root, "empty");
		mkdirSync(empty);
		symlinkSync(empty, join(cacheDir, "c8run-8.10.0"), linkType);
		const res = plugin.resolveCachedStartVersion(cacheDir, "8.10.0");
		assert.strictEqual(res.cachedVersion, null);
		assert.match(res.note, /would refuse.*no c8run launcher/);
	});

	test("resolveCachedStartVersion previews a stable refusal for a root-level linked prerelease", () => {
		for (const name of ["c8run-8.10.0-alpha1", "8.10.0-alpha2"]) {
			const pre = join(root, name);
			mkdirSync(pre);
			writeFileSync(join(pre, C8RUN_BINARY), "");
			const link = join(cacheDir, "c8run-8.10");
			rmSync(link, { force: true, recursive: false });
			symlinkSync(pre, link, linkType);
			const res = plugin.resolveCachedStartVersion(cacheDir, "8.10", {
				requireGA: true,
			});
			assert.strictEqual(res.cachedVersion, null, name);
			assert.match(res.note, /would refuse.*prerelease/, name);
		}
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

	test("linkLocalBuild accepts a versioned launcher layout", () => {
		const versioned = join(root, "versioned");
		mkdirSync(join(versioned, "c8run-8.10.0"), { recursive: true });
		writeFileSync(join(versioned, "c8run-8.10.0", C8RUN_BINARY), "");
		plugin.linkLocalBuild(cacheDir, versioned, "8.10.0");
		assert.ok(plugin.isLinkedInstall(cacheDir, "8.10.0"));
	});

	test("linkLocalBuild re-registering via the cache link keeps the real target", () => {
		const link = join(cacheDir, "c8run-8.10.0");
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
		plugin.linkLocalBuild(cacheDir, link, "8.10.0");
		assert.strictEqual(readlinkSync(link), realpathSync(buildDir));
		assert.ok(existsSync(join(link, C8RUN_BINARY)));
	});

	test("deleteVersion removes a dangling link", async () => {
		const gone = join(root, "gone");
		mkdirSync(gone);
		symlinkSync(gone, join(cacheDir, "c8run-8.10.0"), linkType);
		rmSync(gone, { recursive: true });
		await plugin.deleteVersion(cacheDir, "8.10.0");
		assert.throws(() => lstatSync(join(cacheDir, "c8run-8.10.0")));
	});

	/** Serve `body` as the c8run archive and load a plugin instance that downloads from it. */
	async function withArchiveServer(
		onRequest: () => void,
		fn: (fresh: typeof plugin) => Promise<void>,
		{ body = "abc", tag = "link-race" } = {},
	) {
		const { createServer } = await import("node:http");
		const server = createServer((_req, res) => {
			onRequest();
			res.writeHead(200, { "content-length": String(body.length) });
			res.end(body);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const prev = process.env.C8CTL_C8RUN_DOWNLOAD_URL;
		process.env.C8CTL_C8RUN_DOWNLOAD_URL = `http://127.0.0.1:${port}/`;
		try {
			// DOWNLOAD_BASE_URL is read at load time: load a fresh module
			// instance. It keeps its own held-lock table, so towards `plugin`
			// it behaves like another c8ctl process sharing the lock files.
			const fresh = await import(
				`../../default-plugins/cluster/c8ctl-plugin.js?${tag}`
			);
			await fn(fresh);
		} finally {
			if (prev === undefined) delete process.env.C8CTL_C8RUN_DOWNLOAD_URL;
			else process.env.C8CTL_C8RUN_DOWNLOAD_URL = prev;
			server.close();
		}
	}

	test("install --from cannot link a version while another process downloads it", async () => {
		let linkError: unknown = null;
		await withArchiveServer(
			() => {
				try {
					plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
				} catch (error) {
					linkError = error;
				}
			},
			async (fresh) => {
				// "abc" is no archive: the extraction itself fails.
				await assert.rejects(
					fresh.ensureC8RunInstalled({ cacheDir, version: "8.10.0" }),
				);
			},
		);
		assert.match(String(linkError), /in use by another c8ctl process/);
		assert.ok(!plugin.isLinkedInstall(cacheDir, "8.10.0"));
		assert.ok(existsSync(join(buildDir, C8RUN_BINARY)));
		assert.ok(existsSync(join(buildDir, "camunda-zeebe-8.10.0", "data")));
	});

	test("install --from cannot link a version while another process extracts it", {
		skip: process.platform === "win32",
	}, async () => {
		// Fake extractors that hold the extraction open until released.
		const bin = join(root, "bin");
		const started = join(root, "extract-started");
		const proceed = join(root, "extract-proceed");
		mkdirSync(bin);
		const script = [
			"#!/bin/sh",
			"for target; do :; done",
			`touch "${started}"`,
			`while [ ! -e "${proceed}" ]; do sleep 0.05; done`,
			'mkdir -p "$target"',
			`printf '' > "$target/${C8RUN_BINARY}"`,
		].join("\n");
		for (const name of ["unzip", "tar"]) {
			writeFileSync(join(bin, name), `${script}\n`, { mode: 0o755 });
		}
		const prevPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
		let linkError: unknown = null;
		try {
			await withArchiveServer(
				() => {},
				async (fresh) => {
					const install = fresh.ensureC8RunInstalled({
						cacheDir,
						version: "8.10.0",
					});
					try {
						assert.ok(
							await pollUntil(async () => existsSync(started), 10_000, 20),
							"extraction did not start",
						);
						try {
							plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
						} catch (error) {
							linkError = error;
						}
					} finally {
						writeFileSync(proceed, "");
						await install;
					}
				},
				{ tag: "extract-race" },
			);
		} finally {
			process.env.PATH = prevPath;
		}
		assert.match(String(linkError), /in use by another c8ctl process/);
		const installDir = join(cacheDir, "c8run-8.10.0");
		assert.ok(!lstatSync(installDir).isSymbolicLink());
		assert.ok(existsSync(join(installDir, C8RUN_BINARY)));
		// The external tree is untouched.
		assert.ok(existsSync(join(buildDir, "camunda-zeebe-8.10.0", "data")));
		assert.ok(!existsSync(join(buildDir, "c8run-8.10.0")));
		// The lock is released once the install is done.
		assert.ok(!existsSync(plugin.getVersionLockPath(cacheDir, "8.10.0")));
	});

	test("CLI install --from links, validates and dry-runs", async () => {
		const env = { C8RUN_CACHE_DIR: cacheDir };
		const dry = await c8WithEnv(
			env,
			"--dry-run",
			"cluster",
			"install",
			"--from",
			buildDir,
			"--as",
			"8.10.0",
		);
		assert.strictEqual(dry.status, 0, dry.stderr);
		assert.match(dry.stdout, /"dryRun":true/);
		assert.ok(!plugin.isLinkedInstall(cacheDir, "8.10.0"));

		const bad = await c8WithEnv(
			env,
			"cluster",
			"install",
			"--from",
			buildDir,
			"--as",
			"stable",
		);
		assert.notStrictEqual(bad.status, 0);
		assert.ok(!plugin.isLinkedInstall(cacheDir, "stable"));

		const ok = await c8WithEnv(
			env,
			"cluster",
			"install",
			"--from",
			buildDir,
			"--as",
			"8.10.0",
		);
		assert.strictEqual(ok.status, 0, ok.stderr);
		assert.ok(plugin.isLinkedInstall(cacheDir, "8.10.0"));
	});
	test("a rolling minor start prefers a linked build in its line", async () => {
		mkdirSync(join(cacheDir, "c8run-8.10"), { recursive: true });
		writeFileSync(join(cacheDir, "c8run-8.10", C8RUN_BINARY), "");
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0-SNAPSHOT");
		assert.strictEqual(
			await plugin.resolveVersion("8.10", { preferLocal: true, cacheDir }),
			"8.10.0-SNAPSHOT",
		);
		// Only start prefers it; other commands keep the spec.
		assert.strictEqual(
			await plugin.resolveVersion("8.10", { cacheDir }),
			"8.10",
		);
		assert.strictEqual(
			await plugin.resolveVersion("8.11", { preferLocal: true, cacheDir }),
			"8.11",
		);
	});

	test("a GA link ranks above a prerelease link of the same release", async () => {
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0-alpha1");
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0");
		assert.strictEqual(
			plugin.findLinkedAliasTarget(cacheDir, "8.10", "alpha"),
			"8.10.0",
		);
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.1-alpha1");
		assert.strictEqual(
			plugin.findLinkedAliasTarget(cacheDir, "8.10", "alpha"),
			"8.10.1-alpha1",
		);
	});

	test("an alias start prefers a linked build in its target line", async () => {
		mkdirSync(join(cacheDir, "c8run-8.10"), { recursive: true });
		writeFileSync(join(cacheDir, "c8run-8.10", C8RUN_BINARY), "");
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0-SNAPSHOT");
		plugin.storeLocalAliasMapping(cacheDir, "alpha", "8.10");
		assert.strictEqual(
			await plugin.resolveVersion("alpha", { preferLocal: true, cacheDir }),
			"8.10.0-SNAPSHOT",
		);
		assert.strictEqual(
			plugin.findLinkedAliasTarget(cacheDir, "8.10", "alpha"),
			"8.10.0-SNAPSHOT",
		);
		// stable never picks a linked prerelease.
		assert.strictEqual(
			plugin.findLinkedAliasTarget(cacheDir, "8.10", "stable"),
			null,
		);
		// delete/purge resolve without preferring the link.
		assert.strictEqual(
			plugin._findInstalledAliasTarget(cacheDir, "8.10", "alpha", {
				includeRecoverable: true,
			}),
			"8.10",
		);
	});

	test("with the Download Center down, only start prefers a linked build in the fallback line", async () => {
		mkdirSync(join(cacheDir, "c8run-8.10"), { recursive: true });
		writeFileSync(join(cacheDir, "c8run-8.10", C8RUN_BINARY), "");
		plugin.linkLocalBuild(cacheDir, buildDir, "8.10.0-SNAPSHOT");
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
			assert.strictEqual(
				await plugin.resolveVersion("alpha", { preferLocal: true, cacheDir }),
				"8.10.0-SNAPSHOT",
			);
			// delete/purge keep targeting the downloaded install, not the link.
			assert.strictEqual(
				await plugin.resolveVersion("alpha", {
					preferLocal: true,
					cacheDir,
					includeRecoverable: true,
				}),
				"8.10",
			);
		} finally {
			Object.defineProperty(globalThis, "fetch", {
				value: originalFetch,
				writable: true,
				configurable: true,
			});
			plugin._resetDynamicAliasCache();
		}
	});
});
