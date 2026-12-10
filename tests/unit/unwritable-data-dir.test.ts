/**
 * The CLI must start when the c8ctl data directory cannot be created (#1047):
 * commands that need no saved state work, and a command that writes state
 * fails with one actionable line instead of "Unexpected error" + stack.
 */

import assert from "node:assert";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";

const isRoot = process.getuid?.() === 0;
const skipPerms = process.platform === "win32" || isRoot;

describe("unwritable c8ctl data directory (#1047)", () => {
	let base: string;

	before(() => {
		base = mkdtempSync(join(tmpdir(), "c8ctl-unwritable-"));
		writeFileSync(join(base, "afile"), "");
		chmodSync(base, 0o500);
	});

	after(() => {
		chmodSync(base, 0o700);
		rmSync(base, { recursive: true, force: true });
	});

	test("--version works when the data directory cannot be created (EACCES)", {
		skip: skipPerms,
	}, async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "data") },
			"--version",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.doesNotMatch(r.stderr, /Unexpected error/);
	});

	test("list profiles works when the data directory cannot be created", {
		skip: skipPerms,
	}, async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "data") },
			"list",
			"profiles",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.doesNotMatch(r.stderr, /Unexpected error/);
	});

	test("a write names the path and C8CTL_DATA_DIR without a stack trace", {
		skip: skipPerms,
	}, async () => {
		const dir = join(base, "data");
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: dir },
			"add",
			"profile",
			"x",
			"--baseUrl",
			"http://localhost:8080",
		);
		assert.strictEqual(r.status, 1);
		assert.match(r.stderr, /C8CTL_DATA_DIR/);
		assert.ok(r.stderr.includes(dir), r.stderr);
		assert.doesNotMatch(r.stderr, /Unexpected error|\n\s+at /);
	});

	test("--version works when a parent path is a file (ENOTDIR)", async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "afile", "data") },
			"--version",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.strictEqual(r.stderr.trim(), "");
	});
});
