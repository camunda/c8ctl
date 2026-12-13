import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	isHomebrewPath,
	upgradeCommand,
} from "../../src/core/install-method.ts";

describe("install method detection", () => {
	test("a script inside Homebrew's c8ctl keg is a Homebrew install", () => {
		assert.equal(
			isHomebrewPath(
				"/opt/homebrew/Cellar/c8ctl/4.6.1/libexec/lib/node_modules/@camunda8/cli/dist/index.js",
			),
			true,
		);
	});

	test("an npm global install is not a Homebrew install", () => {
		assert.equal(
			isHomebrewPath("/usr/local/lib/node_modules/@camunda8/cli/dist/index.js"),
			false,
		);
		assert.equal(isHomebrewPath(undefined), false);
	});

	test("a bin symlink into the keg resolves to a Homebrew install", (t) => {
		if (process.platform === "win32") return t.skip("symlinks");
		const root = mkdtempSync(join(tmpdir(), "c8ctl-brew-"));
		const keg = join(root, "Cellar", "c8ctl", "1.0.0", "libexec");
		mkdirSync(keg, { recursive: true });
		writeFileSync(join(keg, "index.js"), "");
		mkdirSync(join(root, "bin"));
		symlinkSync(join(keg, "index.js"), join(root, "bin", "c8ctl"));
		assert.equal(isHomebrewPath(join(root, "bin", "c8ctl")), true);
	});
});

describe("upgradeCommand", () => {
	test("Homebrew, stable", () => {
		assert.equal(upgradeCommand("latest", true), "'brew upgrade c8ctl'.");
	});
	test("Homebrew, alpha", () => {
		const msg = upgradeCommand("alpha", true);
		assert.match(msg, /npm install -g @camunda8\/cli@alpha/);
		assert.match(msg, /Homebrew formula follows stable releases/);
	});
	test("npm, stable", () => {
		const msg = upgradeCommand("latest", false);
		assert.match(msg, /^'npm install -g @camunda8\/cli@latest'\. /);
		assert.match(msg, /EACCES/);
		assert.doesNotMatch(msg, /brew/);
	});
	test("npm, alpha", () => {
		assert.match(
			upgradeCommand("alpha", false),
			/^'npm install -g @camunda8\/cli@alpha'\. /,
		);
	});
});
