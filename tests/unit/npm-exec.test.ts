import { spawnSync } from "node:child_process";
/**
 * Unit tests for the cross-platform npm invocation helper (#484).
 *
 * The Windows branch cannot be exercised on a POSIX CI runner, so
 * `buildNpmInvocation()` takes an explicit `platform` argument.
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	buildNpmInvocation,
	hardenInstallArgs,
	npm,
} from "../../src/utils/shared/npm-exec.ts";

const SRC_DIR = fileURLToPath(new URL("../../src", import.meta.url));

describe("buildNpmInvocation", () => {
	test("spawns bare npm without a shell on POSIX", () => {
		const invocation = buildNpmInvocation({
			args: ["install", "c8ctl-plugin-os", "--prefix", "/home/user/plugins"],
			platform: "linux",
		});
		assert.strictEqual(invocation.command, "npm");
		assert.strictEqual(invocation.shell, false);
		assert.deepStrictEqual(invocation.args, [
			"install",
			"c8ctl-plugin-os",
			"--prefix",
			"/home/user/plugins",
		]);
	});

	test("leaves POSIX arguments containing spaces unquoted", () => {
		const invocation = buildNpmInvocation({
			args: ["install", "--prefix", "/home/First Last/plugins"],
			platform: "darwin",
		});
		assert.deepStrictEqual(invocation.args, [
			"install",
			"--prefix",
			"/home/First Last/plugins",
		]);
	});

	test("uses the npm.cmd shim through a shell on Windows", () => {
		const invocation = buildNpmInvocation({
			args: [
				"install",
				"https://github.com/camunda/c8ctl-plugin-process-os",
				"--prefix",
				"C:\\Users\\user\\AppData\\Roaming\\c8ctl\\plugins",
			],
			platform: "win32",
		});
		// Bare "npm" ENOENTs and a bare "npm.cmd" EINVALs (CVE-2024-27980),
		// so the shim must go through cmd.exe.
		assert.strictEqual(invocation.command, "npm.cmd");
		assert.strictEqual(invocation.shell, true);
	});

	test("quotes Windows arguments so a plugins dir with spaces survives", () => {
		const invocation = buildNpmInvocation({
			args: [
				"install",
				"c8ctl-plugin-os",
				"--prefix",
				"C:\\Users\\First Last\\AppData\\Roaming\\c8ctl\\plugins",
			],
			platform: "win32",
		});
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"c8ctl-plugin-os"',
			'"--prefix"',
			'"C:\\Users\\First Last\\AppData\\Roaming\\c8ctl\\plugins"',
		]);
	});

	test("doubles trailing backslashes so the closing quote is not escaped", () => {
		const invocation = buildNpmInvocation({
			args: ["--prefix", "C:\\Users\\First Last\\plugins\\"],
			platform: "win32",
		});
		assert.deepStrictEqual(invocation.args, [
			'"--prefix"',
			'"C:\\Users\\First Last\\plugins\\\\"',
		]);
	});

	test("rejects Windows arguments containing a quote or line break", () => {
		for (const hostile of ['foo" & calc.exe & "bar', "foo\nbar", "foo\rbar"]) {
			assert.throws(
				() =>
					buildNpmInvocation({ args: ["install", hostile], platform: "win32" }),
				/cannot be passed safely to cmd\.exe/,
			);
		}
	});

	test("rejects Windows arguments containing a cmd.exe variable reference", () => {
		for (const hostile of ["%APPDATA%\\evil", "%ProgramFiles(x86)%\\evil"]) {
			assert.throws(
				() =>
					buildNpmInvocation({ args: ["install", hostile], platform: "win32" }),
				/environment variable reference/,
			);
		}
	});

	test("keeps percent-encoded URLs, which are not variable references", () => {
		const invocation = buildNpmInvocation({
			args: ["install", "https://example.com/a%20b/pkg.tgz"],
			platform: "win32",
		});
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"https://example.com/a%20b/pkg.tgz"',
		]);
	});

	test("keeps URLs with multiple percent-encoded sequences, which are not variable references", () => {
		// A URL like a%20b%2Fc has two %-sequences; the old regex /%[^%]+%/ would
		// match the span "%20b%" between them, treating it as a cmd.exe variable.
		const invocation = buildNpmInvocation({
			args: ["install", "https://example.com/a%20b%2Fc/pkg.tgz"],
			platform: "win32",
		});
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"https://example.com/a%20b%2Fc/pkg.tgz"',
		]);
	});
});

/**
 * npm applies a CLI `--prefix` to the global prefix as well as the local one,
 * and on Windows the global install root sits directly under the prefix
 * (`<prefix>\node_modules`, versus `<prefix>/lib/node_modules` on POSIX). For a
 * plain `npm install --prefix <dir>` that makes npm's local and global install
 * targets identical, so npm rewrites the empty argument list to `["."]` and
 * installs the *process cwd* instead — the ENOENT reported in #526.
 */
