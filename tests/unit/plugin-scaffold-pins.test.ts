/**
 * `init plugin` pins the scaffold to the c8ctl that created it, and the
 * JavaScript scaffold is type-checked (#1587).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
	isUnversionedDevBuild,
	UNVERSIONED_DEV_BUILD,
} from "../../src/core/index.ts";
import { scaffoldC8ctlRange } from "../../src/utils/index.ts";
import { c8WithOptions } from "../utils/cli.ts";

describe("scaffoldC8ctlRange", () => {
	test("pins a released version with a caret range", () => {
		assert.equal(scaffoldC8ctlRange("4.2.0"), "^4.2.0");
		assert.equal(scaffoldC8ctlRange("5.0.0-alpha.3"), "^5.0.0-alpha.3");
	});

	test("falls back to * for an unversioned dev build or no version", () => {
		assert.ok(isUnversionedDevBuild(UNVERSIONED_DEV_BUILD));
		assert.equal(scaffoldC8ctlRange(UNVERSIONED_DEV_BUILD), "*");
		assert.equal(scaffoldC8ctlRange(""), "*");
	});
});

describe("init plugin scaffolds", () => {
	const cwd = mkdtempSync(join(tmpdir(), "c8ctl-init-plugin-"));
	after(() => rmSync(cwd, { recursive: true, force: true }));

	function readJson(path: string): Record<string, unknown> {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
		assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
		return Object.fromEntries(Object.entries(parsed));
	}

	function pins(pkg: Record<string, unknown>) {
		const engines = pkg.engines;
		const devDeps = pkg.devDependencies;
		assert.ok(engines && typeof engines === "object");
		assert.ok(devDeps && typeof devDeps === "object");
		return {
			engines: Object.fromEntries(Object.entries(engines)).c8ctl,
			cli: Object.fromEntries(Object.entries(devDeps))["@camunda8/cli"],
			scripts: Object.fromEntries(Object.entries(pkg.scripts ?? {})),
		};
	}

	// The source checkout runs as an unversioned dev build, so both pins take
	// the fallback; scaffoldC8ctlRange's versioned path is covered above.
	test("TypeScript scaffold pins @camunda8/cli and engines.c8ctl and has typecheck", async () => {
		const result = await c8WithOptions({ cwd }, "init", "plugin", "pinned-ts");
		assert.equal(result.status, 0, result.stderr);
		const dir = join(cwd, "c8ctl-plugin-pinned-ts");
		const p = pins(readJson(join(dir, "package.json")));
		assert.equal(p.engines, "*");
		assert.equal(p.cli, "*");
		assert.equal(p.scripts.typecheck, "tsc --noEmit");
		assert.doesNotMatch(
			readFileSync(join(dir, "package.json"), "utf-8"),
			/\{\{/,
		);
	});

	test("JavaScript scaffold is // @ts-check with checkJs and typecheck", async () => {
		const result = await c8WithOptions(
			{ cwd },
			"init",
			"plugin",
			"pinned-js",
			"--js",
		);
		assert.equal(result.status, 0, result.stderr);
		const dir = join(cwd, "c8ctl-plugin-pinned-js");
		const p = pins(readJson(join(dir, "package.json")));
		assert.equal(p.engines, "*");
		assert.equal(p.cli, "*");
		assert.equal(p.scripts.typecheck, "tsc --noEmit");
		const source = readFileSync(join(dir, "c8ctl-plugin.js"), "utf-8");
		assert.ok(source.startsWith("// @ts-check"));
		assert.match(
			source,
			/@type \{import\('@camunda8\/cli\/runtime'\)\.C8ctlPluginRuntime\}/,
		);
		const tsconfig = readJson(join(dir, "tsconfig.json"));
		const opts = tsconfig.compilerOptions;
		assert.ok(opts && typeof opts === "object");
		assert.equal(Object.fromEntries(Object.entries(opts)).checkJs, true);
	});
});
