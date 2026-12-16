/**
 * `c8ctl list plugin` honours the shared list flags (#1246): --sortBy with
 * --asc/--desc, --limit (unless --all), and --between on the install date.
 */

import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { asyncSpawn } from "../utils/spawn.ts";

const CLI = "src/index.ts";

function makeDataDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-list-plugin-flags-"));
	writeFileSync(
		join(dir, "session.json"),
		JSON.stringify({ outputMode: "json" }),
	);
	writeFileSync(
		join(dir, "plugins.json"),
		JSON.stringify({
			plugins: [
				{
					name: "bravo",
					source: "bravo",
					installedAt: "2001-06-01T00:00:00.000Z",
				},
				{
					name: "alpha",
					source: "alpha",
					installedAt: "2003-06-01T00:00:00.000Z",
				},
				{
					name: "charlie",
					source: "charlie",
					installedAt: "2002-06-01T00:00:00.000Z",
				},
			],
		}),
	);
	return dir;
}

const DATA_DIR = makeDataDir();

async function names(args: string[]): Promise<string[]> {
	const result = await asyncSpawn(
		"node",
		["--experimental-strip-types", CLI, "list", "plugin", ...args],
		{
			env: {
				...process.env,
				CAMUNDA_BASE_URL: "http://test-cluster/v2",
				HOME: "/tmp/c8ctl-list-plugin-flags-nonexistent-home",
				C8CTL_DATA_DIR: DATA_DIR,
			},
		},
	);
	assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
	assert.ok(
		!/not recognized/i.test(result.stderr),
		`no unknown-flag warning expected. stderr: ${result.stderr}`,
	);
	// biome-ignore lint/plugin: parsed-JSON contract boundary; shape asserted below
	const parsed = JSON.parse(result.stdout) as Array<{ Name: string }>;
	assert.ok(Array.isArray(parsed));
	return parsed.map((p) => p.Name);
}

describe("c8ctl list plugin — shared list flags (#1246)", () => {
	test("--sortBy Name --asc / --desc", async () => {
		assert.deepStrictEqual(await names(["--sortBy", "Name", "--asc"]), [
			"alpha",
			"bravo",
			"charlie",
		]);
		assert.deepStrictEqual(await names(["--sortBy", "Name", "--desc"]), [
			"charlie",
			"bravo",
			"alpha",
		]);
	});

	test("--sortBy installedAt sorts chronologically", async () => {
		assert.deepStrictEqual(await names(["--sortBy", "installedAt"]), [
			"bravo",
			"charlie",
			"alpha",
		]);
	});

	test("--limit limits the rows, --all disables it", async () => {
		assert.deepStrictEqual(await names(["--sortBy", "Name", "--limit", "1"]), [
			"alpha",
		]);
		assert.strictEqual((await names(["--limit", "1", "--all"])).length, 3);
	});

	test("--between filters by install date", async () => {
		assert.deepStrictEqual(
			await names(["--between", "2001-01-01..2002-12-31", "--sortBy", "Name"]),
			["bravo", "charlie"],
		);
		assert.deepStrictEqual(
			await names(["--between", "2010-01-01..", "--dateField", "installedAt"]),
			[],
		);
	});
});
