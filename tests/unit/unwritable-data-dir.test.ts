/**
 * The CLI must start when the c8ctl data directory cannot be created:
 * commands that need no saved state work, and a command that writes state
 * fails with one actionable line instead of "Unexpected error" + stack.
 */

import assert from "node:assert";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";

const isRoot = process.getuid?.() === 0;
const skipPerms = process.platform === "win32" || isRoot;

describe("unwritable c8ctl data directory", () => {
	let base: string;

	before(() => {
		base = mkdtempSync(join(tmpdir(), "c8ctl-unwritable-"));
		writeFileSync(join(base, "afile"), "");
		mkdirSync(join(base, "ro"));
		chmodSync(join(base, "ro"), 0o500);
		chmodSync(base, 0o500);
	});

	after(() => {
		chmodSync(base, 0o700);
		chmodSync(join(base, "ro"), 0o700);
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

	test("--version works when profiles.json cannot be written in an existing directory", {
		skip: skipPerms,
	}, async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "ro") },
			"--version",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.strictEqual(r.stderr.trim(), "");
	});

	test("a session write in an existing read-only directory names C8CTL_DATA_DIR", {
		skip: skipPerms,
	}, async () => {
		const dir = join(base, "ro");
		const r = await c8WithEnv({ C8CTL_DATA_DIR: dir }, "output", "text");
		assert.strictEqual(r.status, 1);
		assert.match(r.stderr, /C8CTL_DATA_DIR/);
		assert.ok(r.stderr.includes(dir), r.stderr);
		assert.doesNotMatch(r.stderr, /EACCES: permission denied|\n\s+at /);
	});

	for (const mode of ["text", "json"] as const) {
		test(`a write failure is one stack-free diagnostic (${mode} output)`, {
			skip: skipPerms,
		}, async () => {
			const r = await c8WithEnv(
				{ C8CTL_DATA_DIR: join(base, "data"), C8CTL_OUTPUT_MODE: mode },
				"add",
				"profile",
				"x",
				"--baseUrl",
				"http://localhost:8080",
			);
			assert.strictEqual(r.status, 1);
			assert.match(r.stderr, /C8CTL_DATA_DIR/);
			assert.doesNotMatch(r.stderr, /--verbose|Failed to|stack|\n\s+at /);
			assert.strictEqual(
				r.stderr.match(/C8CTL_DATA_DIR/g)?.length,
				1,
				r.stderr,
			);
		});
	}

	test("list profiles works when a parent path is a file (ENOTDIR)", async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "afile", "data") },
			"list",
			"profiles",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.doesNotMatch(r.stderr, /Unexpected error/);
	});

	test("add profile names C8CTL_DATA_DIR when a parent path is a file", async () => {
		const dir = join(base, "afile", "data");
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
		assert.doesNotMatch(r.stderr, /Unexpected error|\n\s+at /);
	});
});
