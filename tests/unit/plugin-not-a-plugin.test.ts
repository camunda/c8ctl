/**
 * A package without the c8ctl plugin keyword (#1273): `load plugin --from`
 * refuses it, `list plugins` does not tell the user to run sync, and
 * `sync plugins` does not report success for a registered one.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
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

function makePackage(root: string, keywords?: string[]): string {
	const dir = join(root, "nokw");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: "c8ctl-plugin-qa-nokw",
			version: "1.0.0",
			type: "module",
			...(keywords ? { keywords } : {}),
		}),
	);
	writeFileSync(
		join(dir, "c8ctl-plugin.js"),
		"export const metadata = { commands: {} };\nexport const commands = {};\n",
	);
	return dir;
}

describe("packages that are not c8ctl plugins (#1273)", () => {
	let root: string;
	let dataDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-nokw-"));
		dataDir = join(root, "data");
		mkdirSync(dataDir, { recursive: true });
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("load --from refuses a package without the keyword", () => {
		const dir = makePackage(root);
		const res = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.notStrictEqual(res.status, 0, res.output);
		assert.match(res.output, /is not a c8ctl plugin/);
		assert.doesNotMatch(res.output, /loaded successfully/);

		const list = run(dataDir, "list", "plugins");
		assert.doesNotMatch(list.output, /c8ctl-plugin-qa-nokw/);
	});

	test("list and sync report a registered non-plugin package without success", () => {
		// Load it as a plugin, then drop the keyword: the registry entry now
		// points at a package on disk that is not a c8ctl plugin.
		const dir = makePackage(root, ["c8ctl-plugin"]);
		const load = run(
			dataDir,
			"load",
			"plugin",
			"--from",
			pathToFileURL(dir).href,
		);
		assert.strictEqual(load.status, 0, load.output);
		writeFileSync(
			join(
				dataDir,
				"plugins",
				"node_modules",
				"c8ctl-plugin-qa-nokw",
				"package.json",
			),
			JSON.stringify({ name: "c8ctl-plugin-qa-nokw", version: "1.0.0" }),
		);

		const list = run(dataDir, "list", "plugins");
		assert.match(list.output, /Not a c8ctl plugin/);
		assert.doesNotMatch(list.output, /Run "c8ctl sync plugins"/);
		assert.match(list.output, /c8ctl unload plugin c8ctl-plugin-qa-nokw/);

		const sync = run(dataDir, "sync", "plugins");
		assert.notStrictEqual(sync.status, 0, sync.output);
		assert.doesNotMatch(sync.output, /All plugins synced successfully/);
		assert.match(sync.output, /is not a c8ctl plugin/);
	});
});