describe("buildNpmInvocation: Windows --prefix rescope (#526)", () => {
	const readPrefixManifest = () => ({ declaresWorkspaces: false });

	test("runs a bare install in the prefix directory instead of passing --prefix", () => {
		const invocation = buildNpmInvocation({
			args: [
				"install",
				"--prefix",
				"C:\\projects\\app\\.camunda",
				"--package-lock-only",
				"--ignore-scripts",
			],
			platform: "win32",
			readPrefixManifest,
		});
		assert.strictEqual(invocation.cwd, "C:\\projects\\app\\.camunda");
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"--package-lock-only"',
			'"--ignore-scripts"',
			'"--workspaces=false"',
		]);
	});

	test("rescopes the atomic --prefix=<path> form as well", () => {
		const invocation = buildNpmInvocation({
			args: ["install", "--prefix=C:\\projects\\app\\.camunda"],
			platform: "win32",
			readPrefixManifest,
		});
		assert.strictEqual(invocation.cwd, "C:\\projects\\app\\.camunda");
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"--workspaces=false"',
		]);
	});

	test("rescopes install aliases and the -C short form", () => {
		for (const alias of ["i", "add", "isntall"]) {
			const invocation = buildNpmInvocation({
				args: [alias, "-C", "C:\\projects\\app\\.camunda"],
				platform: "win32",
				readPrefixManifest,
			});
			assert.strictEqual(invocation.cwd, "C:\\projects\\app\\.camunda");
			assert.deepStrictEqual(invocation.args, [
				`"${alias}"`,
				'"--workspaces=false"',
			]);
		}
	});

	test("keeps a prefix containing spaces intact as the cwd", () => {
		const invocation = buildNpmInvocation({
			args: ["install", "--prefix", "C:\\Users\\First Last\\my app\\.camunda"],
			platform: "win32",
			readPrefixManifest,
		});
		assert.strictEqual(
			invocation.cwd,
			"C:\\Users\\First Last\\my app\\.camunda",
		);
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"--workspaces=false"',
		]);
	});

	test("leaves an install with a package spec alone — npm resolves --prefix correctly there", () => {
		const invocation = buildNpmInvocation({
			args: [
				"install",
				"c8ctl-plugin-os",
				"--prefix",
				"C:\\Users\\user\\AppData\\Roaming\\c8ctl\\plugins",
			],
			platform: "win32",
			readPrefixManifest,
		});
		assert.strictEqual(invocation.cwd, undefined);
		assert.deepStrictEqual(invocation.args, [
			'"install"',
			'"c8ctl-plugin-os"',
			'"--prefix"',
			'"C:\\Users\\user\\AppData\\Roaming\\c8ctl\\plugins"',
		]);
	});

	test("leaves a global install alone — there --prefix means the global root", () => {
		for (const globalFlag of ["-g", "--global", "--location=global"]) {
			const invocation = buildNpmInvocation({
				args: ["install", globalFlag, "--prefix", "C:\\tools\\npm"],
				platform: "win32",
				readPrefixManifest,
			});
			assert.strictEqual(invocation.cwd, undefined);
			assert.ok(invocation.args.includes('"--prefix"'));
		}
	});

	test("leaves other npm commands alone", () => {
		for (const command of ["list", "uninstall", "rebuild", "ci", "view"]) {
			const invocation = buildNpmInvocation({
				args: [command, "--prefix", "C:\\projects\\app\\.camunda"],
				platform: "win32",
				readPrefixManifest,
			});
			assert.strictEqual(invocation.cwd, undefined);
			assert.ok(invocation.args.includes('"--prefix"'));
		}
	});

	test("leaves the invocation alone when the prefix has no package.json", () => {
		// Rescoping would let npm walk up out of the prefix and install some
		// parent directory's dependencies instead.
		const invocation = buildNpmInvocation({
			args: ["install", "--prefix", "C:\\projects\\app\\.camunda"],
			platform: "win32",
			readPrefixManifest: () => null,
		});
		assert.strictEqual(invocation.cwd, undefined);
		assert.ok(invocation.args.includes('"--prefix"'));
	});

	test("leaves a prefix that is itself a workspace root alone", () => {
		// `--workspaces=false` would bound npm's walk-up (which is all the
		// rescope wants) but would also drop the prefix's own workspaces from
		// the install, so the invocation is left untouched instead.
		const invocation = buildNpmInvocation({
			args: ["install", "--prefix", "C:\\projects\\monorepo"],
			platform: "win32",
			readPrefixManifest: () => ({ declaresWorkspaces: true }),
		});
		assert.strictEqual(invocation.cwd, undefined);
		assert.ok(invocation.args.includes('"--prefix"'));
	});

	test("leaves an invocation that already carries a workspace selector alone", () => {
		for (const flag of [
			"--workspaces",
			"--workspaces=true",
			"--no-workspaces",
			"--workspace=pkg-a",
		]) {
			const invocation = buildNpmInvocation({
				args: ["install", flag, "--prefix", "C:\\projects\\app\\.camunda"],
				platform: "win32",
				readPrefixManifest,
			});
			assert.strictEqual(invocation.cwd, undefined, `for ${flag}`);
			assert.ok(invocation.args.includes('"--prefix"'), `for ${flag}`);
		}
	});

	test("reads the prefix manifest off disk, tolerating a UTF-8 BOM", () => {
		// The default manifest reader is only exercised here: npm itself parses
		// manifests with a BOM-tolerant reader, and BOMs are a Windows habit.
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-npm-exec-bom-"));
		try {
			writeFileSync(
				join(dir, "package.json"),
				`\uFEFF${JSON.stringify({ name: "bom", version: "1.0.0", private: true })}`,
			);
			const invocation = buildNpmInvocation({
				args: ["install", "--prefix", dir],
				platform: "win32",
			});
			assert.strictEqual(invocation.cwd, dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("leaves an ambiguous bare token alone rather than guessing", () => {
		// "warn" is the value of --loglevel, but that is npm's schema, not ours:
		// treating it as a possible package spec only skips the rescope.
		const invocation = buildNpmInvocation({
			args: [
				"install",
				"--loglevel",
				"warn",
				"--prefix",
				"C:\\projects\\app\\.camunda",
			],
			platform: "win32",
			readPrefixManifest,
		});
		assert.strictEqual(invocation.cwd, undefined);
		assert.ok(invocation.args.includes('"--prefix"'));
	});

	test("still rejects a hostile prefix value instead of turning it into a cwd", () => {
		assert.throws(
			() =>
				buildNpmInvocation({
					args: ["install", "--prefix", "%APPDATA%\\evil"],
					platform: "win32",
					readPrefixManifest,
				}),
			/environment variable reference/,
		);
	});

	test("does not rescope on POSIX, where --prefix resolves correctly", () => {
		const invocation = buildNpmInvocation({
			args: ["install", "--prefix", "/home/user/app/.camunda"],
			platform: "linux",
			readPrefixManifest,
		});
		assert.strictEqual(invocation.cwd, undefined);
		assert.deepStrictEqual(invocation.args, [
			"install",
			"--prefix",
			"/home/user/app/.camunda",
		]);
	});
});

describe("no bare npm spawns remain in src/ (#484)", () => {
	test("npm is only spawned through the npm-exec helper", async () => {
		const offenders: string[] = [];
		for await (const relative of glob("**/*.ts", { cwd: SRC_DIR })) {
			if (relative === join("utils", "shared", "npm-exec.ts")) {
				continue;
			}
			const source = readFileSync(join(SRC_DIR, relative), "utf-8");
			if (/(?:exec|execFile|spawn)(?:Sync)?\(\s*["'`]npm/.test(source)) {
				offenders.push(relative);
			}
		}
		assert.deepStrictEqual(
			offenders,
			[],
			`These files spawn npm directly instead of using npm(): ${offenders.join(", ")}`,
		);
	});
});

describe("hardenInstallArgs (#551 — audit hang on file: deps)", () => {
	test("appends --no-audit --no-fund to install commands", () => {
		assert.deepStrictEqual(
			hardenInstallArgs([
				"install",
				"file:/tmp/plugin",
				"--prefix",
				"/plugins",
			]),
			[
				"install",
				"file:/tmp/plugin",
				"--prefix",
				"/plugins",
				"--no-audit",
				"--no-fund",
			],
		);
	});

	test("hardens every alias npm maps onto install", () => {
		for (const alias of ["i", "add", "in", "isntall"]) {
			const out = hardenInstallArgs([alias, "some-pkg"]);
			assert.ok(out.includes("--no-audit"), `${alias} should get --no-audit`);
			assert.ok(out.includes("--no-fund"), `${alias} should get --no-fund`);
		}
	});

	test("leaves non-install commands untouched", () => {
		const args = ["ls", "--prefix", "/plugins", "--json"];
		assert.deepStrictEqual(hardenInstallArgs(args), args);
	});

	test("hardens uninstall (and aliases) too — audit runs on tree removal", () => {
		for (const alias of ["uninstall", "remove", "rm", "unlink"]) {
			const out = hardenInstallArgs([alias, "some-pkg", "--prefix", "/p"]);
			assert.ok(out.includes("--no-audit"), `${alias} should get --no-audit`);
			assert.ok(out.includes("--no-fund"), `${alias} should get --no-fund`);
		}
	});

	test("is idempotent and never doubles a caller-supplied opt-out", () => {
		assert.deepStrictEqual(
			hardenInstallArgs(["install", "pkg", "--no-audit", "--no-fund"]),
			["install", "pkg", "--no-audit", "--no-fund"],
		);
	});

	test("respects an explicit --audit=true / --fund without overriding it", () => {
		const out = hardenInstallArgs(["install", "pkg", "--audit=true", "--fund"]);
		assert.ok(!out.includes("--no-audit"), "must not override --audit=true");
		assert.ok(!out.includes("--no-fund"), "must not override --fund");
	});
});

describe("npm filterOutput output", () => {
	const moduleUrl = new URL(
		"../../src/utils/shared/npm-exec.ts",
		import.meta.url,
	).href;
	const runChild = (body: string) =>
		spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--input-type=module",
				"-e",
				`const { npm } = await import(${JSON.stringify(moduleUrl)});\n${body}`,
			],
			{ encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
		);

	test("masks npm's output and the error when npm fails", () => {
		const r = runChild(
			`try { npm({ args: ["no-such-command-SECRET"], filterOutput: (s) => s.replaceAll("SECRET", "***") }); } catch (e) { process.stdout.write("\\nMSG:" + JSON.stringify(e.message)); }`,
		);
		assert.equal(r.status, 0, r.stderr);
		const all = r.stdout + r.stderr;
		assert.ok(!all.includes("SECRET"), all);
		assert.ok(all.includes("no-such-command-***"), all);
		const msg = JSON.parse(r.stdout.split("MSG:")[1] ?? '""');
		assert.ok(!msg.includes("\n"), msg);
	});

	test("a spawn error carries no unfiltered metadata", () => {
		const r = runChild(
			`process.env.PATH = ""; process.env.npm_execpath = ""; try { npm({ args: ["install", "SECRET"], filterOutput: (s) => s.replaceAll("SECRET", "***") }); } catch (e) { const { inspect } = await import("node:util"); process.stdout.write("ERR:" + inspect(e, { showHidden: true, depth: 5 })); }`,
		);
		assert.ok(!r.stdout.includes("SECRET"), r.stdout);
	});

	test("forwards npm's stderr through the filter when npm exits 0", () => {
		const r = runChild(
			`npm({ args: ["--version", "--loglevel=info"], filterOutput: (s) => s.replaceAll("npm info", "FILTERED") });`,
		);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stderr, /FILTERED/, r.stderr);
		assert.ok(!r.stderr.includes("npm info"), r.stderr);
		assert.match(r.stdout, /\d+\.\d+\.\d+/);
	});

	test("flushes all filtered output to a pipe before process.exit after a failure", () => {
		const r = runChild(
			`try { npm({ args: ["--loglevel=silly", "install", "--no-save", "--offline", "c8ctl-no-such-package-xyz"], filterOutput: (s) => s.replaceAll("silly", "SILLY") }); } catch { process.stderr.write("\\nEND-MARKER"); process.exit(1); }`,
		);
		assert.equal(r.status, 1, r.stderr);
		assert.ok(r.stderr.includes("SILLY"), r.stderr.slice(0, 500));
		assert.ok(!/\bsilly\b/.test(r.stderr), r.stderr.slice(0, 500));
		assert.ok(r.stderr.endsWith("END-MARKER"), r.stderr.slice(-500));
	});
});

/**
 * npm masks `user:password@` itself, so these cases feed it URLs it echoes
 * verbatim — token-only userinfo and query-string tokens — and check that
 * the core `redactText` filter (as the plugin commands use it) removes them
 * from everything npm and the thrown error expose.
 */
describe("npm filterOutput with core redactText: leaks npm does not mask", () => {
	const npmUrl = new URL("../../src/utils/shared/npm-exec.ts", import.meta.url)
		.href;
	const redactUrl = new URL("../../src/core/redact.ts", import.meta.url).href;
	const cases = [
		[
			"token-only userinfo",
			"https://TOKSECRET1@127.0.0.1:1/p.tgz",
			"TOKSECRET1",
		],
		["?token= query", "https://127.0.0.1:1/p.tgz?token=QSECRET2", "QSECRET2"],
		[
			"?access_token= query",
			"https://127.0.0.1:1/p.tgz?access_token=QSECRET3",
			"QSECRET3",
		],
	] as const;
	const install = (url: string, filter: string) => {
		const prefix = mkdtempSync(join(tmpdir(), "c8ctl-npm-redact-"));
		try {
			return spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--input-type=module",
					"-e",
					[
						`const { npm } = await import(${JSON.stringify(npmUrl)});`,
						`const { redactText } = await import(${JSON.stringify(redactUrl)});`,
						`const url = ${JSON.stringify(url)};`,
						`try { npm({ args: ["install", url, "--prefix", ${JSON.stringify(prefix)}, "--fetch-retries=0", "--no-save"], filterOutput: ${filter} }); }`,
						`catch (e) { const { inspect } = await import("node:util"); process.stdout.write("ERR:" + inspect(e, { showHidden: true, depth: 5 })); }`,
					].join("\n"),
				],
				{ encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 },
			);
		} finally {
			rmSync(prefix, { recursive: true, force: true });
		}
	};

	for (const [name, url, secret] of cases) {
		test(`npm itself echoes the ${name} secret (control)`, () => {
			const r = install(url, "(s) => s");
			assert.ok((r.stdout + r.stderr).includes(secret), r.stdout + r.stderr);
		});

		test(`redacts the ${name} secret from npm output and the error`, () => {
			const r = install(url, "(s) => redactText(s, { knownUrls: [url] })");
			const all = r.stdout + r.stderr;
			assert.ok(all.includes("ERR:"), all);
			assert.ok(!all.includes(secret), all);
		});
	}
});

