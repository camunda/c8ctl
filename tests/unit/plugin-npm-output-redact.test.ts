/**
 * npm's own output during `load plugin --from`, `upgrade`, `downgrade` and
 * `sync plugins` is redacted: npm masks only a `user:password`
 * userinfo, so a token-only userinfo, a Git-over-HTTPS token and a query
 * token used to reach stderr in npm's `FetchError` / `git ls-remote` lines.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";

const TOKEN = "ghp_dummyTokenValue1439xyz";

describe("npm output redaction for plugin installs", () => {
	let dataDir: string;
	let cacheDir: string;
	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-npm-redact-"));
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-npm-cache-"));
	});
	afterEach(() => {
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(cacheDir, { recursive: true, force: true });
	});

	function c8(...args: string[]) {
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
					C8CTL_DATA_DIR: dataDir,
					npm_config_cache: cacheDir,
					npm_config_fetch_retries: "0",
					npm_config_fetch_timeout: "2000",
					GIT_TERMINAL_PROMPT: "0",
				},
			},
		);
	}

	const cases: Array<[string, string]> = [
		["token-only userinfo", `https://${TOKEN}@127.0.0.1:9/p.tgz`],
		["git+https token", `git+https://${TOKEN}@127.0.0.1:9/repo.git`],
		["query-string token", `https://127.0.0.1:9/p.tgz?token=${TOKEN}`],
		// npm reports a Git URL without its `git+` prefix; a spaced query
		// value must still be masked whole in that spelling.
		[
			"git+https spaced query token",
			`git+https://127.0.0.1:9/repo.git?auth=Bearer ${TOKEN}`,
		],
		// npm's `git ls-remote` diagnostic drops the `#<committish>` too.
		[
			"pinned git+https spaced query token",
			`git+https://127.0.0.1:9/repo.git?auth=Bearer ${TOKEN}#v1`,
		],
		[
			"multi-fragment git+https spaced query token",
			`git+https://127.0.0.1:9/repo.git?auth=Bearer ${TOKEN}#feature#part`,
		],
		// npm masks the password (`alice:***@`) but keeps the spaced query.
		[
			"git+https password userinfo with spaced query token",
			`git+https://alice:pw@127.0.0.1:9/repo.git?auth=Bearer ${TOKEN}`,
		],
	];

	for (const [name, source] of cases) {
		test(`load plugin --from: ${name} is on neither stdout nor stderr`, () => {
			const result = c8("load", "plugin", "--from", source);
			assert.notStrictEqual(result.status, 0);
			assert.ok(!result.stdout.includes(TOKEN), result.stdout);
			assert.ok(!result.stderr.includes(TOKEN), result.stderr);
			// npm's own error output still reaches the user.
			assert.match(result.stderr, /npm (error|ERR!)/);
		});
	}

	for (const verb of ["upgrade", "downgrade"]) {
		test(`${verb} plugin: a stored token source is redacted in npm output`, () => {
			const pluginsDir = join(dataDir, "plugins");
			mkdirSync(join(pluginsDir, "node_modules", "p1439"), { recursive: true });
			writeFileSync(
				join(pluginsDir, "package.json"),
				JSON.stringify({ dependencies: { p1439: "1.0.0" } }),
			);
			writeFileSync(
				join(pluginsDir, "node_modules", "p1439", "package.json"),
				JSON.stringify({
					name: "p1439",
					version: "1.0.0",
					keywords: ["c8ctl"],
				}),
			);
			writeFileSync(
				join(dataDir, "plugins.json"),
				JSON.stringify({
					plugins: [
						{
							name: "p1439",
							source: `http://${TOKEN}@127.0.0.1:9/p.tgz`,
							installedAt: new Date().toISOString(),
						},
					],
				}),
			);
			const result =
				verb === "upgrade"
					? c8("upgrade", "plugin", "p1439")
					: c8("downgrade", "plugin", "p1439", "0.9.0");
			assert.ok(!result.stdout.includes(TOKEN), result.stdout);
			assert.ok(!result.stderr.includes(TOKEN), result.stderr);
		});
	}

	test("load plugin --from: another registered source npm reconciles is redacted", () => {
		const other = `git+https://127.0.0.1:9/other.git?auth=Bearer ${TOKEN}`;
		const pluginsDir = join(dataDir, "plugins");
		mkdirSync(pluginsDir, { recursive: true });
		writeFileSync(
			join(pluginsDir, "package.json"),
			JSON.stringify({ dependencies: { other: other } }),
		);
		writeFileSync(
			join(dataDir, "plugins.json"),
			JSON.stringify({
				plugins: [
					{
						name: "other",
						source: other,
						installedAt: new Date().toISOString(),
					},
				],
			}),
		);
		const result = c8("load", "plugin", "--from", "https://127.0.0.1:9/p.tgz");
		assert.notStrictEqual(result.status, 0);
		assert.ok(!result.stdout.includes(TOKEN), result.stdout);
		assert.ok(!result.stderr.includes(TOKEN), result.stderr);
	});

	test("sync plugins: a fresh install from a stored token source is redacted in npm output", () => {
		writeFileSync(
			join(dataDir, "plugins.json"),
			JSON.stringify({
				plugins: [
					{
						name: "p1439",
						source: `https://${TOKEN}@127.0.0.1:9/p.tgz`,
						installedAt: new Date().toISOString(),
					},
				],
			}),
		);
		const result = c8("sync", "plugins");
		assert.ok(!result.stdout.includes(TOKEN), result.stdout);
		assert.ok(!result.stderr.includes(TOKEN), result.stderr);
		// npm's own diagnostic still reaches the user, unmodified by the test.
		assert.match(result.stderr, /npm (error|ERR!)/);
	});
});

describe("npmOutputRedactor strips control sequences before redacting", () => {
	test("an escape inside the URL cannot hide the token", async () => {
		const { redactText } = await import("../../src/core/index.ts");
		const out = redactText(
			`npm error request to https://${TOKEN}\u001b[0m@host/p.tgz failed`,
		);
		assert.ok(!out.includes(TOKEN), out);
		assert.ok(!out.includes("\u001b"), out);
	});
});
