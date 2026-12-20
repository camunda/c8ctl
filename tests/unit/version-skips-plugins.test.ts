/**
 * A global `--version` / `-v` answers before installed plugins load: loading
 * them is a large share of start-up and the version needs none of it. The
 * plugin below writes a marker file when its module is evaluated, so these
 * tests fail if the version shortcut moves back below plugin loading. A
 * misplaced command flag still loads plugins, because the placement error
 * names plugin flags.
 */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { asyncSpawn } from "../utils/spawn.ts";

const CLI = "src/index.ts";
const PLUGIN = "c8ctl-plugin-import-marker";
const dirs: string[] = [];

after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function stage(): { dataDir: string; marker: string } {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-version-plugins-"));
	dirs.push(dataDir);
	const marker = join(dataDir, "plugin-evaluated");
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({ outputMode: "text" }),
	);
	const dir = join(dataDir, "plugins", "node_modules", PLUGIN);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: PLUGIN,
			version: "1.0.0",
			type: "module",
			main: "c8ctl-plugin.js",
			keywords: ["c8ctl-plugin"],
		}),
	);
	writeFileSync(
		join(dir, "c8ctl-plugin.js"),
		`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "loaded");
export const commands = {
	"import-marker": { flags: { shout: { type: "boolean", description: "Shout" } }, handler: async () => {} },
};
`,
	);
	return { dataDir, marker };
}

function run(dataDir: string, args: string[]) {
	return asyncSpawn("node", ["--experimental-strip-types", CLI, ...args], {
		env: {
			...process.env,
			CAMUNDA_BASE_URL: "http://test-cluster/v2",
			C8CTL_DATA_DIR: dataDir,
		},
	});
}

describe("global --version skips plugin loading", () => {
	for (const flag of ["--version", "-v"]) {
		test(`${flag} prints the version without evaluating plugins`, async () => {
			const { dataDir, marker } = stage();
			const result = await run(dataDir, [flag]);
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stdout, /\d|dev/);
			assert.equal(existsSync(marker), false, "plugin module was evaluated");
		});
	}

	test("a misplaced plugin flag still loads plugins and reports placement", async () => {
		const { dataDir, marker } = stage();
		const result = await run(dataDir, [
			"--version",
			"--shout",
			"import-marker",
		]);
		assert.notEqual(result.status, 0);
		assert.equal(existsSync(marker), true, "plugin module was not evaluated");
		assert.match(`${result.stdout}${result.stderr}`, /shout/);
	});
});