/**
 * The same filterOutput paths, run in-process so the coverage ratchet sees
 * them (subprocess runs are not instrumented).
 */
describe("npm filterOutput in-process", () => {
	test("returns after a successful run", () => {
		assert.equal(
			npm({ args: ["--version"], filterOutput: (s) => s.replace(/\S/g, "") }),
			undefined,
		);
	});

	test("throws a filtered single-line error with the exit status on failure", () => {
		assert.throws(
			() =>
				npm({
					args: ["no-such-command-SECRET", "--loglevel=silent"],
					filterOutput: (s) => s.replaceAll("SECRET", "***"),
				}),
			(e: Error) =>
				!e.message.includes("SECRET") &&
				e.message.includes("no-such-command-***") &&
				!e.message.includes("\n") &&
				typeof Reflect.get(e, "status") === "number",
		);
	});

	test("throws a fresh error carrying only the code on a spawn failure", () => {
		// On Windows npm runs through cmd.exe (`shell: true`), found via
		// ComSpec rather than PATH, so point both at nothing.
		const path = process.env.PATH;
		const comSpec = process.env.ComSpec;
		process.env.PATH = "";
		process.env.ComSpec = join(tmpdir(), "c8ctl-no-such-shell.exe");
		try {
			assert.throws(
				() =>
					npm({
						args: ["install", "SECRET"],
						filterOutput: (s) => s.replaceAll("SECRET", "***"),
					}),
				(e: Error) =>
					Reflect.get(e, "code") === "ENOENT" &&
					Reflect.get(e, "spawnargs") === undefined &&
					!e.message.includes("SECRET"),
			);
		} finally {
			process.env.PATH = path;
			if (comSpec === undefined) delete process.env.ComSpec;
			else process.env.ComSpec = comSpec;
		}
	});

	for (const [name, expected, fake] of [
		[
			"killed by a signal",
			"ERR:Command failed",
			'{ pid: 1, output: [], stdout: "x?auth=Bearer CANARY", stderr: "e CANARY", status: null, signal: "SIGTERM" }',
		],
		[
			"a capture error",
			"ERR:spawnSync",
			'{ pid: 1, output: [], stdout: "x?auth=Bearer CANARY", stderr: "e CANARY", status: null, signal: null, error: Object.assign(new Error("spawnSync npm ENOBUFS"), { code: "ENOBUFS" }) }',
		],
	] as const) {
		test(`withholds possibly truncated output from a child ${name}`, () => {
			const npmUrl = new URL(
				"../../src/utils/shared/npm-exec.ts",
				import.meta.url,
			).href;
			const r = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--input-type=module",
					"-e",
					[
						`const { runFiltered } = await import(${JSON.stringify(npmUrl)});`,
						`try { runFiltered("npm install", () => (${fake}), (s) => s.replace("Bearer CANARY&ref=main", "***")); }`,
						`catch (e) { process.stdout.write("ERR:" + e.message); }`,
					].join("\n"),
				],
				{ encoding: "utf-8" },
			);
			const all = r.stdout + r.stderr;
			assert.ok(all.includes(expected), all);
			assert.ok(!all.includes("CANARY"), all);
		});
	}
});
