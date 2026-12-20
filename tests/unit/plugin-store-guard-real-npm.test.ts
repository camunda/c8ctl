/**
 * The plugin store guard against a real npm.
 *
 * The other store-guard tests stub npm's dry run with canned reports. These
 * run the real npm on local `file:` tarballs (no registry access): two
 * plugins that share a hoisted dependency at conflicting versions. They
 * check that npm's own resolution makes the guard reject the operation
 * without --force, that the rejected operation leaves the store
 * byte-identical, and that --force warns and goes ahead.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildNpmInvocation } from "../../src/utils/shared/npm-exec.ts";
import { c8WithOptions } from "../utils/cli.ts";

const SHARED = "c8ctl-plugin-guard-shared";
const OWNER = "c8ctl-plugin-guard-owner";
const CONFLICT = "c8ctl-plugin-guard-conflict";
const LINKER = "c8ctl-plugin-guard-linker";
const BYSTANDER = "c8ctl-plugin-guard-bystander";

/**
 * npm settings that keep every run offline and quiet, and pin the layout
 * the fixtures rely on (hoisted dependencies, `file:` directories as links)
 * so a developer's npm configuration cannot change the scenarios.
 */
const NPM_ENV: Record<string, string> = {
	npm_config_install_strategy: "hoisted",
	npm_config_install_links: "false",
	npm_config_global_style: "false",
	npm_config_legacy_bundling: "false",
	npm_config_registry: "http://127.0.0.1:9/",
	npm_config_fetch_retries: "0",
	npm_config_offline: "true",
	npm_config_update_notifier: "false",
	npm_config_audit: "false",
	npm_config_fund: "false",
};

/** Run the real npm (as npm-exec.ts would) and fail loudly on error. */
function npm(args: readonly string[], cwd: string): string {
	const inv = buildNpmInvocation({ args });
	const r = spawnSync(
		inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
		inv.shell ? [] : inv.args,
		{
			cwd,
			shell: inv.shell,
			encoding: "utf-8",
			env: { ...process.env, ...NPM_ENV },
		},
	);
	assert.strictEqual(
		r.status,
		0,
		`npm ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`,
	);
	return r.stdout;
}

/** Write a minimal plugin package into `dir`. */
function writePlugin(
	dir: string,
	name: string,
	version: string,
	dependencies: Record<string, string> = {},
	peerDependencies?: Record<string, string>,
): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "c8ctl-plugin.js"), "export const commands = {};\n");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name,
			version,
			type: "module",
			main: "c8ctl-plugin.js",
			keywords: ["c8ctl-plugin"],
			dependencies,
			...(peerDependencies ? { peerDependencies } : {}),
		}),
	);
}

/** Pack the package in `dir` into `outDir`; returns the tarball path. */
function pack(dir: string, outDir: string): string {
	npm(["pack", "--pack-destination", outDir], dir);
	const { name, version } = JSON.parse(
		readFileSync(join(dir, "package.json"), "utf-8"),
	);
	return join(outDir, `${name}-${version}.tgz`);
}

/**
 * A fresh temp dir by its real path: npm records lockfile entries relative
 * to the real store path, so a symlinked temp root (macOS `/var`) would
 * otherwise give the store a lockfile that does not match its layout.
 */
function tempDir(prefix: string): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Every file under `root` with its content, for a byte-level comparison. */
function snapshot(root: string): Map<string, string> {
	const files = new Map<string, string>();
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else
				files.set(
					relative(root, path),
					entry.isFile()
						? readFileSync(path).toString("base64")
						: entry.isSymbolicLink()
							? `<symlink:${readlinkSync(path)}>`
							: "<other>",
				);
		}
	};
	walk(root);
	return files;
}

