/**
 * Unit tests for the open command
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	cannotDeriveAppUrlMessage,
	deriveAppUrl,
	getBrowserCommand,
	OPEN_APPS,
	openingAppMessage,
	validateOpenAppOptions,
} from "../../src/utils/command-local/open-helpers.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { mockProcessExit } from "../utils/mocks.ts";

const CLI_ENTRY = join(process.cwd(), "src", "index.ts");

describe("open command", () => {
	describe("deriveAppUrl", () => {
		test("strips /v2 suffix from self-hosted base URL", () => {
			assert.strictEqual(
				deriveAppUrl("http://localhost:8080/v2", "operate"),
				"http://localhost:8080/operate",
			);
		});

		test("strips /v2/ (with trailing slash) from base URL", () => {
			assert.strictEqual(
				deriveAppUrl("http://localhost:8080/v2/", "operate"),
				"http://localhost:8080/operate",
			);
		});

		test("strips /v1 suffix", () => {
			assert.strictEqual(
				deriveAppUrl("http://localhost:8080/v1", "tasklist"),
				"http://localhost:8080/tasklist",
			);
		});

		test("returns null for URL without version suffix", () => {
			assert.strictEqual(
				deriveAppUrl("http://localhost:8080", "modeler"),
				null,
			);
		});

		test("returns null for URL with trailing slash but no version suffix", () => {
			assert.strictEqual(
				deriveAppUrl("http://localhost:8080/", "optimize"),
				null,
			);
		});

		test("returns null for Cloud-style URLs", () => {
			assert.strictEqual(
				deriveAppUrl("https://bru-2.zeebe.camunda.io/abc-123", "operate"),
				null,
				"Cloud URLs should not be supported",
			);
		});

		test("works with https and custom port", () => {
			assert.strictEqual(
				deriveAppUrl("https://camunda.example.com:443/v2", "operate"),
				"https://camunda.example.com:443/operate",
			);
		});

		test("produces correct URL for each supported app", () => {
			for (const app of OPEN_APPS) {
				const url = deriveAppUrl("http://localhost:8080/v2", app);
				assert.strictEqual(
					url,
					`http://localhost:8080/${app}`,
					`expected correct URL for ${app}`,
				);
			}
		});
	});

	describe("getBrowserCommand", () => {
		const url = "http://localhost:8080/operate";

		test("returns xdg-open on Linux", () => {
			const { command, args } = getBrowserCommand(url, "linux", {});
			assert.strictEqual(command, "xdg-open");
			assert.deepStrictEqual(args, [url]);
		});

		test("returns open on macOS", () => {
			const { command, args } = getBrowserCommand(url, "darwin");
			assert.strictEqual(command, "open");
			assert.deepStrictEqual(args, [url]);
		});

		test("returns rundll32.exe on Windows", () => {
			const { command, args } = getBrowserCommand(url, "win32");
			assert.strictEqual(command, "rundll32.exe");
			assert.deepStrictEqual(args, ["url.dll,FileProtocolHandler", url]);
		});

		test("returns rundll32.exe on WSL (WSL_DISTRO_NAME)", () => {
			const { command, args } = getBrowserCommand(url, "linux", {
				WSL_DISTRO_NAME: "Ubuntu",
			});
			assert.strictEqual(command, "rundll32.exe");
			assert.deepStrictEqual(args, ["url.dll,FileProtocolHandler", url]);
		});

		test("returns rundll32.exe on WSL (WSL_INTEROP)", () => {
			const { command, args } = getBrowserCommand(url, "linux", {
				WSL_INTEROP: "/run/WSL/1_interop",
			});
			assert.strictEqual(command, "rundll32.exe");
			assert.deepStrictEqual(args, ["url.dll,FileProtocolHandler", url]);
		});

		test("defaults to xdg-open for unknown platforms", () => {
			// biome-ignore lint/plugin: narrowing unknown platform string to NodeJS.Platform for test
			const platform = "freebsd" as NodeJS.Platform;
			const { command, args } = getBrowserCommand(url, platform, {});
			assert.strictEqual(command, "xdg-open");
			assert.deepStrictEqual(args, [url]);
		});
	});

	describe("OPEN_APPS", () => {
		test("contains all expected apps", () => {
			assert.deepStrictEqual(
				[...OPEN_APPS],
				["operate", "tasklist", "modeler", "optimize"],
			);
		});
	});

	describe("openApp", () => {
		let consoleLogSpy: string[];
		let consoleErrorSpy: string[];
		let originalLog: typeof console.log;
		let originalError: typeof console.error;
		let restoreExit: () => void;
		let exitCode: number | undefined;

		beforeEach(() => {
			consoleLogSpy = [];
			consoleErrorSpy = [];
			originalLog = console.log;
			originalError = console.error;
			exitCode = undefined;

			console.log = (...args: unknown[]) => {
				consoleLogSpy.push(args.join(" "));
			};
			console.error = (...args: unknown[]) => {
				consoleErrorSpy.push(args.join(" "));
			};
			restoreExit = mockProcessExit((code) => {
				exitCode = typeof code === "number" ? code : undefined;
				throw new Error(`process.exit(${code})`);
			});
		});

		afterEach(() => {
			console.log = originalLog;
			console.error = originalError;
			restoreExit();
		});

		test("exits with error when app is undefined", async () => {
			try {
				validateOpenAppOptions(undefined, {});
				assert.fail("Should have thrown");
			} catch (e) {
				assert.ok(e instanceof Error && e.message.includes("process.exit(1)"));
				assert.strictEqual(exitCode, 1);
			}
			const errorOutput = consoleErrorSpy.join("\n");
			assert.ok(errorOutput.includes("Application"));
			assert.ok(errorOutput.includes("required"));
		});

		test("exits with error for invalid app name", async () => {
			try {
				validateOpenAppOptions("console", {});
				assert.fail("Should have thrown");
			} catch (e) {
				assert.ok(e instanceof Error && e.message.includes("process.exit(1)"));
				assert.strictEqual(exitCode, 1);
			}
			const errorOutput = consoleErrorSpy.join("\n");
			assert.ok(errorOutput.includes("Unknown application 'console'"));
		});

		test("shows usage hint on invalid app", async () => {
			try {
				validateOpenAppOptions("invalid", {});
			} catch {
				/* expected */
			}
			const allOutput = consoleLogSpy.join("\n") + consoleErrorSpy.join("\n");
			assert.ok(
				allOutput.includes("Usage: c8 open <app>") ||
					allOutput.includes("c8 open <app>"),
				`Expected usage hint, got:\nstdout: ${consoleLogSpy.join("\n")}\nstderr: ${consoleErrorSpy.join("\n")}`,
			);
		});

		test("accepts valid app names", () => {
			for (const app of OPEN_APPS) {
				const result = validateOpenAppOptions(app, { profile: "test" });
				assert.strictEqual(result.app, app);
				assert.strictEqual(result.profile, "test");
			}
		});
	});

	describe("CLI integration", () => {
		test("c8 open with no app shows available apps", () => {
			const result = spawnSync(
				"node",
				["--experimental-strip-types", CLI_ENTRY, "open"],
				{
					encoding: "utf-8",
					timeout: DEFAULT_CLI_TIMEOUT,
					env: {
						...process.env,
						C8CTL_DATA_DIR: join(tmpdir(), `c8ctl-open-${Date.now()}`),
					},
				},
			);

			const output = (result.stdout ?? "") + (result.stderr ?? "");
			assert.ok(
				output.includes("Usage: c8ctl open"),
				`Expected usage message, got: ${output}`,
			);
			assert.strictEqual(
				result.status,
				1,
				"Should exit with non-zero status for missing resource",
			);
		});

		test("c8 open with invalid app shows error", () => {
			const result = spawnSync(
				"node",
				["--experimental-strip-types", CLI_ENTRY, "open", "console"],
				{
					encoding: "utf-8",
					timeout: DEFAULT_CLI_TIMEOUT,
					env: {
						...process.env,
						C8CTL_DATA_DIR: join(tmpdir(), `c8ctl-open-${Date.now()}`),
					},
				},
			);

			const output = (result.stdout ?? "") + (result.stderr ?? "");
			assert.ok(
				output.includes("Unknown application 'console'"),
				`Expected error message, got: ${output}`,
			);
			assert.notStrictEqual(result.status, 0);
		});

		test("c8 open fails with clear message for Cloud-style base URLs", () => {
			const result = spawnSync(
				"node",
				[
					"--experimental-strip-types",
					CLI_ENTRY,
					"open",
					"operate",
					"--dry-run",
				],
				{
					encoding: "utf-8",
					timeout: DEFAULT_CLI_TIMEOUT,
					env: {
						...process.env,
						C8CTL_DATA_DIR: join(tmpdir(), `c8ctl-open-${Date.now()}`),
						CAMUNDA_BASE_URL: "https://bru-2.zeebe.camunda.io/abc-123",
					},
				},
			);

			const output = (result.stdout ?? "") + (result.stderr ?? "");
			assert.ok(
				output.includes("Cannot derive"),
				`Expected Cloud URL error, got: ${output}`,
			);
			assert.ok(
				output.includes("self-managed"),
				`Expected self-managed hint, got: ${output}`,
			);
			assert.notStrictEqual(result.status, 0);
		});

		for (const app of OPEN_APPS) {
			test(`c8 open ${app} --dry-run prints the derived URL`, () => {
				const result = spawnSync(
					"node",
					["--experimental-strip-types", CLI_ENTRY, "open", app, "--dry-run"],
					{
						encoding: "utf-8",
						timeout: DEFAULT_CLI_TIMEOUT,
						env: {
							...process.env,
							C8CTL_DATA_DIR: join(tmpdir(), `c8ctl-open-${Date.now()}`),
							CAMUNDA_BASE_URL: "http://test-host:8080/v2",
						},
					},
				);

				const output = (result.stdout ?? "") + (result.stderr ?? "");
				assert.ok(
					output.includes(`http://test-host:8080/${app}`),
					`Expected derived URL for ${app}, got: ${output}`,
				);
			});
		}
	});
});

