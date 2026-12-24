/**
 * A dynamic plugin (#1671) that takes a host-incompatible plugin's command
 * (#523) caches neither declaration, so once it stops exporting the name the
 * warm path could not show the incompatible plugin's command again. Such a
 * load must leave no plugin manifest.
 *
 * Its own file: the loader's warning and failure counters last for the
 * process, and a warning from another test would keep any manifest from
 * being written.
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
import {
	clearLoadedPlugins,
	loadInstalledPlugins,
} from "../../src/framework/plugins/plugin-loader.ts";
import {
	pluginFingerprint,
	savePluginManifest,
} from "../../src/framework/plugins/plugin-manifest.ts";

const stagedDirs: string[] = [];
after(() => {
	for (const dir of stagedDirs) rmSync(dir, { recursive: true, force: true });
});

async function saveAfterLoad(dynamicName: string): Promise<boolean> {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-dyn-takeover-"));
	stagedDirs.push(dataDir);
	const stage = (name: string, pkg: object, source: string) => {
		const dir = join(dataDir, "plugins", "node_modules", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name,
				version: "1.0.0",
				type: "module",
				keywords: ["c8ctl-plugin"],
				...pkg,
			}),
		);
		writeFileSync(join(dir, "c8ctl-plugin.js"), source);
	};
	stage(
		"aaa-old",
		{ engines: { c8ctl: ">=999.0.0" } },
		"export const commands = { held: async () => {} };\n",
	);
	stage(
		"zzz-dyn",
		{},
		`export const metadata = { dynamicCommands: true };\nexport const commands = { "${dynamicName}": async () => {} };\n`,
	);
	const previous = process.env.C8CTL_DATA_DIR;
	process.env.C8CTL_DATA_DIR = dataDir;
	clearLoadedPlugins();
	try {
		const fingerprint = pluginFingerprint();
		await loadInstalledPlugins({ hostVersion: "4.0.0" });
		savePluginManifest(fingerprint);
		return existsSync(join(dataDir, "plugin-manifest.json"));
	} finally {
		clearLoadedPlugins();
		if (previous === undefined) delete process.env.C8CTL_DATA_DIR;
		else process.env.C8CTL_DATA_DIR = previous;
	}
}

describe("plugin manifest after a dynamic takeover (#1671)", () => {
	test("is recorded when the dynamic plugin takes no command", async () => {
		assert.equal(await saveAfterLoad("own"), true);
	});

	test("is not recorded when the dynamic plugin takes a disabled plugin's command", async () => {
		assert.equal(await saveAfterLoad("held"), false);
	});
});
