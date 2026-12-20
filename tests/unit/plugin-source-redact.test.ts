/**
 * A plugin loaded with `load plugin --from <url>` keeps its raw URL in the
 * registry, for npm. Every command that later renders that source — `list
 * plugins` (text and --json), `sync plugins`, and the npm failures of
 * `upgrade plugin`, `downgrade plugin` and `sync plugins` — prints it
 * redacted, with terminal control sequences stripped first (#1438).
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

const SECRET = "s3cretPassw0rd";
const NAME = "@c8ctl/sample-js-plugin";
const SOURCE = `http://user:${SECRET}@127.0.0.1:9/p.tgz`;
const REDACTED = /http:\/\/\*\*\*@127\.0\.0\.1:9\/p\.tgz/;

function run(dataDir: string, args: string[]) {
	return spawnSync(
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
				HOME: dataDir,
				C8CTL_DATA_DIR: dataDir,
				CAMUNDA_BASE_URL: "http://localhost:9/v2",
				npm_config_fetch_retries: "0",
				npm_config_offline: "true",
				npm_config_cache: join(dataDir, "npm-cache"),
			},
		},
	);
}

/**
 * c8ctl's own output: npm's diagnostics (`npm error …`, `npm warn …`) reach
 * stderr directly through the inherited stdio and are npm's, as for
 * `load plugin --from`.
 */
function ownOutput(text: string): string {
	return text
		.split("\n")
		.filter((line) => !/^npm (error|warn|notice) /.test(line))
		.join("\n");
}

function assertClean(result: { stdout: string; stderr: string }): void {
	for (const out of [result.stdout, ownOutput(result.stderr)]) {
		assert.ok(!out.includes(SECRET), out);
		assert.ok(!out.includes("\u001b"), JSON.stringify(out));
	}
}

