/**
 * Limbo plugins (#1049): installed in the plugin store but missing from
 * plugins.json. upgrade/downgrade/sync adopt them; list marks them.
 */

import assert from "node:assert";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildNpmInvocation } from "../../src/utils/shared/npm-exec.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

const NAME = "c8ctl-plugin-limbo-adopt-test";

interface Spawned {
	status: number | null;
	stdout: string;
	stderr: string;
}

/**
 * Spawn a child and collect its output without blocking the event loop, so
 * the tests in this file run concurrently (each in its own data dir).
 * `timeout` is only a safety net for a hung child.
 */
function spawnAsync(
	command: string,
	args: readonly string[],
	options: { env: NodeJS.ProcessEnv; shell?: boolean; cwd?: string },
): Promise<Spawned> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			...options,
			stdio: ["ignore", "pipe", "pipe"],
		});
		// After the deadline, SIGTERM the child, then SIGKILL, then destroy the
		// pipes: a hung npm grandchild that inherited them would otherwise keep
		// `close` from firing (as `tests/utils/spawn.ts` does).
		const GRACE_MS = 5_000;
		const timers: NodeJS.Timeout[] = [];
		const arm = (ms: number, fn: () => void) => {
			const t = setTimeout(fn, ms);
			t.unref?.();
			timers.push(t);
		};
		arm(DEFAULT_CLI_TIMEOUT, () => {
			child.kill("SIGTERM");
			arm(GRACE_MS, () => {
				child.kill("SIGKILL");
				arm(GRACE_MS, () => {
					child.stdout.destroy();
					child.stderr.destroy();
					for (const t of timers) clearTimeout(t);
					resolve({
						status: null,
						stdout,
						stderr: `${stderr}\n[spawnAsync] timed out: ${command} ${args.join(" ")}\n`,
					});
				});
			});
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf-8").on("data", (c: string) => {
			stdout += c;
		});
		child.stderr.setEncoding("utf-8").on("data", (c: string) => {
			stderr += c;
		});
		child.on("error", reject);
		child.on("close", (status) => {
			for (const t of timers) clearTimeout(t);
			resolve({ status, stdout, stderr });
		});
	});
}

/** Shared V8 compile cache, as `tests/utils/cli.ts` uses: cuts each start-up. */
const COMPILE_CACHE_DIR = join(tmpdir(), "c8ctl-test-compile-cache");

function cli(args: readonly string[], env: NodeJS.ProcessEnv) {
	return spawnAsync(
		process.execPath,
		[
			"--experimental-strip-types",
			join(process.cwd(), "src/index.ts"),
			...args,
		],
		{
			env: {
				NODE_COMPILE_CACHE: COMPILE_CACHE_DIR,
				...env,
			},
		},
	);
}

/**
 * Put a stub `npm` on PATH that fails at once like an offline install would.
 * Spawning the real npm (a cold Node start plus config and cache work) for
 * every CLI call made this file take minutes; only the tests that check
 * npm's own pruning behaviour need it, and they use `runWithEnv`.
 */
