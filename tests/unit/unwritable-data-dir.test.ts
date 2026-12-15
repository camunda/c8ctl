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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isC8ctlError } from "../../src/core/c8ctl-error.ts";
import { addProfile } from "../../src/services/profiles.ts";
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
		if (process.platform !== "win32") {
			symlinkSync(join(base, "missing-target"), join(base, "dangling"));
		}
		mkdirSync(join(base, "locked", "data"), { recursive: true });
		chmodSync(join(base, "locked"), 0o000);
		chmodSync(base, 0o500);
	});

	after(() => {
		chmodSync(base, 0o700);
		chmodSync(join(base, "ro"), 0o700);
		chmodSync(join(base, "locked"), 0o700);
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

	// The seeding warning ran before --json/--quiet applied and
	// duplicated the single data-dir-unavailable line.
	for (const [mode, name] of [
		[0o000, "chmod 000"],
		[0o400, "chmod 400: listable but not traversable"],
	] as const)
		describe(`an unreadable data directory (${name})`, () => {
			const dir = () => join(base, `ro-unreadable-${mode.toString(8)}`);
			before(() => {
				if (skipPerms) return;
				chmodSync(base, 0o700);
				mkdirSync(dir());
				chmodSync(dir(), mode);
				chmodSync(base, 0o500);
			});
			after(() => {
				if (skipPerms) return;
				chmodSync(dir(), 0o700);
			});

			test("--json: stderr carries only the JSON error line", {
				skip: skipPerms,
			}, async () => {
				const r = await c8WithEnv(
					{ C8CTL_DATA_DIR: dir() },
					"list",
					"profiles",
					"--json",
				);
				assert.strictEqual(r.status, 1, r.stderr);
				const lines = r.stderr.trim().split("\n");
				assert.strictEqual(lines.length, 1, r.stderr);
				assert.strictEqual(JSON.parse(lines[0]).code, "data-dir-unavailable");
			});

			test("--version --json prints no plain-text warning", {
				skip: skipPerms,
			}, async () => {
				const r = await c8WithEnv(
					{ C8CTL_DATA_DIR: dir() },
					"--version",
					"--json",
				);
				assert.strictEqual(r.status, 0, r.stderr);
				assert.doesNotMatch(r.stderr, /Skipping default-profile seeding/);
			});

			test("text mode prints a single error line", {
				skip: skipPerms,
			}, async () => {
				const r = await c8WithEnv(
					{ C8CTL_DATA_DIR: dir() },
					"list",
					"profiles",
				);
				assert.strictEqual(r.status, 1, r.stderr);
				assert.strictEqual(r.stderr.trim().split("\n").length, 1, r.stderr);
			});
		});

	// A state file that cannot be read inside a readable directory still
	// explains why seeding was skipped, rendered in the active output mode.
	describe("a readable data directory with an unreadable state file", () => {
		const dir = () => join(base, "bad-state");
		before(() => {
			chmodSync(base, 0o700);
			mkdirSync(join(dir(), "state.json"), { recursive: true });
			chmodSync(base, 0o500);
		});

		test("text mode warns about the skipped seeding", async () => {
			const r = await c8WithEnv({ C8CTL_DATA_DIR: dir() }, "--version");
			assert.match(r.stderr, /Skipping default-profile seeding: cannot read /);
		});

		test("post-verb --json renders the warning as JSON", async () => {
			const r = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir() },
				"list",
				"profiles",
				"--json",
			);
			const warning = r.stderr
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l))
				.find((o) => o.status === "warning");
			assert.match(warning?.message ?? "", /Skipping default-profile seeding/);
		});

		test("C8CTL_OUTPUT_MODE=json renders the warning as JSON", async () => {
			const r = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir(), C8CTL_OUTPUT_MODE: "json" },
				"list",
				"profiles",
			);
			const warning = r.stderr
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l))
				.find((o) => o.status === "warning");
			assert.match(warning?.message ?? "", /Skipping default-profile seeding/);
		});

		test("--quiet suppresses the warning", async () => {
			const r = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir() },
				"list",
				"profiles",
				"--quiet",
			);
			assert.doesNotMatch(r.stderr, /Skipping default-profile seeding/);
		});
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

	test("--version works when C8CTL_DATA_DIR is a dangling symlink", {
		skip: process.platform === "win32",
	}, async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "dangling") },
			"--version",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.strictEqual(r.stderr.trim(), "");
	});

	test("add profile names C8CTL_DATA_DIR when C8CTL_DATA_DIR is a dangling symlink", {
		skip: skipPerms,
	}, async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "dangling") },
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

	test("add profile names C8CTL_DATA_DIR when a parent cannot be traversed", {
		skip: skipPerms,
	}, async () => {
		const dir = join(base, "locked", "data");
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

	test("list profiles rejects an untraversable profile store instead of listing none", {
		skip: skipPerms,
	}, async () => {
		const r = await c8WithEnv(
			{ C8CTL_DATA_DIR: join(base, "locked", "data") },
			"list",
			"profiles",
		);
		assert.strictEqual(r.status, 1, r.stdout);
		assert.match(r.stderr, /C8CTL_DATA_DIR/);
	});

	for (const [label, sub] of [
		["cannot be created", ["data"]],
		["is not traversable", ["locked", "data"]],
		["is under a regular file", ["afile", "data"]],
	] as const) {
		test(`profile service throws data-dir-unavailable when ctx.dataDir ${label}`, {
			skip: skipPerms,
		}, async () => {
			const dataDir = join(base, ...sub);
			await assert.rejects(
				addProfile(
					{ profile: { name: "x", baseUrl: "http://localhost:8080" } },
					{ dataDir },
				),
				(err: unknown) => {
					assert.ok(isC8ctlError(err), String(err));
					assert.strictEqual(err.code, "data-dir-unavailable");
					assert.ok(typeof err.details?.fsCode === "string");
					assert.ok(err.cause !== undefined);
					assert.doesNotMatch(err.message, /C8CTL_DATA_DIR/);
					return true;
				},
			);
		});
	}
});