describe("registered plugin sources are redacted on output (#1438)", () => {
	let dataDir: string;
	const register = (source: string) =>
		writeFileSync(
			join(dataDir, "plugins.json"),
			JSON.stringify({
				plugins: [
					{
						name: NAME,
						source,
						installedAt: "2001-06-01T00:00:00.000Z",
					},
				],
			}),
		);
	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-plugin-src-redact-"));
		register(SOURCE);
	});
	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true });
	});

	test("list plugins (text)", () => {
		const r = run(dataDir, ["list", "plugins"]);
		assert.strictEqual(r.status, 0, r.stderr);
		assertClean(r);
		assert.match(r.stdout, REDACTED);
	});

	test("list plugins --json", () => {
		const r = run(dataDir, ["list", "plugins", "--json"]);
		assert.strictEqual(r.status, 0, r.stderr);
		assertClean(r);
		const rows: unknown = JSON.parse(r.stdout);
		assert.ok(Array.isArray(rows));
		assert.match(String(rows[0].Source), REDACTED);
	});

	test("sync plugins: the plugin line and the npm failure", () => {
		const r = run(dataDir, ["sync", "plugins"]);
		assert.notStrictEqual(r.status, 0);
		assertClean(r);
		assert.match(r.stdout + r.stderr, REDACTED);
		assert.match(r.stderr, /Command failed/);
	});

	for (const json of [false, true]) {
		const suffix = json ? ["--json"] : [];
		test(`upgrade plugin${json ? " --json" : ""}: npm failure`, () => {
			const r = run(dataDir, ["upgrade", "plugin", NAME, ...suffix]);
			assert.notStrictEqual(r.status, 0);
			assertClean(r);
			assert.match(r.stdout + r.stderr, /Command failed/);
		});
		test(`downgrade plugin${json ? " --json" : ""}: npm failure`, () => {
			const r = run(dataDir, ["downgrade", "plugin", NAME, "0.9.0", ...suffix]);
			assert.notStrictEqual(r.status, 0);
			assertClean(r);
			assert.match(r.stdout + r.stderr, /Command failed/);
		});
	}

	for (const prefix of ["", "alias@", "@scope/alias@"])
		test(`a query value with spaces is masked as a whole (${prefix || "bare"} source)`, () => {
			const token = "s3cretSpacedTok3n";
			register(`${prefix}https://127.0.0.1:9/p.tgz?auth=Bearer ${token}`);
			for (const args of [
				["list", "plugins"],
				["list", "plugins", "--json"],
				["sync", "plugins"],
				["upgrade", "plugin", NAME],
				["downgrade", "plugin", NAME, "0.9.0"],
			]) {
				const r = run(dataDir, args);
				assert.ok(
					!(r.stdout + ownOutput(r.stderr)).includes(token),
					`${args.join(" ")}: ${r.stdout}${r.stderr}`,
				);
			}
		});

	for (const scheme of ["ssh", "git+http"])
		for (const prefix of ["", "alias@"])
			test(`a ${scheme}:// source is redacted (${prefix || "bare"} source)`, () => {
				const token = "s3cretSchemeTok3n";
				register(
					`${prefix}${scheme}://127.0.0.1:9/repo.git?auth=Bearer ${token}`,
				);
				for (const args of [
					["list", "plugins"],
					["list", "plugins", "--json"],
					["sync", "plugins"],
				]) {
					const r = run(dataDir, args);
					assert.ok(
						!(r.stdout + ownOutput(r.stderr)).includes(token),
						`${args.join(" ")}: ${r.stdout}${r.stderr}`,
					);
				}
			});

	for (const prefix of ["", "alias@", "@scope/alias@"])
		for (const host of ["127.0.0.1", "example.com", "gitserver"])
			test(`an scp-style source is redacted (${prefix || "bare"}, ${host})`, () => {
				const token = "s3cretScpTok3n";
				register(`${prefix}git@${host}:repo.git?auth=Bearer ${token}`);
				for (const args of [
					["list", "plugins"],
					["list", "plugins", "--json"],
					["sync", "plugins"],
				]) {
					const r = run(dataDir, args);
					assert.ok(
						!(r.stdout + ownOutput(r.stderr)).includes(token),
						`${args.join(" ")}: ${r.stdout}${r.stderr}`,
					);
				}
			});

	for (const trailing of ["", " ", "\t "])
		test(`a source alias matching the registered name: Version is redacted too (trailing ${JSON.stringify(trailing)})`, () => {
			const token = "s3cretAliasTok3n";
			writeFileSync(
				join(dataDir, "plugins.json"),
				JSON.stringify({
					plugins: [
						{
							name: "alias",
							source: `alias@https://127.0.0.1:9/p.tgz?auth=Bearer ${token}${trailing}`,
							installedAt: "2001-06-01T00:00:00.000Z",
						},
					],
				}),
			);
			for (const args of [
				["list", "plugins"],
				["list", "plugins", "--json"],
			]) {
				const r = run(dataDir, args);
				assert.strictEqual(r.status, 0, r.stderr);
				assert.ok(
					!(r.stdout + r.stderr).includes(token),
					`${args.join(" ")}: ${r.stdout}${r.stderr}`,
				);
			}
		});

	for (const prefix of ["", "alias@"])
		test(`control sequences inside the URL scheme do not bypass redaction (${prefix || "bare"} source)`, () => {
			const token = "s3cretCtrlSchemeTok3n";
			register(
				`${prefix}ht\u001b[0mtps://127.0.0.1:9/p.tgz?auth=Bearer ${token}`,
			);
			for (const args of [
				["list", "plugins"],
				["list", "plugins", "--json"],
				["sync", "plugins"],
			]) {
				const r = run(dataDir, args);
				assert.ok(
					!(r.stdout + ownOutput(r.stderr)).includes(token),
					`${args.join(" ")}: ${r.stdout}${r.stderr}`,
				);
			}
		});

	for (const source of [
		" alias@https://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"\talias@https://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		" @scope/alias@https://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"ht\ttps://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"ht\ntps://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"alias@ht\r\ntps://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		" @scope/alias@ht\ttps://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"https:/127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"alias@https:/127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"HTTP:127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"https:\\\\127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"alias@ https://127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"alias@\thttps:/127.0.0.1:9/p.tgz?auth=Bearer TOKEN",
		"file:./plugin?auth=Bearer TOKEN",
		"alias@file:./plugin?auth=Bearer TOKEN",
		"@scope/alias@FILE:plugin.tgz?auth=Bearer TOKEN",
		"git+ssh:host/p.git?auth=Bearer TOKEN",
		"file: ./plugin?auth=Bearer TOKEN",
		"alias@file: ./plugin?auth=Bearer TOKEN",
	])
		test(`leading whitespace and split schemes do not bypass redaction (${JSON.stringify(source)})`, () => {
			const token = "s3cretSplitTok3n";
			register(source.replace("TOKEN", token));
			for (const args of [
				["list", "plugins"],
				["list", "plugins", "--json"],
				["sync", "plugins"],
			]) {
				const r = run(dataDir, args);
				assert.ok(
					!(r.stdout + ownOutput(r.stderr)).includes(token),
					`${args.join(" ")}: ${r.stdout}${r.stderr}`,
				);
			}
		});

	test("an npm alias source is not treated as a URL", () => {
		register("alias@npm:real-pkg@0.9.0");
		for (const args of [
			["list", "plugins"],
			["list", "plugins", "--json"],
		]) {
			const r = run(dataDir, args);
			assert.strictEqual(r.status, 0, r.stderr);
			assert.ok(r.stdout.includes("npm:real-pkg@0.9.0"), r.stdout);
			assert.ok(!r.stdout.includes("(redacted URL)"), r.stdout);
		}
	});

	test("control sequences are stripped before redacting", () => {
		// An escape sequence inside the userinfo must not split the URL so
		// that the password survives redaction.
		register(
			`http://user:${SECRET.slice(0, 4)}\u001b[0m${SECRET.slice(4)}@127.0.0.1:9/p.tgz`,
		);
		for (const args of [
			["list", "plugins"],
			["list", "plugins", "--json"],
			["sync", "plugins"],
		]) {
			const r = run(dataDir, args);
			assertClean(r);
			assert.ok(
				!(r.stdout + ownOutput(r.stderr)).includes(SECRET.slice(4)),
				r.stdout,
			);
			assert.match(r.stdout + r.stderr, REDACTED);
		}
	});
});
