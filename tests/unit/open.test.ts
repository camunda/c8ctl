/**
 * Unit tests for the open command
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	deriveAppUrl,
	getBrowserCommand,
	OPEN_APPS,
	validateOpenAppOptions,
} from "../../src/utils/command-local/open-helpers.ts";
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
		const windowsArgs = ["/d", "/s", "/c", 'start "" "%C8CTL_OPEN_URL%"'];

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

		test("returns cmd.exe on Windows", () => {
			const { command, args, windowsVerbatimArguments } = getBrowserCommand(
				url,
				"win32",
			);
			assert.strictEqual(command, "cmd.exe");
			assert.strictEqual(windowsVerbatimArguments, true);
			assert.deepStrictEqual(args, windowsArgs);
		});

		test("returns cmd.exe on WSL (WSL_DISTRO_NAME)", () => {
			const { command, args, windowsVerbatimArguments } = getBrowserCommand(
				url,
				"linux",
				{
					WSL_DISTRO_NAME: "Ubuntu",
				},
			);
			assert.strictEqual(command, "cmd.exe");
			assert.strictEqual(windowsVerbatimArguments, true);
			assert.deepStrictEqual(args, windowsArgs);
		});

		test("returns cmd.exe on WSL (WSL_INTEROP)", () => {
			const { command, args, windowsVerbatimArguments } = getBrowserCommand(
				url,
				"linux",
				{
					WSL_INTEROP: "/run/WSL/1_interop",
				},
			);
			assert.strictEqual(command, "cmd.exe");
			assert.strictEqual(windowsVerbatimArguments, true);
			assert.deepStrictEqual(args, windowsArgs);
		});

		test("exports the launcher URL through WSLENV and preserves existing entries", () => {
			const cases: Array<{
				env: Record<string, string | undefined>;
				expectedWslEnv: string;
			}> = [
				{
					env: { WSL_DISTRO_NAME: "Ubuntu" },
					expectedWslEnv: "C8CTL_OPEN_URL/w",
				},
				{
					env: {
						WSL_INTEROP: "/run/WSL/1_interop",
						WSLENV: "PATH/l:DISPLAY",
					},
					expectedWslEnv: "PATH/l:DISPLAY:C8CTL_OPEN_URL/w",
				},
				{
					env: {
						WSL_DISTRO_NAME: "Ubuntu",
						WSLENV: "C8CTL_OPEN_URL/u:DISPLAY",
					},
					expectedWslEnv: "DISPLAY:C8CTL_OPEN_URL/w",
				},
				{
					env: {
						WSL_DISTRO_NAME: "Ubuntu",
						WSLENV: "C8CTL_OPEN_URL/w:DISPLAY",
					},
					expectedWslEnv: "DISPLAY:C8CTL_OPEN_URL/w",
				},
				{
					env: {
						WSL_DISTRO_NAME: "Ubuntu",
						WSLENV: "C8CTL_OPEN_URL/lp:C8CTL_OPEN_URL/u:DISPLAY",
					},
					expectedWslEnv: "DISPLAY:C8CTL_OPEN_URL/w",
				},
			];

			for (const { env, expectedWslEnv } of cases) {
				const { command, spawnEnv } = getBrowserCommand(url, "linux", env);
				assert.strictEqual(command, "cmd.exe");
				assert.strictEqual(spawnEnv?.WSLENV, expectedWslEnv);
			}

			const { spawnEnv } = getBrowserCommand(url, "win32", {
				WSLENV: "PATH/l",
			});
			assert.strictEqual(spawnEnv?.WSLENV, "PATH/l");
		});

		test("preserves query parameters in Windows and WSL login URLs", () => {
			const loginUrl =
				"https://llm.example.com/login?redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcallback&state=state&code_challenge=challenge";

			for (const { command, args, windowsVerbatimArguments, spawnEnv } of [
				getBrowserCommand(loginUrl, "win32"),
				getBrowserCommand(loginUrl, "linux", {
					WSL_DISTRO_NAME: "Ubuntu",
				}),
			]) {
				assert.strictEqual(command, "cmd.exe");
				assert.strictEqual(windowsVerbatimArguments, true);
				assert.deepStrictEqual(args, windowsArgs);
				assert.strictEqual(spawnEnv?.C8CTL_OPEN_URL, loginUrl);
			}
		});

		test("preserves percent-encoded UTF-8 URL paths on Windows and WSL", () => {
			const encodedUrl = "https://cluster.example/%C3%A9/v2";
			for (const { command, args, spawnEnv } of [
				getBrowserCommand(encodedUrl, "win32"),
				getBrowserCommand(encodedUrl, "linux", {
					WSL_DISTRO_NAME: "Ubuntu",
				}),
			]) {
				assert.strictEqual(command, "cmd.exe");
				assert.deepStrictEqual(args, windowsArgs);
				assert.strictEqual(spawnEnv?.C8CTL_OPEN_URL, encodedUrl);
			}
		});

		test("keeps percent-delimited URL data out of the cmd.exe command text", () => {
			const variableLikeUrl = "https://llm.example.com/login?next=%PATH%";
			const { args, spawnEnv } = getBrowserCommand(variableLikeUrl, "win32");
			assert.deepStrictEqual(args, windowsArgs);
			assert.strictEqual(spawnEnv?.C8CTL_OPEN_URL, variableLikeUrl);
		});

		test("rejects Windows URLs that cannot be quoted safely for cmd.exe", () => {
			for (const unsafeUrl of [
				'https://llm.example.com/login?next="&calc.exe',
				"https://llm.example.com/login?next=first\rsecond",
				"https://llm.example.com/login?next=first\nsecond",
				"https://llm.example.com/login?next=first\0second",
			]) {
				assert.throws(
					() => getBrowserCommand(unsafeUrl, "win32"),
					/cannot be passed safely to cmd\.exe/,
				);
			}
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
					timeout: 5000,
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
					timeout: 5000,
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
					timeout: 5000,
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
						timeout: 5000,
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
