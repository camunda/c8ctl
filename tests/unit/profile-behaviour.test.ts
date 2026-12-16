/**
 * CLI behavioural tests for profile and use commands.
 *
 * These tests exercise the full dispatch path by spawning the CLI
 * as a subprocess. They verify that profile listing and the use
 * command produce expected output and exit codes.
 */

import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { c8, c8WithEnv } from "../utils/cli.ts";

// ─── list profiles ──────────────────────────────────────────────────────────

describe("CLI behavioural: list profiles", () => {
	test("exits 0 and includes the built-in local profile", async () => {
		const result = await c8("list", "profiles");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(result.stdout.includes("local"), 'Expected "local" profile');
	});

	test("shows URL column header", async () => {
		const result = await c8("list", "profiles");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(result.stdout.includes("URL"), 'Expected "URL" column header');
	});

	test("with no profiles, hints at a command that exists", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-no-profiles-"));
		try {
			const env = {
				C8CTL_DATA_DIR: dataDir,
				C8CTL_MODELER_DIR: join(dataDir, "no-modeler"),
			};
			const removed = await c8WithEnv(env, "remove", "profile", "local");
			assert.strictEqual(removed.status, 0, `stderr: ${removed.stderr}`);
			const result = await c8WithEnv(env, "list", "profiles");
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes("c8ctl add profile <name> --baseUrl <cluster-url>"),
				`Expected the add profile hint, got: ${output}`,
			);
			assert.ok(!output.includes("profiles add"), output);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	describe("list flags", () => {
		async function withProfiles(
			run: (env: Record<string, string>) => Promise<void>,
		): Promise<void> {
			const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-list-flags-"));
			try {
				const env = {
					C8CTL_DATA_DIR: dataDir,
					C8CTL_MODELER_DIR: join(dataDir, "no-modeler"),
				};
				for (const name of ["b", "a", "c"]) {
					const added = await c8WithEnv(
						env,
						"add",
						"profile",
						name,
						"--baseUrl",
						`http://${name}/v2`,
					);
					assert.strictEqual(added.status, 0, `stderr: ${added.stderr}`);
				}
				await run(env);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		}

		function names(stdout: string): string[] {
			const rows: unknown = JSON.parse(stdout);
			assert.ok(Array.isArray(rows), stdout);
			return rows.map((row: { Name: string }) => row.Name);
		}

		test("--limit limits the profiles listed", async () => {
			await withProfiles(async (env) => {
				const result = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--limit",
					"2",
					"--json",
				);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				assert.strictEqual(names(result.stdout).length, 2);
			});
		});

		test("--all takes precedence over --limit", async () => {
			await withProfiles(async (env) => {
				const result = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--all",
					"--limit",
					"1",
					"--json",
				);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				assert.deepStrictEqual(names(result.stdout).sort(), [
					"a",
					"b",
					"c",
					"local",
				]);
			});
		});

		test("--sortBy with --asc and --desc sorts the profiles", async () => {
			await withProfiles(async (env) => {
				const asc = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--sortBy",
					"Name",
					"--asc",
					"--json",
				);
				assert.strictEqual(asc.status, 0, `stderr: ${asc.stderr}`);
				assert.deepStrictEqual(names(asc.stdout), ["a", "b", "c", "local"]);
				const desc = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--sortBy",
					"Name",
					"--desc",
					"--json",
				);
				assert.strictEqual(desc.status, 0, `stderr: ${desc.stderr}`);
				assert.deepStrictEqual(names(desc.stdout), ["local", "c", "b", "a"]);
			});
		});

		test("the active marker does not change the plain-name sort order", async () => {
			await withProfiles(async (env) => {
				// given: "local" is active; "* local" would sort first if the
				// marker were added before sorting
				const used = await c8WithEnv(env, "use", "profile", "local");
				assert.strictEqual(used.status, 0, `stderr: ${used.stderr}`);

				// when
				const asc = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--sortBy",
					"Name",
					"--asc",
					"--json",
				);

				// then
				assert.strictEqual(asc.status, 0, `stderr: ${asc.stderr}`);
				assert.deepStrictEqual(names(asc.stdout), ["a", "b", "c", "* local"]);
			});
		});

		test("the active marker does not change which rows --limit keeps", async () => {
			await withProfiles(async (env) => {
				// given
				const used = await c8WithEnv(env, "use", "profile", "local");
				assert.strictEqual(used.status, 0, `stderr: ${used.stderr}`);

				// when
				const limited = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--sortBy",
					"Name",
					"--asc",
					"--limit",
					"2",
					"--json",
				);
				const limitedDesc = await c8WithEnv(
					env,
					"list",
					"profiles",
					"--sortBy",
					"Name",
					"--desc",
					"--limit",
					"2",
					"--json",
				);

				// then
				assert.strictEqual(limited.status, 0, `stderr: ${limited.stderr}`);
				assert.deepStrictEqual(names(limited.stdout), ["a", "b"]);
				assert.strictEqual(
					limitedDesc.status,
					0,
					`stderr: ${limitedDesc.stderr}`,
				);
				assert.deepStrictEqual(names(limitedDesc.stdout), ["* local", "c"]);
			});
		});

		test("--between and --dateField are rejected", async () => {
			const between = await c8("list", "profiles", "--between", "2024-01-01..");
			assert.strictEqual(between.status, 1);
			assert.match(between.stderr, /profiles have no date fields/);
			const dateField = await c8("list", "profiles", "--dateField", "x");
			assert.strictEqual(dateField.status, 1);
			assert.match(dateField.stderr, /profiles have no date fields/);
		});
	});

	/**
	 * List profiles with a `modeler:Local` session, the given Modeler
	 * connections and c8ctl profiles; returns the names of the marked rows.
	 */
	async function listMarked(
		connections: object[],
		profiles: object[],
	): Promise<string[]> {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-active-marker-"));
		const dataDir = join(dir, "data");
		const modelerDir = join(dir, "modeler");
		mkdirSync(dataDir);
		mkdirSync(modelerDir);
		writeFileSync(
			join(modelerDir, "settings.json"),
			JSON.stringify({ "connectionManagerPlugin.c8connections": connections }),
		);
		writeFileSync(join(dataDir, "profiles.json"), JSON.stringify({ profiles }));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "json", activeProfile: "modeler:Local" }),
		);

		try {
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dataDir, C8CTL_MODELER_DIR: modelerDir },
				"list",
				"profiles",
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);

			const rows: { Name: string; URL: string }[] = JSON.parse(result.stdout);
			return rows
				.filter((row) => row.Name.startsWith("* "))
				.map((row) => `${row.Name} ${row.URL}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("marks the profile that took over the active modeler: connection", async () => {
		// when
		const marked = await listMarked(
			[
				{
					id: "connection-basic",
					name: "Local",
					targetType: "selfHosted",
					contactPoint: "http://localhost:8080/v2",
					authType: "none",
				},
			],
			[
				{
					name: "local-prof",
					baseUrl: "http://localhost:8080/v2",
					id: "connection-basic",
				},
			],
		);

		// then
		assert.deepStrictEqual(marked, ["* local-prof http://localhost:8080/v2"]);
	});

	test("marks the profile commands use when Modeler connections share a name", async () => {
		// when
		const marked = await listMarked(
			[
				{
					id: "c1",
					name: "Local",
					targetType: "selfHosted",
					contactPoint: "http://A/v2",
					authType: "none",
				},
				{
					id: "c2",
					name: "Local",
					targetType: "selfHosted",
					contactPoint: "http://B/v2",
					authType: "none",
				},
			],
			[{ name: "P", baseUrl: "http://P/v2", id: "c1" }],
		);

		// then
		assert.deepStrictEqual(marked, ["* P http://P/v2"]);
	});
});

// ─── use (without resource) ─────────────────────────────────────────────────

describe("CLI behavioural: use command", () => {
	test("exits 1 and shows available resources when no resource given", async () => {
		const result = await c8("use");
		assert.strictEqual(result.status, 1, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("profile") || result.stderr.includes("profile"),
			'Expected "profile" in available resources',
		);
	});
});

// ─── unknown profile ────────────────────────────────────────────────────────

describe("CLI behavioural: unknown profile", () => {
	test("open fails when --profile does not exist", async () => {
		// when
		const result = await c8("open", "operate", "--profile", "nonexistent");

		// then
		assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
		assert.ok(
			`${result.stdout}${result.stderr}`.includes(
				"Profile 'nonexistent' not found",
			),
		);
	});

	test("list fails when --profile does not exist", async () => {
		// when
		const result = await c8(
			"list",
			"process-instances",
			"--profile",
			"nonexistent",
			"--dry-run",
		);

		// then
		assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
		assert.ok(
			`${result.stdout}${result.stderr}`.includes(
				"Profile 'nonexistent' not found",
			),
		);
	});

	test("list fails when --profile is empty", async () => {
		// when
		const result = await c8(
			"list",
			"process-instances",
			"--profile=",
			"--dry-run",
		);

		// then
		assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
		assert.ok(
			`${result.stdout}${result.stderr}`.includes(
				"Profile name must not be empty",
			),
		);
	});

	test("list fails when the active session profile no longer exists", async () => {
		// given
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-stale-profile-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "json", activeProfile: "ghost" }),
		);

		try {
			// when
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dataDir },
				"list",
				"process-instances",
				"--dry-run",
			);

			// then
			assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
			assert.ok(
				`${result.stdout}${result.stderr}`.includes(
					"Profile 'ghost' not found",
				),
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

// ─── renamed active profile ─────────────────────────────────────────────────

describe("CLI behavioural: renamed active profile", () => {
	const RENAMED = "Active profile 'prod' was renamed to 'Production EU'.";

	/** A data dir whose session points at `prod`, renamed since by its id. */
	function renamedProfileDataDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-renamed-profile-"));
		writeFileSync(
			join(dir, "profiles.json"),
			JSON.stringify({
				profiles: [
					{
						id: "p1",
						name: "Production EU",
						baseUrl: "https://prod.example.com",
					},
				],
			}),
		);
		writeFileSync(
			join(dir, "session.json"),
			JSON.stringify({
				activeProfile: "prod",
				activeProfileId: "p1",
				outputMode: "text",
			}),
		);
		return dir;
	}

	test("prints the rename to stderr", async () => {
		const dir = renamedProfileDataDir();
		try {
			// when
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"which",
				"profile",
			);

			// then
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.deepStrictEqual(
				{
					stdout: result.stdout.trim(),
					stderr: result.stderr.includes(RENAMED),
				},
				{ stdout: "Production EU", stderr: true },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("prints the rename as JSON with --json", async () => {
		const dir = renamedProfileDataDir();
		try {
			// when
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"which",
				"profile",
				"--json",
			);

			// then
			assert.ok(
				result.stderr
					.split("\n")
					.some(
						(line) =>
							line === JSON.stringify({ status: "info", message: RENAMED }),
					),
				`stderr: ${result.stderr}`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("prints no rename with --quiet", async () => {
		const dir = renamedProfileDataDir();
		try {
			// when
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"which",
				"profile",
				"--quiet",
			);

			// then
			assert.ok(!`${result.stdout}${result.stderr}`.includes("renamed"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("prints the rename only once", async () => {
		const dir = renamedProfileDataDir();
		try {
			// given
			await c8WithEnv({ C8CTL_DATA_DIR: dir }, "which", "profile");

			// when
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"which",
				"profile",
			);

			// then
			assert.ok(!result.stderr.includes("renamed"), `stderr: ${result.stderr}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ─── remove profile --none ──────────────────────────────────────────────────

describe("CLI behavioural: remove profile --none", () => {
	function dataDirWithActive(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-remove-none-"));
		writeFileSync(
			join(dir, "profiles.json"),
			JSON.stringify({
				profiles: [{ name: "dev", baseUrl: "https://dev.example.com" }],
			}),
		);
		writeFileSync(
			join(dir, "session.json"),
			JSON.stringify({ activeProfile: "dev", outputMode: "text" }),
		);
		return dir;
	}

	test("clears the active profile and keeps the profile", async () => {
		const dir = dataDirWithActive();
		try {
			// when
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"remove",
				"profile",
				"--none",
			);
			const which = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"which",
				"profile",
			);
			const list = await c8WithEnv({ C8CTL_DATA_DIR: dir }, "list", "profiles");

			// then
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.ok(
				`${result.stdout}${result.stderr}`.includes("Session profile cleared"),
			);
			assert.ok(!which.stdout.includes("dev"), `which: ${which.stdout}`);
			assert.ok(list.stdout.includes("dev"), `list: ${list.stdout}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails when combined with a profile name", async () => {
		const dir = dataDirWithActive();
		try {
			const result = await c8WithEnv(
				{ C8CTL_DATA_DIR: dir },
				"remove",
				"profile",
				"dev",
				"--none",
			);
			assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