describe("plugin store guard with a real npm", {
	concurrency: true,
}, () => {
	let fixtures: string;
	const tgz: Record<string, string> = {};

	before(() => {
		fixtures = tempDir("c8ctl-guard-npm-");
		const src = join(fixtures, "src");
		writePlugin(join(src, "shared-1"), SHARED, "1.0.0");
		writePlugin(join(src, "shared-2"), SHARED, "2.0.0");
		tgz.shared1 = pack(join(src, "shared-1"), fixtures);
		tgz.shared2 = pack(join(src, "shared-2"), fixtures);
		writePlugin(join(src, "owner"), OWNER, "1.0.0", {
			[SHARED]: `file:${tgz.shared1}`,
		});
		writePlugin(
			join(src, "conflict"),
			CONFLICT,
			"1.0.0",
			{},
			// A peer must sit beside CONFLICT, at the top of the store: npm
			// replaces the hoisted SHARED@1 and nests it under OWNER.
			{ [SHARED]: `file:${tgz.shared2}` },
		);
		writePlugin(join(src, "bystander"), BYSTANDER, "1.0.0");
		// Depends on the same SHARED@1, but as a directory: npm links it and
		// keeps no copy for it.
		writePlugin(join(src, "linker"), LINKER, "1.0.0", {
			[SHARED]: `file:${join(src, "shared-1")}`,
		});
		tgz.linker = pack(join(src, "linker"), fixtures);
		tgz.owner = pack(join(src, "owner"), fixtures);
		tgz.conflict = pack(join(src, "conflict"), fixtures);
		writePlugin(join(src, "conflict-old"), CONFLICT, "0.9.0");
		tgz.conflictOld = pack(join(src, "conflict-old"), fixtures);
		tgz.bystander = pack(join(src, "bystander"), fixtures);
	});

	after(() => rmSync(fixtures, { recursive: true, force: true }));

	async function c8(dataDir: string, ...args: string[]) {
		const r = await c8WithOptions(
			{ env: { C8CTL_DATA_DIR: dataDir, ...NPM_ENV } },
			...args,
		);
		return { ...r, output: `${r.stdout}${r.stderr}` };
	}

	/**
	 * The version of `name` that the package in `fromDir` gets, looked up as
	 * Node does: its own `node_modules`, then each ancestor's.
	 */
	function resolvedVersion(fromDir: string, name: string): string | undefined {
		for (let dir = fromDir; dirname(dir) !== dir; dir = dirname(dir)) {
			const manifest = join(dir, "node_modules", name, "package.json");
			if (existsSync(manifest))
				return JSON.parse(readFileSync(manifest, "utf-8")).version;
		}
		return undefined;
	}

	/**
	 * A data dir whose store holds the registered OWNER plugin and, hoisted
	 * beside it, its dependency SHARED@1: a plugin that is not registered,
	 * exempt from the guard only while npm keeps it.
	 */
	async function ownerStore(): Promise<string> {
		const dataDir = tempDir("c8ctl-guard-data-");
		const r = await c8(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(tgz.owner).href,
		);
		assert.strictEqual(r.status, 0, r.output);
		const nm = join(dataDir, "plugins", "node_modules");
		assert.strictEqual(
			JSON.parse(readFileSync(join(nm, SHARED, "package.json"), "utf-8"))
				.version,
			"1.0.0",
			"npm hoists SHARED@1 beside OWNER",
		);
		return dataDir;
	}

	/** The store (plugins dir) and the registry, file by file. */
	const state = (dataDir: string) => ({
		store: snapshot(join(dataDir, "plugins")),
		registry: readFileSync(join(dataDir, "plugins.json"), "utf-8"),
	});

	/** Check the conflicting install went ahead and npm kept both copies. */
	function assertConflictInstalled(dataDir: string, output: string): void {
		const nm = join(dataDir, "plugins", "node_modules");
		assert.match(output, forcedWarning);
		assert.match(state(dataDir).registry, new RegExp(CONFLICT));
		assert.strictEqual(resolvedVersion(join(nm, CONFLICT), SHARED), "2.0.0");
		assert.strictEqual(resolvedVersion(join(nm, OWNER), SHARED), "1.0.0");
	}

	const forcedWarning = new RegExp(
		`Modifying the plugin store although it holds unregistered plugin\\(s\\) ${SHARED} \\(--force\\)`,
	);

	const blocked = new RegExp(
		`Not modifying the plugin store: it holds unregistered plugin\\(s\\) ${SHARED}`,
	);

	test("load: a plugin whose dependency conflicts with the hoisted one is rejected without --force, and --force warns and loads it", async () => {
		const dataDir = await ownerStore();
		try {
			const from = pathToFileURL(tgz.conflict).href;
			const before = state(dataDir);
			const r = await c8(dataDir, "load", "plugin", "--from", from);
			assert.strictEqual(r.status, 1, r.output);
			assert.match(r.output, blocked);
			assert.deepStrictEqual(state(dataDir), before, "store unchanged");

			const forced = await c8(
				dataDir,
				"load",
				"plugin",
				"--from",
				from,
				"--force",
			);
			assert.strictEqual(forced.status, 0, forced.output);
			assertConflictInstalled(dataDir, forced.output);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("upgrade: a new version that brings the conflict is rejected without --force, and --force warns and upgrades", async () => {
		const dataDir = await ownerStore();
		try {
			// CONFLICT@0.9.0 has no dependencies; the upgrade reinstalls its
			// file source, which now holds 1.0.0 (depending on SHARED@2).
			const source = join(dataDir, "conflict.tgz");
			writeFileSync(source, readFileSync(tgz.conflictOld));
			const from = pathToFileURL(source).href;
			const loaded = await c8(dataDir, "load", "plugin", "--from", from);
			assert.strictEqual(loaded.status, 0, loaded.output);
			writeFileSync(source, readFileSync(tgz.conflict));

			const before = state(dataDir);
			const r = await c8(dataDir, "upgrade", "plugin", CONFLICT);
			assert.strictEqual(r.status, 1, r.output);
			assert.match(r.output, blocked);
			assert.deepStrictEqual(state(dataDir), before, "store unchanged");

			const forced = await c8(
				dataDir,
				"upgrade",
				"plugin",
				CONFLICT,
				"--force",
			);
			assert.strictEqual(forced.status, 0, forced.output);
			assertConflictInstalled(dataDir, forced.output);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("load: a rejected plan keeps an already-stale hidden lockfile's timestamps, so npm still sees it stale", async () => {
		const dataDir = await ownerStore();
		try {
			const hiddenLock = join(
				dataDir,
				"plugins",
				"node_modules",
				".package-lock.json",
			);
			const stale = new Date("2001-01-01T00:00:00Z");
			utimesSync(hiddenLock, stale, stale);
			const r = await c8(
				dataDir,
				"load",
				"plugin",
				"--from",
				pathToFileURL(tgz.conflict).href,
			);
			assert.strictEqual(r.status, 1, r.output);
			assert.match(r.output, blocked);
			assert.strictEqual(statSync(hiddenLock).mtimeMs, stale.getTime());
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("load: an unreadable hidden lockfile is kept and the operation is rejected", {
		skip: process.platform === "win32" || process.getuid?.() === 0,
	}, async () => {
		const dataDir = await ownerStore();
		const hiddenLock = join(
			dataDir,
			"plugins",
			"node_modules",
			".package-lock.json",
		);
		try {
			chmodSync(hiddenLock, 0o000);
			const r = await c8(
				dataDir,
				"load",
				"plugin",
				"--from",
				pathToFileURL(tgz.conflict).href,
			);
			assert.strictEqual(r.status, 1, r.output);
			assert.ok(existsSync(hiddenLock), "hidden lockfile kept");
		} finally {
			chmodSync(hiddenLock, 0o644);
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	// The control: the same store, with an operation whose real npm plan
	// keeps the hoisted SHARED@1, is not blocked. So the rejections above
	// come from npm's resolution, not from SHARED being unregistered.
	test("load: a plugin that leaves the hoisted dependency alone loads without --force", async () => {
		const dataDir = await ownerStore();
		try {
			const r = await c8(
				dataDir,
				"load",
				"plugin",
				"--from",
				pathToFileURL(tgz.bystander).href,
			);
			assert.strictEqual(r.status, 0, r.output);
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			assert.doesNotMatch(r.output, /--force/);
			const nm = join(dataDir, "plugins", "node_modules");
			assert.strictEqual(resolvedVersion(join(nm, OWNER), SHARED), "1.0.0");
			assert.match(state(dataDir).registry, new RegExp(BYSTANDER));
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	/**
	 * Load `which` and check the guard's verdict: when `blocks`, the load
	 * without --force is rejected and leaves the store byte-identical, and
	 * --force warns and loads; otherwise it loads without --force.
	 */
	async function loadChecked(
		dataDir: string,
		which: string,
		blocks: boolean,
	): Promise<void> {
		const from = pathToFileURL(tgz[which]).href;
		const before = blocks ? state(dataDir) : undefined;
		const r = await c8(dataDir, "load", "plugin", "--from", from);
		if (!blocks) {
			assert.strictEqual(r.status, 0, r.output);
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			return;
		}
		assert.strictEqual(r.status, 1, r.output);
		assert.match(r.output, blocked);
		assert.deepStrictEqual(state(dataDir), before, "store unchanged");
		const forced = await c8(
			dataDir,
			"load",
			"plugin",
			"--from",
			from,
			"--force",
		);
		assert.strictEqual(forced.status, 0, forced.output);
		assert.match(forced.output, forcedWarning);
	}

	// One registered plugin declares SHARED as a tarball (npm keeps a
	// copy for it), another as a directory (npm links it and keeps none).
	// npm never shares one copy between the two specs; which one it hoists
	// depends on the load order, and the guard follows it. No step passes
	// --force unless the no-force path was rejected first.
	test("mixed specs, tarball first: npm hoists the tarball copy and keeps it, so nothing blocks", async () => {
		const dataDir = tempDir("c8ctl-guard-data-");
		try {
			await loadChecked(dataDir, "owner", false);
			await loadChecked(dataDir, "linker", false);
			const nm = join(dataDir, "plugins", "node_modules");
			assert.ok(!lstatSync(join(nm, SHARED)).isSymbolicLink());
			assert.ok(
				lstatSync(join(nm, LINKER, "node_modules", SHARED)).isSymbolicLink(),
			);
			await loadChecked(dataDir, "bystander", false);
			assert.strictEqual(resolvedVersion(join(nm, OWNER), SHARED), "1.0.0");
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("mixed specs, directory first: the hoisted link blocks until --force, also once the tarball dependent is registered", async () => {
		const dataDir = tempDir("c8ctl-guard-data-");
		try {
			await loadChecked(dataDir, "linker", false);
			const nm = join(dataDir, "plugins", "node_modules");
			assert.ok(lstatSync(join(nm, SHARED)).isSymbolicLink());
			await loadChecked(dataDir, "owner", true);
			// OWNER (tarball spec) is registered now, but the strictest spec
			// wins: the hoisted link still blocks.
			assert.ok(lstatSync(join(nm, SHARED)).isSymbolicLink());
			await loadChecked(dataDir, "bystander", true);
			assert.match(state(dataDir).registry, new RegExp(BYSTANDER));
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