function offlineNpmEnv(dataDir: string): Record<string, string> {
	const binDir = join(dataDir, "offline-npm-bin");
	mkdirSync(binDir, { recursive: true });
	// `install` fails as it does offline (the spec stays in the output);
	// everything else (`uninstall`, `rebuild`) succeeds without network.
	if (process.platform === "win32") {
		writeFileSync(
			join(binDir, "npm.cmd"),
			[
				"@echo off",
				'echo %*>>"%~dp0calls.log"',
				'echo %* | findstr /c:"--dry-run" >nul && (',
				'  echo {"add":[],"remove":[],"change":[]}',
				"  exit /b 0",
				")",
				'if /i "%~1"=="install" (',
				"  echo npm error code ENOTCACHED: npm %* 1>&2",
				"  exit /b 1",
				")",
				"exit /b 0",
				"",
			].join("\r\n"),
		);
	} else {
		const stub = join(binDir, "npm");
		writeFileSync(
			stub,
			[
				"#!/bin/sh",
				'echo "$*" >> "$(dirname "$0")/calls.log"',
				'case " $* " in',
				'  *" --dry-run "*) echo \'{"add":[],"remove":[],"change":[]}\'; exit 0 ;;',
				"esac",
				'if [ "$1" = install ]; then',
				'  echo "npm error code ENOTCACHED: npm $*" >&2',
				"  exit 1",
				"fi",
				"exit 0",
				"",
			].join("\n"),
		);
		chmodSync(stub, 0o755);
	}
	return { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
}

function run(dataDir: string, ...args: string[]) {
	return runWithEnv(dataDir, offlineNpmEnv(dataDir), ...args);
}

async function runWithEnv(
	dataDir: string,
	extraEnv: Record<string, string>,
	...args: string[]
) {
	const result = await cli(args, {
		...process.env,
		C8CTL_DATA_DIR: dataDir,
		// Never reach the real registry: installs fail fast, offline.
		npm_config_registry: "http://127.0.0.1:9/",
		npm_config_fetch_retries: "0",
		npm_config_offline: "true",
		npm_config_update_notifier: "false",
		npm_config_audit: "false",
		npm_config_fund: "false",
		...extraEnv,
	});
	return { ...result, output: `${result.stdout}${result.stderr}` };
}

function registeredNames(dataDir: string): string[] {
	const path = join(dataDir, "plugins.json");
	if (!existsSync(path)) return [];
	const parsed: { plugins: Array<{ name: string; source: string }> } =
		JSON.parse(readFileSync(path, "utf-8"));
	return parsed.plugins.map((p) => `${p.name}=${p.source}`);
}

describe("limbo plugins are adopted (#1049)", {
	concurrency: availableParallelism(),
}, () => {
	const store = new AsyncLocalStorage<string>();
	/** The current test's data dir (each concurrent test has its own). */
	const dataDir = (): string => {
		const dir = store.getStore();
		if (!dir) throw new Error("dataDir() called outside a test");
		return dir;
	};

	function setUpDataDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-limbo-"));
		const pkgDir = join(dir, "plugins", "node_modules", NAME);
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
		// A store manifest listing the plugins from the registry: adoption
		// requires a known registry source (fail closed otherwise).
		writeFileSync(
			join(dir, "plugins", "package.json"),
			JSON.stringify({ dependencies: { [NAME]: "^1.0.0" } }),
		);
		return dir;
	}

	/** `test` with a fresh data dir, removed afterwards. */
	function ltest(
		name: string,
		optsOrFn: { skip?: boolean } | (() => Promise<void> | void),
		maybeFn?: () => Promise<void> | void,
	) {
		const opts = typeof optsOrFn === "function" ? {} : optsOrFn;
		const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn;
		if (!fn) throw new Error(`test ${name} has no body`);
		test(name, opts, async () => {
			const dir = setUpDataDir();
			try {
				await store.run(dir, fn);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	function writeRegistry(plugins: Array<{ name: string; source: string }>) {
		writeFileSync(
			join(dataDir(), "plugins.json"),
			JSON.stringify({
				plugins: plugins.map((p) => ({
					...p,
					installedAt: new Date(0).toISOString(),
				})),
			}),
		);
	}

	for (const [label, arg] of [
		["the full spec", `${NAME}@1.0.0`],
		["the bare name", NAME],
	]) {
		ltest(
			`unload plugin by ${label} removes a version-pinned registration`,
			async () => {
				writeRegistry([{ name: `${NAME}@1.0.0`, source: `${NAME}@1.0.0` }]);
				const r = await run(dataDir(), "unload", "plugin", arg);
				assert.strictEqual(r.status, 0, r.output);
				assert.deepStrictEqual(registeredNames(dataDir()), []);
				assert.ok(
					!existsSync(join(dataDir(), "plugins", "node_modules", NAME)),
					r.output,
				);
			},
		);
	}

	ltest(
		"unload plugin removes every registration sharing the store directory",
		async () => {
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: `${NAME}@1.0.0`, source: `${NAME}@1.0.0` },
			]);
			const r = await run(dataDir(), "unload", "plugin", NAME);
			assert.strictEqual(r.status, 0, r.output);
			assert.deepStrictEqual(registeredNames(dataDir()), []);
		},
	);

	ltest(
		"unload plugin by alias spec removes the alias registration",
		async () => {
			const spec = `${NAME}@npm:real-pkg@1.0.0`;
			writeRegistry([{ name: spec, source: spec }]);
			const r = await run(dataDir(), "unload", "plugin", spec);
			assert.strictEqual(r.status, 0, r.output);
			assert.deepStrictEqual(registeredNames(dataDir()), []);
		},
	);

	for (const scoped of ["@scope/_plugin", "@scope/.plugin"]) {
		ltest(
			`unload --force accepts the valid scoped npm name ${scoped}`,
			async () => {
				const dir = join(
					dataDir(),
					"plugins",
					"node_modules",
					...scoped.split("/"),
				);
				mkdirSync(dir, { recursive: true });
				writeRegistry([{ name: scoped, source: scoped }]);
				const r = await run(dataDir(), "unload", "plugin", scoped, "--force");
				assert.strictEqual(r.status, 0, r.output);
				assert.doesNotMatch(r.output, /Invalid plugin name/);
				assert.deepStrictEqual(registeredNames(dataDir()), []);
				assert.ok(!existsSync(dir), r.output);
			},
		);
	}

	ltest(
		"unload plugin removes the directory when npm uninstall succeeds but leaves it",
		{
			skip: process.platform === "win32",
		},
		async () => {
			// Some npm versions (10.9 and 11.19 on Linux and Windows) exit 0
			// without removing a package the store's package.json doesn't list.
			const binDir = join(dataDir(), "stub-bin");
			mkdirSync(binDir, { recursive: true });
			const stub = join(binDir, "npm");
			writeFileSync(stub, "#!/bin/sh\nexit 0\n");
			chmodSync(stub, 0o755);
			const dir = join(dataDir(), "plugins", "node_modules", NAME);
			mkdirSync(dir, { recursive: true });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await runWithEnv(
				dataDir(),
				{ PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
				"unload",
				"plugin",
				NAME,
			);
			assert.strictEqual(r.status, 0, r.output);
			assert.deepStrictEqual(registeredNames(dataDir()), []);
			assert.ok(!existsSync(dir), r.output);
		},
	);

	for (const { label, manifest, warning } of [
		{
			label: "another store package depends on it",
			manifest: JSON.stringify({
				name: "dependent-plugin",
				version: "1.0.0",
				dependencies: { [NAME]: "^1.0.0" },
			}),
			warning: "because dependent-plugin depends on it",
		},
		{
			label: "a store manifest can't be read",
			manifest: "{ not json",
			warning: "the manifest of dependent-plugin could not be read",
		},
	]) {
		ltest(
			`unload plugin keeps a leftover directory when ${label}`,
			{
				skip: process.platform === "win32",
			},
			async () => {
				const binDir = join(dataDir(), "stub-bin");
				mkdirSync(binDir, { recursive: true });
				const stub = join(binDir, "npm");
				writeFileSync(stub, "#!/bin/sh\nexit 0\n");
				chmodSync(stub, 0o755);
				const nm = join(dataDir(), "plugins", "node_modules");
				const dir = join(nm, NAME);
				mkdirSync(dir, { recursive: true });
				const dependent = join(nm, "dependent-plugin");
				mkdirSync(dependent, { recursive: true });
				writeFileSync(join(dependent, "package.json"), manifest);
				writeRegistry([{ name: NAME, source: NAME }]);
				const r = await runWithEnv(
					dataDir(),
					{ PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
					"unload",
					"plugin",
					NAME,
				);
				assert.strictEqual(r.status, 0, r.output);
				assert.deepStrictEqual(registeredNames(dataDir()), []);
				assert.ok(existsSync(dir), r.output);
				assert.ok(
					r.output.includes(`npm uninstall left ${NAME} in the plugin store`),
					r.output,
				);
				assert.ok(r.output.includes(warning), r.output);
			},
		);
	}

	for (const bad of ["../escape", "@scope/..", "@../x", "_plugin", ".plugin"]) {
		ltest(`unload --force rejects the invalid name ${bad}`, async () => {
			const r = await run(dataDir(), "unload", "plugin", bad, "--force");
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /Invalid plugin name/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", NAME)));
		});
	}

	ltest(
		"upgrade plugin without a version ignores a pin left by a downgrade",
		async () => {
			writeRegistry([{ name: NAME, source: `${NAME}@0.9.0` }]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.match(r.output, new RegExp(`${NAME}@latest`));
			assert.doesNotMatch(r.output, new RegExp(`${NAME}@0\\.9\\.0`));
		},
	);

	/**
	 * Run a CLI upgrade against a stub `npm` on PATH that records its install
	 * spec and succeeds, so the registry write after a successful install runs.
	 */
	async function upgradeWithStubNpm(...args: string[]) {
		const binDir = join(dataDir(), "stub-bin");
		mkdirSync(binDir, { recursive: true });
		const log = join(dataDir(), "npm-args.log");
		const stub = join(binDir, "npm");
		writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`);
		chmodSync(stub, 0o755);
		const r = await cli(args, {
			...process.env,
			C8CTL_DATA_DIR: dataDir(),
			PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
		});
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
		ltest(
			`successful plain upgrade saves the unpinned source (${c.label})`,
			posixOnly,
			async () => {
				writeRegistry([c.reg]);
				// The store guard blocks while the fixture plugin sits
				// unregistered in the store; drop it when another name is upgraded.
				if (c.reg.name !== NAME)
					rmSync(join(dataDir(), "plugins", "node_modules", NAME), {
						recursive: true,
						force: true,
					});
				const r = await upgradeWithStubNpm("upgrade", "plugin", c.reg.name);
				assert.strictEqual(r.status, 0, r.output);
				assert.ok(
					r.installs.some((l) => l.split(" ").includes(c.spec)),
					`expected install of ${c.spec}, got ${JSON.stringify(r.installs)}`,
				);
				assert.deepStrictEqual(registeredNames(dataDir()), [
					`${c.reg.name}=${c.saved}`,
				]);
			},
		);
	}

	ltest(
		"successful versioned upgrade still saves its pin",
		posixOnly,
		async () => {
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await upgradeWithStubNpm("upgrade", "plugin", NAME, "1.2.3");
			assert.strictEqual(r.status, 0, r.output);
			assert.deepStrictEqual(registeredNames(dataDir()), [
				`${NAME}=${NAME}@1.2.3`,
			]);
		},
	);

	ltest(
		"sync plugins does not re-adopt a version-pinned registration",
		async () => {
			writeRegistry([{ name: `${NAME}@1.0.0`, source: `${NAME}@1.0.0` }]);
			const r = await run(dataDir(), "sync", "plugins");
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			assert.deepStrictEqual(registeredNames(dataDir()), [
				`${NAME}@1.0.0=${NAME}@1.0.0`,
			]);
		},
	);

	ltest(
		"sync plugins does not re-adopt a scoped version-pinned registration",
		async () => {
			const scoped = "@limbo-scope/c8ctl-plugin-x";
			const dir = join(
				dataDir(),
				"plugins",
				"node_modules",
				...scoped.split("/"),
			);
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
			const r = await run(dataDir(), "sync", "plugins");
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			assert.strictEqual(registeredNames(dataDir()).length, 2);
		},
	);

	ltest("adopting an npm-aliased plugin records an alias source", async () => {
		const alias = "c8ctl-plugin-limbo-alias";
		const dir = join(dataDir(), "plugins", "node_modules", alias);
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
		writeFileSync(
			join(dataDir(), "plugins", "package.json"),
			JSON.stringify({
				dependencies: { [alias]: "npm:real-plugin-pkg@^1.0.0" },
			}),
		);
		// Register the base plugin: an unregistered unlisted one blocks the store.
		writeRegistry([{ name: NAME, source: NAME }]);
		const r = await run(dataDir(), "downgrade", "plugin", alias, "0.9.0");
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir()), [
			`${NAME}=${NAME}`,
			`${alias}=${alias}@npm:real-plugin-pkg`,
		]);
		assert.match(
			r.output,
			/c8ctl-plugin-limbo-alias@npm:real-plugin-pkg@0\.9\.0/,
		);
	});

	ltest(
		"an npm alias named git is not mistaken for an SSH Git source",
		async () => {
			const alias = "git";
			const dir = join(dataDir(), "plugins", "node_modules", alias);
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
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify({
					dependencies: { [alias]: "npm:real-plugin-pkg@^1.0.0" },
				}),
			);
			// Register the base plugin: an unregistered unlisted one blocks the store.
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "downgrade", "plugin", alias, "0.9.0");
			assert.match(r.output, /git@npm:real-plugin-pkg@0\.9\.0/);
			assert.doesNotMatch(r.output, /git@npm:real-plugin-pkg#/);
		},
	);

	function writePlugin(
		dir: string,
		name: string,
		deps?: Record<string, string>,
	) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "c8ctl-plugin.js"),
			"export const commands = {};\n",
		);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name,
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl"],
				...(deps ? { dependencies: deps } : {}),
			}),
		);
	}

	// A dependency of a registered plugin does not block: npm keeps it (#1284).
	for (const [label, hoisted] of [
		["a registered plugin's hoisted dependency does not block", true],
		["an unrelated unknown-source plugin still blocks", false],
	] as const) {
		ltest(`store guard: ${label}`, async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(
				join(dataDir(), "plugins", "node_modules", other),
				other,
				hoisted ? { [dep]: "^1.0.0" } : undefined,
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			if (hoisted)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		});
	}

	// npm's own resolution has the last word: the store model may
	// predict that npm keeps a hoisted dependency, but when npm's dry run of
	// the operation removes or replaces it (a hoisting conflict), it blocks.
	for (const [label, plan, blocks] of [
		["npm's dry run removes the hoisted dependency", "remove", true],
		["npm's dry run replaces the hoisted dependency", "change", true],
		["npm's dry run keeps the hoisted dependency", "keep", false],
		[
			"npm's count-only report (npm 10) removes something",
			"count-remove",
			true,
		],
		[
			"npm's count-only report (npm 10) changes something",
			"count-change",
			true,
		],
		["npm's count-only report (npm 10) removes nothing", "count-none", false],
		["npm's dry run succeeds with no report (loglevel=silent)", "empty", true],
		["npm's dry run succeeds with an unreadable report", "garbage", true],
		["npm's dry run report exceeds 1 MiB and removes it", "large-remove", true],
		["npm's dry run fails (a transient error may clear)", "fail", true],
	] as const) {
		ltest(`store guard: ${label}`, posixOnly, async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			const nm = join(dataDir(), "plugins", "node_modules");
			writePlugin(join(nm, NAME), NAME);
			writePlugin(join(nm, other), other, { [dep]: "^1.0.0" });
			writePlugin(join(nm, dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const depPath = join(nm, dep);
			const report =
				plan === "remove"
					? { remove: [{ name: dep, version: "1.0.0", path: depPath }] }
					: plan === "change"
						? {
								change: [
									{
										from: { name: dep, version: "1.0.0", path: depPath },
										to: { name: dep, version: "2.0.0", path: depPath },
									},
								],
							}
						: plan === "count-remove"
							? { added: 0, removed: 1, changed: 0 }
							: plan === "count-change"
								? { added: 0, removed: 0, changed: 1 }
								: plan === "count-none"
									? { added: 1, removed: 0, changed: 0 }
									: { add: [], remove: [], change: [] };
			const binDir = join(dataDir(), "dry-run-npm-bin");
			mkdirSync(binDir, { recursive: true });
			const reportFile = join(dataDir(), "dry-run.json");
			writeFileSync(
				reportFile,
				plan === "empty"
					? ""
					: plan === "garbage"
						? "not json"
						: plan === "large-remove"
							? JSON.stringify({
									add: Array.from({ length: 20000 }, (_, i) => ({
										name: `pad-${i}`,
										version: "1.0.0",
										path: `${"x".repeat(60)}-${i}`,
									})),
									remove: [{ name: dep, version: "1.0.0", path: depPath }],
								})
							: JSON.stringify(report),
			);
			const log = join(dataDir(), "npm-args.log");
			const stub = join(binDir, "npm");
			writeFileSync(
				stub,
				[
					"#!/bin/sh",
					`printf '%s\\n' "$*" >> '${log}'`,
					'case " $* " in',
					plan === "fail"
						? `  *" --dry-run "*) echo 'npm error code ECONNRESET' >&2; exit 1 ;;`
						: `  *" --dry-run "*) cat '${reportFile}'; exit 0 ;;`,
					"esac",
					'echo "npm error code ENOTCACHED: npm $*" >&2',
					"exit 1",
					"",
				].join("\n"),
			);
			chmodSync(stub, 0o755);
			const r = await runWithEnv(
				dataDir(),
				{ PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
				"upgrade",
				"plugin",
				NAME,
			);
			const calls = readFileSync(log, "utf-8");
			assert.match(calls, /^install .*--dry-run/m, r.output);
			if (blocks) {
				assert.match(r.output, /Not modifying the plugin store/);
				assert.match(r.output, new RegExp(dep));
				// The dry run must be the only npm invocation: no real install
				// or uninstall may follow a blocked plan.
				const lines = calls.split("\n").filter((l) => l.trim() !== "");
				assert.equal(lines.length, 1, calls);
				assert.match(lines[0], /--dry-run/);
			} else assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			assert.ok(existsSync(depPath));
		});
	}

	// Platform pruning, dist-tag source changes, and alias dist-tag requests.
	for (const c of [
		{
			label:
				"an optional dependency that does not fit this platform still blocks (npm prunes it after the store moves OS)",
			optional: true,
			os: [`!${process.platform}`],
			blocks: true,
		},
		{
			label: "an optional dependency that fits this platform does not block",
			optional: true,
			os: [process.platform],
			blocks: false,
		},
		{
			label:
				"a dist-tag request for a dependency locked from Git still blocks (npm re-fetches it)",
			range: "next",
			resolved: "git+https://example.com/org/dep.git#0123456789abcdef",
			blocks: true,
		},
		{
			label:
				"a dist-tag request for a dependency locked from the registry does not block",
			range: "next",
			resolved:
				"https://registry.npmjs.org/c8ctl-plugin-hoisted-dep/-/c8ctl-plugin-hoisted-dep-1.0.0.tgz",
			blocks: false,
		},
		{
			label:
				"a registered plugin installed as an alias to a dist-tag keeps its dependency",
			alias: true,
			blocks: false,
		},
		{
			label:
				"a registered plugin installed as an alias to a dist-tag but locked from Git still blocks its dependency",
			alias: true,
			aliasResolved: "git+https://example.com/org/real.git#0123456789abcdef",
			blocks: true,
		},
	] as const) {
		ltest(`store guard: ${c.label}`, async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			const real = "c8ctl-plugin-real";
			const nm = join(dataDir(), "plugins", "node_modules");
			const range = "range" in c ? c.range : "^1.0.0";
			writePlugin(join(nm, NAME), NAME);
			mkdirSync(join(nm, other), { recursive: true });
			writeFileSync(
				join(nm, other, "c8ctl-plugin.js"),
				"export const commands = {};\n",
			);
			writeFileSync(
				join(nm, other, "package.json"),
				JSON.stringify({
					name: "alias" in c ? real : other,
					version: "1.0.0",
					type: "module",
					keywords: ["c8ctl"],
					...("optional" in c
						? { optionalDependencies: { [dep]: range } }
						: { dependencies: { [dep]: range } }),
				}),
			);
			writePlugin(join(nm, dep), dep);
			if ("os" in c) {
				const pkgPath = join(nm, dep, "package.json");
				const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
				writeFileSync(pkgPath, JSON.stringify({ ...pkg, os: c.os }));
			}
			const otherSpec = "alias" in c ? `npm:${real}@next` : "^1.0.0";
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: otherSpec });
			writeRegistry([
				{ name: NAME, source: NAME },
				{
					name: other,
					source: "alias" in c ? `${other}@npm:${real}@next` : other,
				},
			]);
			if ("resolved" in c || "aliasResolved" in c)
				writeFileSync(
					join(dataDir(), "plugins", "package-lock.json"),
					JSON.stringify({
						lockfileVersion: 3,
						packages: {
							"": { dependencies: { [NAME]: "^1.0.0", [other]: otherSpec } },
							[`node_modules/${dep}`]: {
								version: "1.0.0",
								resolved:
									"resolved" in c
										? c.resolved
										: `https://registry.npmjs.org/${dep}/-/${dep}-1.0.0.tgz`,
							},
							...("aliasResolved" in c
								? {
										[`node_modules/${other}`]: {
											name: real,
											version: "1.0.0",
											resolved: c.aliasResolved,
										},
									}
								: {}),
						},
					}),
				);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			if (c.blocks) assert.match(r.output, /Not modifying the plugin store/);
			else assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			assert.ok(existsSync(join(nm, dep)));
		});
	}

	// A scoped, dot-prefixed plugin (`@scope/.plugin`) is a valid npm name:
	// its hoisted dependencies are needed too, but only while npm's lockfile
	// records it (npm's disk scan skips dot entries) and the copy carries that
	// name (npm retires a replaced copy to `@scope/.name-<hash>`).
	// npm keeps an alias copy (`npm:real@1`) under the alias name with the
	// real package's manifest, and rebuilds it from its lock entry, keeping
	// only the dependencies that entry records.
	type DotCase = {
		label: string;
		lockfile: boolean;
		blocks: boolean;
		manifestName?: string;
		storeSpec?: string;
		lockName?: string;
		lockDeps?: boolean;
		shrinkwrap?: boolean;
		depLockPath?: string;
		depLockVersion?: string;
		lockResolved?: string;
		lockDepRange?: string;
		optionalMissing?: "unlocked" | "optional" | "required";
		depResolved?: string;
	};
	const dotCases: DotCase[] = [
		{
			label: "is kept when the lockfile records it",
			lockfile: true,
			blocks: false,
		},
		{ label: "still blocks without a lockfile", lockfile: false, blocks: true },
		{
			label: "still blocks when the lock entry omits it",
			lockfile: true,
			lockDeps: false,
			blocks: true,
		},
		{
			label: "still blocks when the copy is a retired one of another name",
			lockfile: true,
			manifestName: "@c8ctl-test/dot-plugin",
			blocks: true,
		},
		{
			label: "is kept for an npm alias the lock entry confirms",
			lockfile: true,
			manifestName: "c8ctl-plugin-real",
			storeSpec: "npm:c8ctl-plugin-real@^1.0.0",
			lockName: "c8ctl-plugin-real",
			blocks: false,
		},
		{
			label: "still blocks for an npm alias the lock entry does not confirm",
			lockfile: true,
			manifestName: "c8ctl-plugin-real",
			storeSpec: "npm:c8ctl-plugin-real@^1.0.0",
			lockName: "c8ctl-plugin-other",
			blocks: true,
		},
		{
			label: "still blocks for a renamed copy without an alias spec",
			lockfile: true,
			manifestName: "c8ctl-plugin-real",
			lockName: "c8ctl-plugin-real",
			blocks: true,
		},
		{
			label: "still blocks when an npm-shrinkwrap.json is present",
			lockfile: true,
			shrinkwrap: true,
			blocks: true,
		},
		{
			label: "still blocks when the lock places the dependency elsewhere",
			lockfile: true,
			depLockPath:
				"node_modules/@c8ctl-test/.dot-plugin/node_modules/c8ctl-plugin-hoisted-dep",
			blocks: true,
		},
		{
			label: "still blocks when the lock records another version",
			lockfile: true,
			depLockVersion: "1.0.1",
			blocks: true,
		},
		{
			label:
				"still blocks when the store requests a tarball the lock did not resolve",
			lockfile: true,
			storeSpec: "file:../dot-plugin-2.0.0.tgz",
			lockResolved: "file:../dot-plugin-1.0.0.tgz",
			blocks: true,
		},
		{
			label: "is kept when the lock resolved the requested tarball",
			lockfile: true,
			storeSpec: "file:../dot-plugin-1.0.0.tgz",
			lockResolved: "file:../dot-plugin-1.0.0.tgz",
			blocks: false,
		},
		{
			label: "still blocks when the store range excludes the installed copy",
			lockfile: true,
			storeSpec: "^2.0.0",
			blocks: true,
		},
		{
			label: "still blocks when the copy misses the request the lock records",
			lockfile: true,
			lockDepRange: "^2.0.0",
			blocks: true,
		},
		{
			label: "is kept when an unlocked optional dependency is off disk",
			lockfile: true,
			optionalMissing: "unlocked",
			blocks: false,
		},
		{
			label: "is kept when a lock-optional dependency is off disk",
			lockfile: true,
			optionalMissing: "optional",
			blocks: false,
		},
		{
			label:
				"still blocks when a required-locked optional dependency is off disk",
			lockfile: true,
			optionalMissing: "required",
			blocks: true,
		},
		{
			label: "is kept when the store pins the root to a dist-tag",
			lockfile: true,
			storeSpec: "next",
			lockResolved:
				"https://registry.example.com/@c8ctl-test/.dot-plugin/-/.dot-plugin-1.0.0.tgz",
			blocks: false,
		},
		{
			label: "still blocks when a dist-tag root has no locked source",
			lockfile: true,
			storeSpec: "next",
			blocks: true,
		},
		{
			label:
				"still blocks when a dist-tag root was locked from a local archive",
			lockfile: true,
			storeSpec: "next",
			lockResolved: "file:../dot-plugin-1.0.0.tgz",
			blocks: true,
		},
		{
			label:
				"still blocks when the parent requests a dist-tag locked from no source",
			lockfile: true,
			lockDepRange: "latest",
			blocks: true,
		},
		{
			label:
				"still blocks when the parent requests a dist-tag locked from a local archive",
			lockfile: true,
			lockDepRange: "latest",
			depResolved: "file:../hoisted-dep-1.0.0.tgz",
			blocks: true,
		},
		{
			label:
				"is kept when the parent requests a dist-tag locked from the registry",
			lockfile: true,
			lockDepRange: "latest",
			depResolved:
				"https://registry.example.com/hoisted-dep/-/hoisted-dep-1.0.0.tgz",
			blocks: false,
		},
		{
			label:
				"still blocks when the parent requests a tarball the dependency was not locked from",
			lockfile: true,
			lockDepRange: "https://example.com/hoisted-dep-2.0.0.tgz",
			depResolved: "https://example.com/hoisted-dep-1.0.0.tgz",
			blocks: true,
		},
		{
			label:
				"is kept when the dependency was locked from the requested tarball",
			lockfile: true,
			lockDepRange: "https://example.com/hoisted-dep-1.0.0.tgz",
			depResolved: "https://example.com/hoisted-dep-1.0.0.tgz",
			blocks: false,
		},
		{
			label: "still blocks when the parent requests a local path dependency",
			lockfile: true,
			lockDepRange: "file:../hoisted-dep",
			depResolved: "file:../hoisted-dep",
			blocks: true,
		},
		{
			label:
				"is kept when the dependency was locked from the requested SHA-pinned Git source",
			lockfile: true,
			lockDepRange: "git+https://example.com/org/dep.git#0123456789abcdef",
			depResolved: "git+https://example.com/org/dep.git#0123456789abcdef",
			blocks: false,
		},
		{
			label:
				"still blocks when the dependency was locked from another Git commit",
			lockfile: true,
			lockDepRange: "git+https://example.com/org/dep.git#0123456789abcdef",
			depResolved: "git+https://example.com/org/dep.git#fedcba9876543210",
			blocks: true,
		},
	];
	for (const {
		label,
		lockfile,
		blocks,
		manifestName,
		storeSpec,
		lockName,
		lockDeps = true,
		shrinkwrap = false,
		depLockPath,
		depLockVersion = "1.0.0",
		lockResolved,
		lockDepRange = "^1.0.0",
		optionalMissing,
		depResolved,
	} of dotCases) {
		ltest(
			`store guard: a registered scoped dot-prefixed plugin's hoisted dependency ${label}`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const other = "@c8ctl-test/.dot-plugin";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				writePlugin(
					join(
						dataDir(),
						"plugins",
						"node_modules",
						"@c8ctl-test",
						".dot-plugin",
					),
					manifestName ?? other,
					{ [dep]: "^1.0.0" },
				);
				const optDep = "fsevents-like";
				if (optionalMissing !== undefined) {
					const mf = join(
						dataDir(),
						"plugins",
						"node_modules",
						"@c8ctl-test",
						".dot-plugin",
						"package.json",
					);
					const m = JSON.parse(readFileSync(mf, "utf-8"));
					m.optionalDependencies = { [optDep]: "^1.0.0" };
					writeFileSync(mf, JSON.stringify(m));
				}
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({
					[NAME]: "^1.0.0",
					[other]: storeSpec ?? "^1.0.0",
				});
				if (lockfile)
					writeFileSync(
						join(dataDir(), "plugins", "package-lock.json"),
						JSON.stringify({
							lockfileVersion: 3,
							packages: {
								"": {},
								[`node_modules/${NAME}`]: { version: "1.0.0" },
								[`node_modules/${other}`]: {
									version: "1.0.0",
									...(lockName === undefined ? {} : { name: lockName }),
									...(lockResolved === undefined
										? {}
										: { resolved: lockResolved }),
									...(lockDeps
										? { dependencies: { [dep]: lockDepRange } }
										: {}),
									...(optionalMissing === undefined
										? {}
										: { optionalDependencies: { [optDep]: "^1.0.0" } }),
								},
								...(optionalMissing === "optional" ||
								optionalMissing === "required"
									? {
											[`node_modules/${optDep}`]: {
												version: "1.0.0",
												...(optionalMissing === "optional"
													? { optional: true }
													: {}),
											},
										}
									: {}),
								[depLockPath ?? `node_modules/${dep}`]: {
									version: depLockVersion,
									...(depResolved === undefined
										? {}
										: { resolved: depResolved }),
								},
							},
						}),
					);
				if (shrinkwrap)
					writeFileSync(
						join(dataDir(), "plugins", "npm-shrinkwrap.json"),
						JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }),
					);
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: other, source: other },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				const log = join(dataDir(), "offline-npm-bin", "calls.log");
				const calls = existsSync(log) ? readFileSync(log, "utf-8") : "";
				if (blocks) {
					assert.match(r.output, /Not modifying the plugin store/);
					assert.strictEqual(calls, "", calls);
				} else {
					assert.doesNotMatch(r.output, /Not modifying the plugin store/);
					// The command got past the guard and reached npm.
					assert.match(calls, /\S/, r.output);
				}
				assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
			},
		);
	}

	ltest(
		"store guard: any unregistered plugin blocks, even one the store manifest lists at a matching version",
		async () => {
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir(), "plugins", "node_modules", other), other);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
			assert.match(r.output, /c8ctl-plugin-other/);
			assert.match(r.output, /c8ctl unload plugin <name> --force/);
			assert.match(r.output, /pass --force/);
			assert.doesNotMatch(r.output, /Upgrading plugin/);
		},
	);

	for (const args of [
		["upgrade", "plugin", NAME],
		["downgrade", "plugin", NAME, "1.0.0"],
		["sync", "plugin"],
		["load", "plugin", NAME],
	]) {
		ltest(
			`store guard: ${args[0]} --force proceeds past unregistered plugins with a warning`,
			async () => {
				const other = "c8ctl-plugin-other";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				writePlugin(join(dataDir(), "plugins", "node_modules", other), other);
				writeStoreManifest({ [NAME]: "^1.0.0", [other]: "file:../other" });
				writeRegistry([{ name: NAME, source: NAME }]);
				const r = await run(dataDir(), ...args, "--force");
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
				assert.match(
					r.output,
					/unregistered plugin\(s\) c8ctl-plugin-other \(--force\)/,
				);
			},
		);
	}

	for (const [label, overrides] of [
		["a top-level override", { "c8ctl-plugin-other": "2.0.0" }],
		["a version-keyed override", { "c8ctl-plugin-other@^1": "2.0.0" }],
		["a nested override", { "some-parent": { "c8ctl-plugin-other": "2.0.0" } }],
		["a non-object overrides field", "broken"],
	] as const) {
		ltest(
			`store guard: an unregistered manifest-listed plugin with ${label} blocks`,
			async () => {
				const other = "c8ctl-plugin-other";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				writePlugin(join(dataDir(), "plugins", "node_modules", other), other);
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					JSON.stringify({
						dependencies: { [NAME]: "^1.0.0", [other]: "^1.0.0" },
						overrides,
					}),
				);
				writeRegistry([{ name: NAME, source: NAME }]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	for (const [label, manifest] of [
		[
			"listed with a file spec",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "file:../other",
				},
			},
		],
		[
			"listed only as an optional peer with a file spec",
			{
				dependencies: { [NAME]: "^1.0.0" },
				peerDependencies: { "c8ctl-plugin-other": "file:../other" },
				peerDependenciesMeta: { "c8ctl-plugin-other": { optional: true } },
			},
		],
		[
			"listed only as an optional peer with a matching range",
			{
				dependencies: { [NAME]: "^1.0.0" },
				peerDependencies: { "c8ctl-plugin-other": "^1.0.0" },
				peerDependenciesMeta: { "c8ctl-plugin-other": { optional: true } },
			},
		],
		[
			"listed at a range its installed version does not match",
			{
				dependencies: { [NAME]: "^1.0.0", "c8ctl-plugin-other": "^2.0.0" },
			},
		],
	] as const) {
		ltest(`store guard: an unregistered plugin ${label} blocks`, async () => {
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir(), "plugins", "node_modules", other), other);
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify(manifest),
			);
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	ltest(
		"store guard: load --from does not exempt an unregistered dependency of the plugin it replaces",
		async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const src = join(dataDir(), "src-plugin");
			writePlugin(src, NAME);
			const r = await run(
				dataDir(),
				"load",
				"plugin",
				"--from",
				`file://${src}`,
			);
			assert.match(r.output, /Not modifying the plugin store/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	ltest(
		"unload --force of an unregistered file-spec plugin drops its store manifest entry",
		async () => {
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir(), "plugins", "node_modules", other), other);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "file:../other" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "unload", "plugin", other, "--force");
			assert.ok(
				!existsSync(join(dataDir(), "plugins", "node_modules", other)),
				r.output,
			);
			const manifest = JSON.parse(
				readFileSync(join(dataDir(), "plugins", "package.json"), "utf-8"),
			);
			assert.deepStrictEqual(manifest.dependencies, { [NAME]: "^1.0.0" });
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", NAME)));
		},
	);

	ltest(
		"store guard: a dependency satisfied by a nested copy does not exempt the top-level plugin of that name",
		async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const parent = join(dataDir(), "plugins", "node_modules", NAME);
			writePlugin(parent, NAME, { [dep]: "^1.0.0" });
			writePlugin(join(parent, "node_modules", dep), dep);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
		},
	);

	for (const [label, otherSpec, peerOnly, exempt] of [
		["an optional peer edge", "^1.0.0", true, false],
		// npm replaces a parent its store spec rejects, and the new version
		// may drop the dependency: not exempt (a satisfied spec is).
		[
			"a parent installed at a version its store spec rejects",
			"^2.0.0",
			false,
			false,
		],
		[
			"a parent installed at a version its store spec accepts",
			"^1.0.0",
			false,
			true,
		],
		["a parent whose store spec is a dist-tag", "next", false, true],
	] as const) {
		ltest(
			`store guard: ${label} ${exempt ? "exempts" : "does not exempt"} the dependency`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const other = "c8ctl-plugin-other";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				const otherDir = join(dataDir(), "plugins", "node_modules", other);
				writePlugin(
					otherDir,
					other,
					peerOnly ? undefined : { [dep]: "^1.0.0" },
				);
				if (peerOnly) {
					const pj = join(otherDir, "package.json");
					writeFileSync(
						pj,
						JSON.stringify({
							...JSON.parse(readFileSync(pj, "utf-8")),
							peerDependencies: { [dep]: "^1.0.0" },
							peerDependenciesMeta: { [dep]: { optional: true } },
						}),
					);
				}
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({ [NAME]: "^1.0.0", [other]: otherSpec });
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: other, source: other },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				if (exempt)
					assert.doesNotMatch(r.output, /Not modifying the plugin store/);
				else assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	ltest(
		"store guard: a required peer edge exempts the dependency (npm installs it)",
		async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			const otherDir = join(dataDir(), "plugins", "node_modules", other);
			writePlugin(otherDir, other);
			const pj = join(otherDir, "package.json");
			writeFileSync(
				pj,
				JSON.stringify({
					...JSON.parse(readFileSync(pj, "utf-8")),
					peerDependencies: { [dep]: "^1.0.0" },
				}),
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
		},
	);

	for (const [label, registered] of [
		["a full-spec registration", `${NAME}@1.0.0`],
		["an alias registration", `${NAME}@npm:real-pkg@^1`],
	] as const) {
		ltest(
			`store guard: sync of ${label} does not exempt the reinstalled plugin's dependencies`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({ [NAME]: "^1.0.0" });
				// The plugin is not installed, so sync reinstalls it.
				writeRegistry([{ name: registered, source: registered }]);
				const r = await run(dataDir(), "sync", "plugins");
				assert.match(r.output, /Not modifying the plugin store/);
			},
		);

		ltest(
			`store guard: sync of an installed ${label.slice(label.indexOf(" ") + 1)} exempts its own dependencies (rebuild)`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({ [NAME]: "^1.0.0" });
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
					[dep]: "^1.0.0",
				});
				writeRegistry([{ name: registered, source: registered }]);
				const r = await run(dataDir(), "sync", "plugins");
				// The guard does not block the rebuild (a failed rebuild in this
				// sandbox falls through to the guarded fresh install).
				assert.match(r.output, /attempting rebuild/);
			},
		);
	}

	function writeStoreManifest(
		deps: Record<string, string>,
		optional?: Record<string, string>,
	) {
		writeFileSync(
			join(dataDir(), "plugins", "package.json"),
			JSON.stringify({
				dependencies: deps,
				...(optional ? { optionalDependencies: optional } : {}),
			}),
		);
	}

	for (const [label, depVersion, deps, optional, manifest, listed] of [
		[
			"a parent registered but not listed in the store manifest",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "^1.0.0" },
			undefined,
			false,
		],
		// npm keeps (or replaces) the dependency for its parent: it is never
		// pruned, whatever its version or spec.
		[
			"a prerelease outside the requested range",
			"1.1.0-beta.1",
			{ "c8ctl-plugin-hoisted-dep": "^1.0.0" },
			undefined,
			true,
		],
		// Fail safe: only a source positively classified as registry or
		// archive is known to be kept; anything else stays blocking.
		[
			"a registry source",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "^1.0.0" },
			undefined,
			true,
		],
		[
			"an archive source",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "1.0.0" },
			{ "c8ctl-plugin-hoisted-dep": "file:../dep-1.0.0.tgz" },
			true,
		],
		[
			"an archive source in a directory with spaces",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "1.0.0" },
			{ "c8ctl-plugin-hoisted-dep": "file:../plugin builds/dep-1.0.0.tgz" },
			true,
		],
		[
			"a .tar.zst archive source",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "1.0.0" },
			{ "c8ctl-plugin-hoisted-dep": "file:../dep-1.0.0.tar.zst" },
			true,
		],
		[
			"an ambiguous (directory) source",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "1.0.0" },
			{ "c8ctl-plugin-hoisted-dep": "file:../dep" },
			false,
			true,
		],
		[
			"an ambiguous (Git) source",
			"1.0.0",
			{ "c8ctl-plugin-hoisted-dep": "1.0.0" },
			{ "c8ctl-plugin-hoisted-dep": "github:org/dep" },
			false,
			true,
		],
	] as const) {
		ltest(
			`store guard: ${label} ${manifest ? "exempts" : "does not exempt"} the dependency`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const other = "c8ctl-plugin-other";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				const otherDir = join(dataDir(), "plugins", "node_modules", other);
				writePlugin(otherDir, other, deps);
				if (optional) {
					const pj = join(otherDir, "package.json");
					writeFileSync(
						pj,
						JSON.stringify({
							...JSON.parse(readFileSync(pj, "utf-8")),
							optionalDependencies: optional,
						}),
					);
				}
				const depDir = join(dataDir(), "plugins", "node_modules", dep);
				writePlugin(depDir, dep);
				const depPj = join(depDir, "package.json");
				writeFileSync(
					depPj,
					JSON.stringify({
						...JSON.parse(readFileSync(depPj, "utf-8")),
						version: depVersion,
					}),
				);
				if (manifest || listed)
					writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
				else writeStoreManifest({ [NAME]: "^1.0.0" });
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: other, source: other },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				if (manifest)
					assert.doesNotMatch(r.output, /Not modifying the plugin store/);
				else assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	// Each dependent's spec is classified on its own; the strictest
	// wins, whichever plugin the walk reaches first.
	for (const [label, first, second] of [
		["a tarball then a directory", "file:../dep-1.0.0.tgz", "file:../dep"],
		["a directory then a tarball", "file:../dep", "file:../dep-1.0.0.tgz"],
		["a registry range then a Git source", "^1.0.0", "github:org/dep"],
	] as const) {
		ltest(
			`store guard: a dependency declared as ${label} by different plugins does not exempt it`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const a = "c8ctl-plugin-a";
				const b = "c8ctl-plugin-b";
				const nm = join(dataDir(), "plugins", "node_modules");
				writePlugin(join(nm, NAME), NAME);
				writePlugin(join(nm, a), a, { [dep]: first });
				writePlugin(join(nm, b), b, { [dep]: second });
				writePlugin(join(nm, dep), dep);
				writeStoreManifest({ [NAME]: "^1.0.0", [a]: "^1.0.0", [b]: "^1.0.0" });
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: a, source: a },
					{ name: b, source: b },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				assert.match(r.output, /Not modifying the plugin store/);
				assert.match(
					r.output,
					new RegExp(`unregistered plugin\\(s\\)[^\\n]*${dep}`),
				);
			},
		);
	}

	for (const [label, range] of [
		["a version that does not satisfy the requested range", "^2.0.0"],
		["a non-semver (local) spec", "file:../dep"],
	] as const) {
		ltest(
			`store guard: a dependency resolved to ${label} does not exempt it`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const other = "c8ctl-plugin-other";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				writePlugin(join(dataDir(), "plugins", "node_modules", other), other, {
					[dep]: range,
				});
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: other, source: other },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	for (const args of [
		["upgrade", "plugin", NAME],
		["downgrade", "plugin", NAME, "0.9.0"],
		["unload", "plugin", NAME],
	]) {
		ltest(
			`store guard: ${args[0]} does not exempt dependencies of the plugin it may remove`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
					[dep]: "^1.0.0",
				});
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeRegistry([{ name: NAME, source: NAME }]);
				const r = await run(dataDir(), ...args);
				assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	for (const [label, manifest, exempt] of [
		[
			"a root whose devDependencies spec (npm's precedence) it does not satisfy",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "^1.0.0",
				},
				devDependencies: { "c8ctl-plugin-other": "^2.0.0" },
			},
			false,
		],
		[
			"a root whose devDependencies spec it satisfies over a failing dependencies spec",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "^2.0.0",
				},
				devDependencies: { "c8ctl-plugin-other": "^1.0.0" },
			},
			true,
		],
		[
			"a root with overrides (not modeled)",
			{
				dependencies: { [NAME]: "^1.0.0", "c8ctl-plugin-other": "^1.0.0" },
				overrides: { "c8ctl-plugin-hoisted-dep": "^2.0.0" },
			},
			false,
		],
		[
			"a root whose npm alias names another version",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "npm:c8ctl-plugin-other@^2.0.0",
				},
			},
			false,
		],
		[
			"a root whose npm alias the copy satisfies",
			{
				dependencies: {
					[NAME]: "^1.0.0",
					"c8ctl-plugin-other": "npm:c8ctl-plugin-other@^1.0.0",
				},
			},
			true,
		],
		[
			"a root listed only as an optional peer",
			{
				dependencies: { [NAME]: "^1.0.0" },
				peerDependencies: { "c8ctl-plugin-other": "^1.0.0" },
				peerDependenciesMeta: { "c8ctl-plugin-other": { optional: true } },
			},
			false,
		],
	] as const) {
		ltest(
			`store guard: ${label} ${exempt ? "exempts" : "does not exempt"} its dependency`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const other = "c8ctl-plugin-other";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				writePlugin(join(dataDir(), "plugins", "node_modules", other), other, {
					[dep]: "^1.0.0",
				});
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					JSON.stringify(manifest),
				);
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: other, source: other },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				if (exempt)
					assert.doesNotMatch(r.output, /Not modifying the plugin store/);
				else assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	ltest(
		"store guard: a dependency reached only through the mutation target is not exempt",
		async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir(), "plugins", "node_modules", other), other, {
				[NAME]: "^1.0.0",
			});
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.match(r.output, /Not modifying the plugin store/);
		},
	);

	ltest(
		"unload --force refuses to delete a dependency of a registered plugin (#1283)",
		async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /Not removing "c8ctl-plugin-hoisted-dep"/);
			assert.match(r.output, /c8ctl-plugin-limbo-adopt-test depends on it/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	ltest(
		"unload --force keeps a package a nested store package depends on (#1278)",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			const parent = join(dataDir(), "plugins", "node_modules", NAME);
			writePlugin(parent, NAME, { "qa-lib-c": "^2.0.0" });
			const nested = join(parent, "node_modules", "qa-lib-c");
			mkdirSync(nested, { recursive: true });
			writeFileSync(
				join(nested, "package.json"),
				JSON.stringify({
					name: "qa-lib-c",
					version: "2.0.0",
					dependencies: { [dep]: "^1.0.0" },
				}),
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /qa-lib-c depends on it/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	ltest(
		"unload --force keeps a package when a store manifest is missing",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			mkdirSync(join(dataDir(), "plugins", "node_modules", "no-manifest"), {
				recursive: true,
			});
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /manifest of no-manifest could not be read/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	ltest(
		"unload --force keeps a package a dot-named scoped package depends on",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			const scoped = join(
				dataDir(),
				"plugins",
				"node_modules",
				"@qa",
				".dotted",
			);
			mkdirSync(scoped, { recursive: true });
			writeFileSync(
				join(scoped, "package.json"),
				JSON.stringify({ name: "@qa/.dotted", dependencies: { [dep]: "^1" } }),
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.notStrictEqual(r.status, 0, r.output);
			assert.match(r.output, /@qa\/\.dotted depends on it/);
		},
	);

	ltest(
		"unload --force keeps a package whose only dependent has a nested copy (subpaths may still resolve to it)",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			const parent = join(dataDir(), "plugins", "node_modules", NAME);
			writePlugin(parent, NAME, { [dep]: "^2.0.0" });
			writePlugin(join(parent, "node_modules", dep), dep);
			writeFileSync(join(parent, "node_modules", dep, "index.js"), "");
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.match(r.output, /depends on it/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	ltest(
		"unload --force keeps a package whose nested copy has no entry point",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			const parent = join(dataDir(), "plugins", "node_modules", NAME);
			writePlugin(parent, NAME, { [dep]: "^1.0.0" });
			// require() falls back to the top-level copy past this one.
			const nested = join(parent, "node_modules", dep);
			mkdirSync(nested, { recursive: true });
			writeFileSync(
				join(nested, "package.json"),
				JSON.stringify({ name: dep, version: "1.0.0" }),
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.match(r.output, /depends on it/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	ltest(
		"unload --force keeps a package whose nested copy has only a c8ctl-plugin entry",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			const parent = join(dataDir(), "plugins", "node_modules", NAME);
			writePlugin(parent, NAME, { [dep]: "^1.0.0" });
			// require() does not load c8ctl-plugin.js: it falls back past this copy.
			writePlugin(join(parent, "node_modules", dep), dep);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeFileSync(
				join(dataDir(), "plugins", "node_modules", dep, "index.js"),
				"",
			);
			const r = await run(dataDir(), "unload", "plugin", dep, "--force");
			assert.match(r.output, /depends on it/);
			assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", dep)));
		},
	);

	for (const [label, deps, optional, exempt] of [
		[
			"an optionalDependencies range the copy fails overrides dependencies",
			{ "c8ctl-plugin-shared": "^1.0.0" },
			{ "c8ctl-plugin-shared": "^2.0.0" },
			false,
		],
		[
			"an optionalDependencies range the copy satisfies overrides dependencies",
			{ "c8ctl-plugin-shared": "^2.0.0" },
			{ "c8ctl-plugin-shared": "^1.0.0" },
			true,
		],
	] as const) {
		ltest(`store guard: ${label}`, async () => {
			const shared = "c8ctl-plugin-shared";
			const dep = "c8ctl-plugin-hoisted-dep";
			const other = "c8ctl-plugin-other";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir(), "plugins", "node_modules", other), other);
			const otherPj = join(
				dataDir(),
				"plugins",
				"node_modules",
				other,
				"package.json",
			);
			writeFileSync(
				otherPj,
				JSON.stringify({
					...JSON.parse(readFileSync(otherPj, "utf-8")),
					dependencies: deps,
					optionalDependencies: optional,
				}),
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", shared), shared, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
			writeRegistry([
				{ name: NAME, source: NAME },
				{ name: other, source: other },
			]);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			if (exempt)
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			else assert.match(r.output, /Not modifying the plugin store/);
		});
	}

	for (const order of ["rejecting first", "accepting first"]) {
		ltest(
			`store guard: a copy one registered plugin accepts exempts its dependencies (${order})`,
			async () => {
				const shared = "c8ctl-plugin-shared";
				const dep = "c8ctl-plugin-hoisted-dep";
				// Registered plugins are visited in directory order: a-… before b-….
				const [first, second] =
					order === "rejecting first"
						? ["c8ctl-plugin-a-rejects", "c8ctl-plugin-b-accepts"]
						: ["c8ctl-plugin-a-accepts", "c8ctl-plugin-b-rejects"];
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
				for (const name of [first, second])
					writePlugin(join(dataDir(), "plugins", "node_modules", name), name, {
						[shared]: name.endsWith("rejects") ? "^2.0.0" : "^1.0.0",
					});
				writePlugin(
					join(dataDir(), "plugins", "node_modules", shared),
					shared,
					{
						[dep]: "^1.0.0",
					},
				);
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({
					[NAME]: "^1.0.0",
					[first]: "^1.0.0",
					[second]: "^1.0.0",
				});
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: first, source: first },
					{ name: second, source: second },
				]);
				const r = await run(dataDir(), "upgrade", "plugin", NAME);
				assert.doesNotMatch(r.output, /Not modifying the plugin store/);
			},
		);
	}

	ltest(
		"store guard: load of a scoped versioned .tgz registry name keeps a registered plugin's dependency exempt",
		async () => {
			const dep = "c8ctl-plugin-hoisted-dep";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
				[dep]: "^1.0.0",
			});
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "load", "plugin", "@scope/pkg-1.2.3.tgz");
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
		},
	);

	for (const [label, args] of [
		[
			"load --from a source without a package name",
			["--from", "https://example.invalid/plugin.tgz"],
		],
		["load of a bare archive filename", ["pkg-1.2.3.tgz"]],
		["load of a positional path source", ["./plugin builds/qa.tgz"]],
	] as const) {
		ltest(
			`store guard: ${label} does not exempt a dependency only the plugin it may replace needs`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME, {
					[dep]: "^1.0.0",
				});
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({ [NAME]: "^1.0.0" });
				writeRegistry([{ name: NAME, source: NAME }]);
				const r = await run(dataDir(), "load", "plugin", ...args);
				assert.match(r.output, /Not modifying the plugin store/);
			},
		);

		ltest(
			`store guard: ${label} exempts no dependency, even one two registered plugins need (it may replace an intermediate)`,
			async () => {
				const dep = "c8ctl-plugin-hoisted-dep";
				const other = "c8ctl-plugin-other";
				for (const name of [NAME, other]) {
					writePlugin(join(dataDir(), "plugins", "node_modules", name), name, {
						[dep]: "^1.0.0",
					});
				}
				writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
				writeStoreManifest({ [NAME]: "^1.0.0", [other]: "^1.0.0" });
				writeRegistry([
					{ name: NAME, source: NAME },
					{ name: other, source: other },
				]);
				const r = await run(dataDir(), "load", "plugin", ...args);
				assert.match(r.output, /Not modifying the plugin store/);
			},
		);
	}

	ltest(
		"store guard: a bare archive filename does not exempt a limbo plugin of that name",
		async () => {
			const stray = "pkg-1.2.3.tgz";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir(), "plugins", "node_modules", stray), stray);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "load", "plugin", "pkg-1.2.3.tgz");
			assert.match(r.output, /Not modifying the plugin store/);
		},
	);

	ltest(
		"store guard: load of a source without a package name still blocks on a plugin npm would prune",
		async () => {
			const stray = "c8ctl-plugin-stray";
			writePlugin(join(dataDir(), "plugins", "node_modules", NAME), NAME);
			writePlugin(join(dataDir(), "plugins", "node_modules", stray), stray);
			writeStoreManifest({ [NAME]: "^1.0.0" });
			writeRegistry([{ name: NAME, source: NAME }]);
			const r = await run(dataDir(), "load", "plugin", "pkg-1.2.3.tgz");
			assert.match(r.output, /Not modifying the plugin store/);
		},
	);

	ltest(
		"store guard: a dependency reached through a nested package of a registered plugin does not block",
		async () => {
			const dep = "c8ctl-plugin-qa-b";
			const parent = join(dataDir(), "plugins", "node_modules", NAME);
			writePlugin(parent, NAME, { "qa-lib-c": "^2.0.0" });
			const nested = join(parent, "node_modules", "qa-lib-c");
			mkdirSync(nested, { recursive: true });
			writeFileSync(
				join(nested, "package.json"),
				JSON.stringify({
					name: "qa-lib-c",
					version: "2.0.0",
					dependencies: { [dep]: "^1.0.0" },
				}),
			);
			writePlugin(join(dataDir(), "plugins", "node_modules", dep), dep);
			writeStoreManifest({ [NAME]: "file:../a.tgz" });
			writeRegistry([{ name: NAME, source: "file:///a.tgz" }]);
			const r = await run(dataDir(), "sync", "plugins");
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
		},
	);

	// Each omission setting on its own, and all together: `--omit=optional`
	// alone is the path a user's npmrc most often sets. The unit matrix runs
	// this on Windows with the newest Node (and its bundled npm), where npm
	// prints config deprecation warnings; they must never fail the command.
	for (const [label, omitEnv] of [
		["npm_config_omit=optional", { npm_config_omit: "optional" }],
		["npm_config_omit=dev", { npm_config_omit: "dev" }],
		["npm_config_production=true", { npm_config_production: "true" }],
		["NODE_ENV=production", { NODE_ENV: "production" }],
		[
			"omit=dev,optional with production config",
			{
				npm_config_omit: "dev,optional",
				npm_config_production: "true",
				NODE_ENV: "production",
			},
		],
	] as const) {
		ltest(`npm config ${label} never prunes existing plugins`, async () => {
			const keepDev = "c8ctl-plugin-keep-dev";
			const keepOpt = "c8ctl-plugin-keep-opt";
			writePlugin(join(dataDir(), "src-dev"), keepDev);
			writePlugin(join(dataDir(), "src-opt"), keepOpt);
			const pluginsDir = join(dataDir(), "plugins");
			rmSync(join(pluginsDir, "node_modules"), {
				recursive: true,
				force: true,
			});
			const victim = join(dataDir(), "src-victim");
			writePlugin(victim, NAME);
			writeFileSync(
				join(pluginsDir, "package.json"),
				JSON.stringify({
					dependencies: { [NAME]: "file:../src-victim" },
					devDependencies: { [keepDev]: "file:../src-dev" },
					optionalDependencies: { [keepOpt]: "file:../src-opt" },
				}),
			);
			const inv = buildNpmInvocation({
				args: ["install", "--prefix", pluginsDir],
			});
			// On Windows (shell: true) pass one pre-built command line with no
			// argument array, as npm-exec.ts does, to avoid DEP0190.
			const setup = await spawnAsync(
				inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
				inv.shell ? [] : inv.args,
				{
					shell: inv.shell,
					...(inv.cwd ? { cwd: inv.cwd } : {}),
					env: {
						...process.env,
						npm_config_offline: "true",
						npm_config_update_notifier: "false",
						npm_config_audit: "false",
						npm_config_fund: "false",
					},
				},
			);
			assert.strictEqual(setup.status, 0, `${setup.stdout}${setup.stderr}`);
			for (const kept of [keepDev, keepOpt, NAME]) {
				assert.ok(
					existsSync(join(pluginsDir, "node_modules", kept)),
					`setup must install ${kept}: ${setup.stdout}${setup.stderr}`,
				);
			}
			writeRegistry([
				{ name: NAME, source: "file:../src-victim" },
				{ name: keepDev, source: "file:../src-dev" },
				{ name: keepOpt, source: "file:../src-opt" },
			]);
			const r = await runWithEnv(dataDir(), omitEnv, "unload", "plugin", NAME);
			assert.strictEqual(r.status, 0, r.output);
			assert.doesNotMatch(r.output, /npm (ERR!|error)/i, r.output);
			for (const kept of [keepDev, keepOpt]) {
				assert.ok(
					existsSync(join(pluginsDir, "node_modules", kept)),
					`${kept} must stay installed: ${r.output}`,
				);
			}
			assert.ok(!existsSync(join(pluginsDir, "node_modules", NAME)), r.output);
			const manifest: { optionalDependencies?: Record<string, string> } =
				JSON.parse(readFileSync(join(pluginsDir, "package.json"), "utf-8"));
			assert.ok(
				manifest.optionalDependencies?.[keepOpt],
				`the store manifest must keep ${keepOpt}: ${JSON.stringify(manifest)}`,
			);
		});
	}

	/** Run the real npm offline (packing and installing `file:` sources). */
	async function realNpm(args: string[]) {
		const inv = buildNpmInvocation({ args });
		const r = await spawnAsync(
			inv.shell ? [inv.command, ...inv.args].join(" ") : inv.command,
			inv.shell ? [] : inv.args,
			{
				shell: inv.shell,
				...(inv.cwd ? { cwd: inv.cwd } : {}),
				env: {
					...process.env,
					npm_config_offline: "true",
					npm_config_update_notifier: "false",
					npm_config_audit: "false",
					npm_config_fund: "false",
				},
			},
		);
		assert.strictEqual(r.status, 0, `${r.stdout}${r.stderr}`);
		return r;
	}

	/**
	 * A registered tarball plugin `qa-a` depends on `qa-b`, which is in
	 * the store but unregistered (limbo). A plugin loaded from a directory is a
	 * symlink: npm installs none of its dependencies into the store, so its
	 * listing `qa-b` must not exempt `qa-b` from the store guard.
	 */
	async function setUpLinkedDependentStore() {
		const pluginsDir = join(dataDir(), "plugins");
		rmSync(pluginsDir, { recursive: true, force: true });
		mkdirSync(pluginsDir, { recursive: true });
		const packDir = join(dataDir(), "packs");
		mkdirSync(packDir, { recursive: true });
		const srcB = join(dataDir(), "src-b");
		writePlugin(srcB, "qa-b");
		writeFileSync(join(srcB, "index.js"), "export const b = 'from-qa-b';\n");
		const bManifest = JSON.parse(
			readFileSync(join(srcB, "package.json"), "utf-8"),
		);
		writeFileSync(
			join(srcB, "package.json"),
			JSON.stringify({ ...bManifest, main: "index.js" }),
		);
		await realNpm(["pack", srcB, "--pack-destination", packDir]);
		const bTgz = join(packDir, "qa-b-1.0.0.tgz");
		const srcA = join(dataDir(), "src-a");
		writePlugin(srcA, "qa-a", { "qa-b": `file:${bTgz}` });
		writeFileSync(
			join(srcA, "c8ctl-plugin.js"),
			"import { b } from 'qa-b';\nexport const commands = {};\nexport const dep = b;\n",
		);
		await realNpm(["pack", srcA, "--pack-destination", packDir]);
		const aTgz = join(packDir, "qa-a-1.0.0.tgz");
		const srcL = join(dataDir(), "src-l");
		writePlugin(srcL, "qa-l", { "qa-b": "^1.0.0" });
		const qaA = join(pluginsDir, "node_modules", "qa-a", "c8ctl-plugin.js");
		const resolvesDependency = async () => {
			const r = await spawnAsync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`const m = await import(${JSON.stringify(pathToFileURL(qaA).href)}); console.log(m.dep);`,
				],
				{ env: process.env },
			);
			return r.status === 0 && r.stdout.includes("from-qa-b");
		};
		return { pluginsDir, aTgz, srcL, resolvesDependency };
	}

	/**
	 * A stub `npm` whose dry run reports removing `depPath` and whose every
	 * other call fails, so a store-guard refusal does not depend on the
	 * platform's real npm resolution.
	 */
	function removingDryRunNpmEnv(depPath: string) {
		const binDir = join(dataDir(), "removing-npm-bin");
		mkdirSync(binDir, { recursive: true });
		const reportFile = join(binDir, "dry-run.json");
		writeFileSync(
			reportFile,
			JSON.stringify({
				add: [],
				remove: [{ name: "qa-b", version: "1.0.0", path: depPath }],
				change: [],
			}),
		);
		const log = join(binDir, "calls.log");
		if (process.platform === "win32") {
			writeFileSync(
				join(binDir, "npm.cmd"),
				[
					"@echo off",
					'echo %*>>"%~dp0calls.log"',
					'echo %* | findstr /c:"--dry-run" >nul && (',
					'  type "%~dp0dry-run.json"',
					"  exit /b 0",
					")",
					"echo npm error code ENOTCACHED: npm %* 1>&2",
					"exit /b 1",
					"",
				].join("\r\n"),
			);
		} else {
			const stub = join(binDir, "npm");
			writeFileSync(
				stub,
				[
					"#!/bin/sh",
					`printf '%s\\n' "$*" >> '${log}'`,
					'case " $* " in',
					`  *" --dry-run "*) cat '${reportFile}'; exit 0 ;;`,
					"esac",
					'echo "npm error code ENOTCACHED: npm $*" >&2',
					"exit 1",
					"",
				].join("\n"),
			);
			chmodSync(stub, 0o755);
		}
		return {
			env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
			log,
		};
	}

	ltest(
		"store guard: a directory-loaded plugin's dependency on a limbo plugin does not exempt it",
		async () => {
			const { pluginsDir, aTgz, srcL, resolvesDependency } =
				await setUpLinkedDependentStore();
			const load = await runWithEnv(
				dataDir(),
				{},
				"load",
				"plugin",
				"--from",
				pathToFileURL(aTgz).href,
			);
			assert.strictEqual(load.status, 0, load.output);
			assert.ok(await resolvesDependency(), "qa-a must resolve qa-b");
			// qa-b is now limbo and only qa-a needs it. Whether a no-force load of
			// qa-l is refused depends on npm's dry run, so the no-force load runs
			// against a stub npm whose dry run deterministically removes qa-b.
			const { env: stubEnv, log } = removingDryRunNpmEnv(
				join(pluginsDir, "node_modules", "qa-b"),
			);
			const refused = await runWithEnv(
				dataDir(),
				stubEnv,
				"load",
				"plugin",
				"--from",
				pathToFileURL(srcL).href,
			);
			assert.notStrictEqual(refused.status, 0, refused.output);
			assert.match(refused.output, /Not modifying the plugin store/);
			assert.match(refused.output, /qa-b/);
			assert.ok(!existsSync(join(pluginsDir, "node_modules", "qa-l")));
			assert.ok(existsSync(join(pluginsDir, "node_modules", "qa-b")));
			// A refused plan runs no real install or uninstall after the dry run
			// (read-only calls such as `npm list` may still happen).
			// The stub must have been asked for the removal plan, else the refusal
			// could come from an unknown plan rather than the stubbed removal.
			assert.ok(existsSync(log), "the stub npm was never invoked");
			const calls = readFileSync(log, "utf-8")
				.split(/\r?\n/)
				.filter((l) => l.trim() !== "")
				// On Windows the npm invocation quotes every argument.
				.map((l) => l.replace(/"/g, "").trim());
			assert.ok(
				calls.some((c) => /^(install|i)\b/.test(c) && /--dry-run/.test(c)),
				`no install --dry-run call: ${calls.join(" | ")}`,
			);
			for (const call of calls)
				if (/^(install|uninstall|i|rm|link)\b/.test(call))
					assert.match(call, /--dry-run/, call);
			assert.ok(await resolvesDependency(), "qa-a must still resolve qa-b");
			const linked = await runWithEnv(
				dataDir(),
				{},
				"load",
				"plugin",
				"--from",
				pathToFileURL(srcL).href,
				"--force",
			);
			assert.strictEqual(linked.status, 0, linked.output);
			assert.ok(
				lstatSync(join(pluginsDir, "node_modules", "qa-l")).isSymbolicLink(),
			);
			assert.ok(await resolvesDependency(), "qa-a must still resolve qa-b");
			// Unloading qa-a would leave qa-b needed only by the linked qa-l,
			// which npm does not keep it for: the guard stays closed.
			const unload = await runWithEnv(
				dataDir(),
				{},
				"unload",
				"plugin",
				"qa-a",
			);
			assert.notStrictEqual(unload.status, 0, unload.output);
			assert.match(unload.output, /Not modifying the plugin store/);
			assert.match(unload.output, /unregistered plugin\(s\) qa-b/);
			assert.ok(existsSync(join(pluginsDir, "node_modules", "qa-b")));
			assert.ok(await resolvesDependency(), "qa-a must still resolve qa-b");
		},
	);

	for (const [label, spec] of [
		["a bare .tzst name", "qa-a.tzst"],
		["a bare .tar.zst name", "qa-a.tar.zst"],
	] as const) {
		ltest(
			`store guard: ${label}, a file to some npm versions, names no package and does not exempt a registered plugin's dependency`,
			async () => {
				const { aTgz, resolvesDependency } = await setUpLinkedDependentStore();
				const load = await runWithEnv(
					dataDir(),
					{},
					"load",
					"plugin",
					"--from",
					pathToFileURL(aTgz).href,
				);
				assert.strictEqual(load.status, 0, load.output);
				const r = await run(dataDir(), "load", "plugin", spec);
				assert.match(r.output, /Not modifying the plugin store/);
				assert.ok(await resolvesDependency(), "qa-a must still resolve qa-b");
			},
		);
	}

	for (const [label, source] of [
		["a directory path", (d: string) => join(d, "src-l")],
		["a tarball path", (d: string) => join(d, "packs", "qa-a-1.0.0.tgz")],
		["a Git shorthand", () => "github:org/repo"],
		["an SCP-style Git URL", () => "git@github.com:org/repo.git"],
	] as const) {
		ltest(
			`store guard: a positional source naming no package (${label}) does not exempt the dependency of the only plugin it may replace`,
			async () => {
				const { aTgz, resolvesDependency } = await setUpLinkedDependentStore();
				const load = await runWithEnv(
					dataDir(),
					{},
					"load",
					"plugin",
					"--from",
					pathToFileURL(aTgz).href,
				);
				assert.strictEqual(load.status, 0, load.output);
				const r = await run(dataDir(), "load", "plugin", source(dataDir()));
				// The source may be a new qa-a without qa-b, so npm could prune it.
				assert.match(r.output, /Not modifying the plugin store/);
				assert.ok(await resolvesDependency(), "qa-a must still resolve qa-b");
			},
		);
	}

	ltest(
		"store guard: an SCP-style Git source does not exempt an unregistered plugin named like its user",
		async () => {
			await setUpLinkedDependentStore();
			writePlugin(join(dataDir(), "plugins", "node_modules", "git"), "git");
			const r = await run(
				dataDir(),
				"load",
				"plugin",
				"git@github.com:org/repo.git",
			);
			assert.match(r.output, /Not modifying the plugin store/);
			assert.match(r.output, /unregistered plugin\(s\)[^\n]*\bgit\b/);
		},
	);

	ltest("list plugins marks a limbo plugin", async () => {
		const r = await run(dataDir(), "list", "plugins");
		assert.match(r.output, /Not in registry \(limbo\)/);
		assert.ok(r.output.includes(NAME));
	});

	ltest(
		"upgrade plugin adopts a limbo plugin instead of failing as not registered",
		async () => {
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.ok(!r.output.includes("is not registered"), r.output);
			assert.match(r.output, /Adopted unregistered plugin/);
			assert.deepStrictEqual(registeredNames(dataDir()), [`${NAME}=${NAME}`]);
		},
	);

	ltest("downgrade plugin adopts a limbo plugin", async () => {
		const r = await run(dataDir(), "downgrade", "plugin", NAME, "0.9.0");
		assert.ok(!r.output.includes("is not registered"), r.output);
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.strictEqual(registeredNames(dataDir()).length, 1);
		assert.ok(registeredNames(dataDir())[0].startsWith(`${NAME}=`));
	});

	ltest("sync plugins adopts a limbo plugin", async () => {
		const r = await run(dataDir(), "sync", "plugins");
		assert.ok(!r.output.includes("No plugins registered"), r.output);
		assert.match(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir()), [`${NAME}=${NAME}`]);
	});

	for (const spec of [
		"file:../c8ctl-plugin-limbo-adopt-test-1.0.0.tgz",
		"file:/tmp/local-checkout",
		"git+https://github.com/example/plugin.git",
		"github:example/plugin",
		"https://example.com/plugin.tgz",
		".",
		"..",
		".local-plugin",
		"local-plugin.tar.zst",
		"local-plugin.tzst",
	]) {
		for (const [verb, extra] of [
			["upgrade", []],
			["downgrade", ["0.9.0"]],
			["sync", []],
		] as const) {
			ltest(
				`${verb} does not adopt a limbo plugin installed from ${spec}`,
				async () => {
					writeFileSync(
						join(dataDir(), "plugins", "package.json"),
						JSON.stringify({ dependencies: { [NAME]: spec } }),
					);
					const args =
						verb === "sync"
							? ["sync", "plugins"]
							: [verb, "plugin", NAME, ...extra];
					const r = await run(dataDir(), ...args);
					assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
					assert.match(r.output, /non-registry source/);
					assert.doesNotMatch(r.output, /Upgrading plugin|Downgrading plugin/);
					assert.deepStrictEqual(registeredNames(dataDir()), []);
					assert.ok(
						existsSync(join(dataDir(), "plugins", "node_modules", NAME)),
						"the plugin must stay installed",
					);
				},
			);
		}
	}

	ltest(
		"a local spec in devDependencies wins over a registry range in dependencies",
		async () => {
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify({
					dependencies: { [NAME]: "^1.0.0" },
					devDependencies: { [NAME]: "file:../local-plugin" },
				}),
			);
			const r = await run(dataDir(), "upgrade", "plugin", NAME);
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			assert.match(r.output, /non-registry source/);
			assert.deepStrictEqual(registeredNames(dataDir()), []);
		},
	);

	for (const spec of [
		"^1.0.0",
		"1.0.0+build.1",
		"^1.0.0+build.1",
		">=1.0.0\t<2.0.0",
		">=1.0.0\n<2.0.0",
		"next!",
		"canary(1)",
	]) {
		ltest(
			`a limbo plugin installed from registry spec ${spec} is adopted`,
			async () => {
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					JSON.stringify({ dependencies: { [NAME]: spec } }),
				);
				const r = await run(dataDir(), "sync", "plugins");
				assert.match(r.output, /Adopted unregistered plugin/);
				assert.deepStrictEqual(registeredNames(dataDir()), [`${NAME}=${NAME}`]);
			},
		);
	}

	ltest(
		"optionalDependencies overrides dependencies when checking the source",
		async () => {
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify({
					dependencies: { [NAME]: "^1.0.0" },
					optionalDependencies: { [NAME]: "file:/tmp/local-checkout" },
				}),
			);
			const r = await run(dataDir(), "sync", "plugins");
			assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			assert.match(r.output, /non-registry source/);
			assert.deepStrictEqual(registeredNames(dataDir()), []);
		},
	);

	ltest("peerDependencies non-registry spec is not adopted", async () => {
		writeFileSync(
			join(dataDir(), "plugins", "package.json"),
			JSON.stringify({
				peerDependencies: { [NAME]: "file:/tmp/local-checkout" },
			}),
		);
		const r = await run(dataDir(), "sync", "plugins");
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.match(r.output, /non-registry source/);
		assert.deepStrictEqual(registeredNames(dataDir()), []);
	});

	ltest(
		"the non-registry warning does not print the spec (may hold credentials)",
		async () => {
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify({
					dependencies: { [NAME]: "git+https://user:s3cret@host/p.git" },
				}),
			);
			const r = await run(dataDir(), "sync", "plugins");
			assert.match(r.output, /non-registry source/);
			assert.doesNotMatch(r.output, /s3cret/);
		},
	);

	for (const verb of ["upgrade", "sync"] as const) {
		ltest(
			`${verb} honors a BOM-prefixed store manifest when checking the source`,
			async () => {
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					`\uFEFF${JSON.stringify({ dependencies: { [NAME]: "file:/tmp/local-checkout" } })}`,
				);
				const args =
					verb === "sync" ? ["sync", "plugins"] : [verb, "plugin", NAME];
				const r = await run(dataDir(), ...args);
				assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
				assert.match(r.output, /non-registry source/);
				assert.deepStrictEqual(registeredNames(dataDir()), []);
			},
		);
	}

	ltest("upgrade plugin still fails for a plugin that is nowhere", async () => {
		const r = await run(
			dataDir(),
			"upgrade",
			"plugin",
			"c8ctl-plugin-nowhere-xyz",
		);
		assert.notStrictEqual(r.status, 0);
		assert.match(r.output, /is not registered/);
	});

	for (const [label, verb, extra] of [
		["upgrade", "upgrade", []],
		["downgrade", "downgrade", ["0.9.0"]],
	] as const) {
		ltest(
			`${label} plugin does not adopt a non-plugin package in the store`,
			async () => {
				const dep = join(
					dataDir(),
					"plugins",
					"node_modules",
					"some-transitive-dep",
				);
				mkdirSync(dep, { recursive: true });
				writeFileSync(
					join(dep, "package.json"),
					JSON.stringify({ name: "some-transitive-dep", version: "1.0.0" }),
				);
				const r = await run(
					dataDir(),
					verb,
					"plugin",
					"some-transitive-dep",
					...extra,
				);
				assert.notStrictEqual(r.status, 0);
				assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
				assert.deepStrictEqual(registeredNames(dataDir()), []);
			},
		);
	}

	const unknownSources: Array<[string, () => void]> = [
		["a missing", () => rmSync(join(dataDir(), "plugins", "package.json"))],
		[
			"a malformed",
			() =>
				writeFileSync(join(dataDir(), "plugins", "package.json"), "{ not json"),
		],
		[
			"a non-object",
			() => writeFileSync(join(dataDir(), "plugins", "package.json"), "[]"),
		],
		[
			"an unreadable",
			() => {
				const manifest = join(dataDir(), "plugins", "package.json");
				rmSync(manifest);
				// A directory in its place: reading it fails (EISDIR) on every platform.
				mkdirSync(manifest);
			},
		],
		[
			"a manifest not listing the plugin, i.e. an unknown-source",
			() =>
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					JSON.stringify({ dependencies: { other: "^1.0.0" } }),
				),
		],
	];
	for (const [label, setup] of unknownSources) {
		for (const [verb, extra] of [
			["upgrade", []],
			["downgrade", ["0.9.0"]],
			["sync", []],
		] as const) {
			ltest(
				`${verb} does not adopt a limbo plugin with ${label} store manifest`,
				async () => {
					setup();
					const args =
						verb === "sync"
							? ["sync", "plugins"]
							: [verb, "plugin", NAME, ...extra];
					const r = await run(dataDir(), ...args);
					assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
					assert.match(r.output, /install source is unknown/);
					assert.ok(r.output.includes(NAME), "the warning names the plugin");
					assert.ok(
						r.output.includes(join(dataDir(), "plugins", "package.json")),
						"the warning names the manifest path",
					);
					// Never fetched from npm: no upgrade/downgrade/install is attempted.
					assert.doesNotMatch(
						r.output,
						/Upgrading plugin|Downgrading plugin|npm install|Installing/,
					);
					assert.deepStrictEqual(registeredNames(dataDir()), []);
					assert.ok(
						existsSync(join(dataDir(), "plugins", "node_modules", NAME)),
						"the plugin must stay installed",
					);
				},
			);
		}
	}

	for (const [verb, extra] of [
		["sync", []],
		["upgrade", ["other-registered-plugin"]],
		["downgrade", ["other-registered-plugin", "0.9.0"]],
	] as const) {
		ltest(
			`${verb} does not modify the store while an unknown-source plugin could be pruned`,
			async () => {
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					JSON.stringify({ dependencies: {} }),
				);
				writeRegistry([
					{
						name: "other-registered-plugin",
						source: "other-registered-plugin",
					},
				]);
				const args =
					verb === "sync" ? ["sync", "plugins"] : [verb, "plugin", ...extra];
				const r = await run(dataDir(), ...args);
				assert.notStrictEqual(r.status, 0);
				assert.match(r.output, /Not modifying the plugin store/);
				assert.doesNotMatch(
					r.output,
					/Upgrading plugin|Downgrading plugin|not found, installing/,
				);
				assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", NAME)));
			},
		);
	}

	for (const args of [
		["load", "plugin", "another-plugin"],
		["load", "plugin", "--from", "file:///nonexistent/another-plugin"],
		["unload", "plugin", "other-registered-plugin"],
	]) {
		ltest(
			`${args.join(" ")} does not modify the store while an unknown-source plugin could be pruned`,
			async () => {
				writeFileSync(
					join(dataDir(), "plugins", "package.json"),
					JSON.stringify({ dependencies: {} }),
				);
				writeRegistry([
					{
						name: "other-registered-plugin",
						source: "other-registered-plugin",
					},
				]);
				const r = await run(dataDir(), ...args);
				assert.notStrictEqual(r.status, 0);
				assert.match(r.output, /Not modifying the plugin store/);
				assert.doesNotMatch(r.output, /Loading plugin|Unloading plugin/);
				assert.ok(existsSync(join(dataDir(), "plugins", "node_modules", NAME)));
			},
		);
	}

	ltest(
		"unload --force of the unknown-source plugin itself is allowed",
		async () => {
			const r = await run(dataDir(), "unload", "plugin", NAME, "--force");
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
		},
	);

	ltest(
		"load plugin with the npm alias spec of the unknown-source plugin is not blocked by it",
		async () => {
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify({ dependencies: {} }),
			);
			const r = await run(
				dataDir(),
				"load",
				"plugin",
				`${NAME}@npm:real-pkg@1.0.0`,
			);
			assert.doesNotMatch(r.output, /Not modifying the plugin store/);
		},
	);

	ltest(
		"two unknown-source plugins can each be force-removed without pruning the other",
		async () => {
			writeFileSync(
				join(dataDir(), "plugins", "package.json"),
				JSON.stringify({ dependencies: {} }),
			);
			const other = "c8ctl-plugin-other-limbo";
			const otherDir = join(dataDir(), "plugins", "node_modules", other);
			mkdirSync(otherDir, { recursive: true });
			writeFileSync(
				join(otherDir, "c8ctl-plugin.js"),
				"export const commands = {};\n",
			);
			writeFileSync(
				join(otherDir, "package.json"),
				JSON.stringify({
					name: other,
					version: "1.0.0",
					type: "module",
					keywords: ["c8ctl-plugin"],
				}),
			);
			const r = await run(dataDir(), "unload", "plugin", NAME, "--force");
			assert.strictEqual(r.status, 0, r.output);
			assert.doesNotMatch(
				r.output,
				/Not modifying the plugin store|npm uninstall failed/,
			);
			assert.ok(!existsSync(join(dataDir(), "plugins", "node_modules", NAME)));
			assert.ok(
				existsSync(otherDir),
				"the other unknown-source plugin must survive",
			);
			const r2 = await run(dataDir(), "unload", "plugin", other, "--force");
			assert.strictEqual(r2.status, 0, r2.output);
			assert.ok(!existsSync(otherDir));
			// The stub cannot prune like real npm, so prove npm uninstall was
			// never invoked (a regression to it would prune the other plugin).
			const log = join(dataDir(), "offline-npm-bin", "calls.log");
			const calls = existsSync(log) ? readFileSync(log, "utf-8") : "";
			assert.doesNotMatch(
				calls,
				/^\s*"?(uninstall|remove|rm|un|r)"?(\s|$)/m,
				calls,
			);
		},
	);

	ltest(
		"a manifest without the plugin keyword is neither adopted nor loaded",
		async () => {
			const name = "c8ctl-plugin-no-keyword";
			const dir = join(dataDir(), "plugins", "node_modules", name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "c8ctl-plugin.js"),
				"console.log('NOKW-LOADED');\nexport const commands = { 'nokw-cmd': async () => {} };\n",
			);
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({
					name,
					version: "1.0.0",
					type: "module",
					keywords: [],
				}),
			);
			writeRegistry([{ name: NAME, source: NAME }]);

			const sync = await run(dataDir(), "sync", "plugins");
			assert.doesNotMatch(sync.output, /Adopted unregistered plugin/);
			assert.doesNotMatch(sync.output, /NOKW-LOADED/);
			for (const [verb, extra] of [
				["upgrade", []],
				["downgrade", ["0.9.0"]],
			] as const) {
				const r = await run(dataDir(), verb, "plugin", name, ...extra);
				assert.notStrictEqual(r.status, 0, r.output);
				assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
			}
			assert.ok(
				registeredNames(dataDir()).every((entry) => !entry.startsWith(name)),
				registeredNames(dataDir()).join(","),
			);

			const list = await run(dataDir(), "list", "plugins");
			assert.ok(!list.output.includes(name), list.output);
			assert.doesNotMatch(list.output, /NOKW-LOADED/);
			const load = await run(dataDir(), "nokw-cmd");
			assert.doesNotMatch(load.output, /NOKW-LOADED/);
		},
	);

	ltest("upgrade plugin does not adopt a traversal name", async () => {
		const r = await run(
			dataDir(),
			"upgrade",
			"plugin",
			`../node_modules/${NAME}`,
		);
		assert.notStrictEqual(r.status, 0);
		assert.doesNotMatch(r.output, /Adopted unregistered plugin/);
		assert.deepStrictEqual(registeredNames(dataDir()), []);
	});
});