describe("feedback command", () => {
	test("c8 feedback --dry-run prints the URL and does not open the browser", {
		skip: process.platform === "win32",
	}, () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-feedback-"));
		const marker = join(dir, "opened");
		// Record opener spawns synchronously inside the CLI process: openUrl
		// detaches and unref()s the child, so a marker written by the child
		// itself could land after the CLI exits.
		const preload = join(dir, "record-spawn.cjs");
		writeFileSync(
			preload,
			[
				'const cp = require("node:child_process");',
				'const fs = require("node:fs");',
				'const { syncBuiltinESMExports } = require("node:module");',
				"const original = cp.spawn;",
				"cp.spawn = function (command, ...rest) {",
				'\tif (["open", "xdg-open", "cmd", "cmd.exe", "start", "rundll32.exe"].includes(String(command).split(/[\\\\/]/).pop().toLowerCase())) {',
				`\t\tfs.writeFileSync(${JSON.stringify(marker)}, String(command));`,
				"\t}",
				"\treturn original.call(this, command, ...rest);",
				"};",
				"syncBuiltinESMExports();",
				"",
			].join("\n"),
		);
		for (const name of ["open", "xdg-open"]) {
			const script = join(dir, name);
			writeFileSync(script, "#!/bin/sh\nexit 0\n");
			chmodSync(script, 0o755);
		}
		try {
			const result = spawnSync(
				process.execPath,
				[
					"--require",
					preload,
					"--experimental-strip-types",
					CLI_ENTRY,
					"feedback",
					"--dry-run",
				],
				{
					encoding: "utf-8",
					timeout: DEFAULT_CLI_TIMEOUT,
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH ?? ""}`,
						C8CTL_DATA_DIR: join(dir, "data"),
					},
				},
			);
			const output = (result.stdout ?? "") + (result.stderr ?? "");
			assert.strictEqual(result.status, 0, output);
			assert.ok(
				output
					.split(/\s+/)
					.some((token) =>
						token.startsWith("https://github.com/camunda/c8ctl/issues"),
					),
				output,
			);
			assert.ok(!existsSync(marker), "browser opener was spawned");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("open messages show only scheme, host and path", () => {
	test("openingAppMessage leaves out user info, query and fragment", () => {
		assert.strictEqual(
			openingAppMessage("operate", "http://u:pw@host:8080/operate?t=1#f"),
			"Opening operate at: http://host:8080/operate",
		);
	});

	test("cannotDeriveAppUrlMessage hides an unparseable base URL", () => {
		const msg = cannotDeriveAppUrlMessage(
			"operate",
			"http://u:12345?x@host/v2",
		);
		assert.ok(msg.includes("<URL not shown>"), msg);
		assert.ok(!msg.includes("12345"), msg);
	});
});
