/**
 * Unit tests for the cluster plugin: secrets
 */

import assert from "node:assert";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
	C8RUN_BINARY,
	installNetworkGuard,
	plugin,
} from "../utils/cluster-plugin.ts";
import { mockProcessExit } from "../utils/mocks.ts";

installNetworkGuard();

describe("Cluster Plugin – parseSecretsArgs", () => {
	test("returns the tail unchanged when there is no --c8-version", () => {
		const result = plugin.parseSecretsArgs(["set", "API_KEY"]);
		assert.deepStrictEqual(result, {
			version: null,
			passthrough: ["set", "API_KEY"],
		});
	});

	test("strips a leading --c8-version and its value", () => {
		const result = plugin.parseSecretsArgs(["--c8-version", "8.10", "list"]);
		assert.deepStrictEqual(result, { version: "8.10", passthrough: ["list"] });
	});

	test("strips a leading --c8-version=<value> form", () => {
		const result = plugin.parseSecretsArgs(["--c8-version=8.10", "list"]);
		assert.deepStrictEqual(result, { version: "8.10", passthrough: ["list"] });
	});

	test("throws when --c8-version=<value> has an empty value", () => {
		assert.throws(
			() => plugin.parseSecretsArgs(["--c8-version=", "list"]),
			/Missing value for --c8-version/,
		);
	});

	test("leaves a non-leading --c8-version untouched", () => {
		const result = plugin.parseSecretsArgs(["list", "--c8-version", "8.10"]);
		assert.deepStrictEqual(result, {
			version: null,
			passthrough: ["list", "--c8-version", "8.10"],
		});
	});

	test("forwards an unknown verb unchanged (no c8ctl-side allowlist)", () => {
		const result = plugin.parseSecretsArgs(["doctor"]);
		assert.deepStrictEqual(result, { version: null, passthrough: ["doctor"] });
	});

	test("throws on an empty tail", () => {
		assert.throws(
			() => plugin.parseSecretsArgs([]),
			/usage: c8ctl cluster secrets/,
		);
	});

	test("throws when --c8-version has no value", () => {
		assert.throws(
			() => plugin.parseSecretsArgs(["--c8-version"]),
			/Missing value for --c8-version/,
		);
	});

	test("throws when --c8-version's value looks like a flag", () => {
		assert.throws(
			() => plugin.parseSecretsArgs(["--c8-version", "--stdin"]),
			/Missing value for --c8-version/,
		);
	});
});

describe("Cluster Plugin – resolveSecretsPaths", () => {
	test("absolutizes a relative import file against cwd", () => {
		const result = plugin.resolveSecretsPaths(["import", "./secrets.env"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, [
			"import",
			resolve("/home/user/project", "./secrets.env"),
		]);
	});

	test("leaves '-' (stdin) untouched for import", () => {
		const result = plugin.resolveSecretsPaths(["import", "-"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, ["import", "-"]);
	});

	test("leaves an already-absolute import path untouched", () => {
		const result = plugin.resolveSecretsPaths(["import", "/already/abs.env"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, ["import", "/already/abs.env"]);
	});

	test("leaves non-import verbs untouched", () => {
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user/project",
			env: {},
		});
		assert.deepStrictEqual(result.passthrough, ["list"]);
	});

	test("absolutizes a relative C8RUN_SECRETS_DIR without mutating the input env", () => {
		const env = { C8RUN_SECRETS_DIR: ".secrets" };
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user",
			env,
		});
		assert.strictEqual(
			result.env.C8RUN_SECRETS_DIR,
			resolve("/home/user", ".secrets"),
		);
		assert.strictEqual(
			env.C8RUN_SECRETS_DIR,
			".secrets",
			"input env must not be mutated",
		);
	});

	test("leaves an already-absolute C8RUN_SECRETS_DIR untouched", () => {
		const env = { C8RUN_SECRETS_DIR: "/abs/secrets" };
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user",
			env,
		});
		assert.strictEqual(result.env.C8RUN_SECRETS_DIR, "/abs/secrets");
	});

	test("returns the same env reference when there is nothing to resolve", () => {
		const env = {};
		const result = plugin.resolveSecretsPaths(["list"], {
			cwd: "/home/user",
			env,
		});
		assert.strictEqual(result.env, env);
	});
});

describe("Cluster Plugin – selectSecretsVersion", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("an explicit version always wins", async () => {
		const result = await plugin.selectSecretsVersion(tempDir, {
			explicit: "8.9.0-alpha5",
		});
		assert.strictEqual(result, "8.9.0-alpha5");
	});

	test("rejects an invalid explicit version", async () => {
		await assert.rejects(
			() => plugin.selectSecretsVersion(tempDir, { explicit: "../evil" }),
			/Invalid version string/,
		);
	});

	test("prefers the currently running cluster's version over installed ones", async () => {
		writeFileSync(join(tempDir, "cluster.active"), "running");
		writeFileSync(join(tempDir, "cluster.version"), "8.9.0-alpha5");
		mkdirSync(join(tempDir, "c8run-8.10"), { recursive: true });
		const runningDir = join(
			tempDir,
			"c8run-8.9.0-alpha5",
			"c8run-8.9.0-alpha5.1",
		);
		mkdirSync(runningDir, { recursive: true });
		writeFileSync(join(runningDir, "camunda.process"), String(process.pid));

		const result = await plugin.selectSecretsVersion(tempDir, {});
		assert.strictEqual(result, "8.9.0-alpha5");
	});

	test("falls back to the highest installed version when nothing is running", async () => {
		mkdirSync(join(tempDir, "c8run-8.8"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.10"), { recursive: true });

		const result = await plugin.selectSecretsVersion(tempDir, {});
		assert.strictEqual(result, "8.10");
	});

	test("returns null when nothing is running or installed", async () => {
		const result = await plugin.selectSecretsVersion(tempDir, {});
		assert.strictEqual(result, null);
	});

	for (const persist of [true, false]) {
		test(`an explicit alias ${persist ? "stores" : "does not store (dry-run)"} the alias mapping`, async () => {
			const originalFetch = globalThis.fetch;
			plugin._resetDynamicAliasCache();
			// @ts-expect-error — mock fetch: remote says stable is 8.11
			globalThis.fetch = async () => ({
				ok: true,
				text: async () =>
					'<a href="8.10/">8.10</a><a href="8.10.13/">8.10.13</a><a href="8.11/">8.11</a><a href="8.11.0/">8.11.0</a>',
			});
			try {
				await plugin.selectSecretsVersion(tempDir, {
					explicit: "stable",
					persist,
				});
				assert.strictEqual(
					existsSync(join(tempDir, "alias-stable.resolved")),
					persist,
				);
			} finally {
				globalThis.fetch = originalFetch;
				plugin._resetDynamicAliasCache();
			}
		});
	}
});

describe("Cluster Plugin – mapSecretsFailure", () => {
	test("returns null on a successful exit", () => {
		const result = plugin.mapSecretsFailure(
			0,
			"unsupported operation: secrets",
			"8.9",
		);
		assert.strictEqual(result, null);
	});

	test("maps c8run's unsupported-operation error to an upgrade hint", () => {
		const result = plugin.mapSecretsFailure(
			1,
			"unsupported operation: secrets\n",
			"8.9",
		);
		assert.ok(result?.includes("8.9"), "hint should name the resolved version");
		assert.ok(
			result?.includes("c8ctl cluster install 8.9"),
			"hint should suggest refreshing the install",
		);
	});

	test("leaves any other c8run failure untouched", () => {
		const result = plugin.mapSecretsFailure(
			1,
			'invalid secret name "1BAD"',
			"8.9",
		);
		assert.strictEqual(result, null);
	});
});

describe("Cluster Plugin – runClusterSecrets", () => {
	let tempDir: string;
	let captured: string[];
	let originalError: typeof console.error;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalError = console.error;
		console.error = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		console.error = originalError;
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	function installFakeBinary(version: string) {
		const binaryDir = join(tempDir, `c8run-${version}`, `c8run-${version}.1`);
		mkdirSync(binaryDir, { recursive: true });
		const binaryPath = join(binaryDir, C8RUN_BINARY);
		writeFileSync(binaryPath, "");
		return binaryPath;
	}

	/** Minimal stand-in for the ChildProcess spawn() returns: an EventEmitter with a stderr stream. */
	class FakeC8RunProcess extends EventEmitter {
		readonly stderr = new EventEmitter();
	}

	function makeFakeSpawn({
		exitCode = 0,
		stderrChunks = [],
	}: {
		exitCode?: number;
		stderrChunks?: string[];
	} = {}) {
		const calls: {
			command: string;
			args: string[];
			options: Record<string, unknown>;
		}[] = [];
		const spawnFn = (
			command: string,
			args: string[],
			options: Record<string, unknown>,
		) => {
			const proc = new FakeC8RunProcess();
			calls.push({ command, args, options });
			queueMicrotask(() => {
				for (const chunk of stderrChunks) {
					proc.stderr.emit("data", Buffer.from(chunk));
				}
				proc.emit("close", exitCode);
			});
			return proc;
		};
		return { spawnFn, calls };
	}

	test("spawns c8run secrets with the forwarded args, inherited stdio, and the binary's own cwd", async () => {
		const binaryPath = installFakeBinary("8.9");
		const { spawnFn, calls } = makeFakeSpawn();

		await plugin.runClusterSecrets(tempDir, ["set", "API_KEY", "--stdin"], {
			explicitVersion: "8.9",
			spawnFn,
			cwd: tempDir,
			env: {},
		});

		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].command, binaryPath);
		assert.deepStrictEqual(calls[0].args, [
			"secrets",
			"set",
			"API_KEY",
			"--stdin",
		]);
		assert.strictEqual(calls[0].options.cwd, dirname(binaryPath));
		assert.deepStrictEqual(calls[0].options.stdio, [
			"inherit",
			"inherit",
			"pipe",
		]);
	});

	test("propagates a non-zero exit code from c8run", async () => {
		installFakeBinary("8.9");
		const { spawnFn } = makeFakeSpawn({ exitCode: 3 });
		let exitCode: number | string | null | undefined;
		const restoreExit = mockProcessExit((code) => {
			exitCode = code;
		});

		try {
			await plugin
				.runClusterSecrets(tempDir, ["list"], {
					explicitVersion: "8.9",
					spawnFn,
					cwd: tempDir,
					env: {},
				})
				.catch(() => {});
		} finally {
			restoreExit();
		}

		assert.strictEqual(exitCode, 3);
	});

	test("reformats c8run log records split across stderr chunks", async () => {
		installFakeBinary("8.9");
		const { spawnFn } = makeFakeSpawn({
			stderrChunks: ["6:11AM ER", "R tenant missing\n9:57AM WRN sl", "ow"],
		});
		const written: string[] = [];
		const writeMock = mock.method(
			process.stderr,
			"write",
			(chunk: string | Uint8Array) => {
				written.push(String(chunk));
				return true;
			},
		);
		try {
			await plugin.runClusterSecrets(tempDir, ["list"], {
				explicitVersion: "8.9",
				spawnFn,
				cwd: tempDir,
				env: {},
			});
		} finally {
			writeMock.mock.restore();
		}
		assert.strictEqual(
			written.join(""),
			"Error: tenant missing\nWarning: slow",
		);
	});

	test("shows a newline-free c8run prompt before the child exits", () => {
		const written: string[] = [];
		const writer = plugin.createC8RunStderrWriter((s: string) =>
			written.push(s),
		);
		writer.write("Enter value for API_KEY: ");
		assert.strictEqual(written.join(""), "Enter value for API_KEY: ");
		writer.write("x\n6:11AM ERR boom\n");
		assert.strictEqual(
			written.join(""),
			"Enter value for API_KEY: x\nError: boom\n",
		);
	});

	test("reformats a coloured record split at every chunk boundary", () => {
		const record = "\u001b[90m6:11AM\u001b[0m \u001b[31mERR\u001b[0m boom\n";
		for (let i = 1; i < record.length; i++) {
			const written: string[] = [];
			const writer = plugin.createC8RunStderrWriter((s: string) =>
				written.push(s),
			);
			writer.write(record.slice(0, i));
			writer.write(record.slice(i));
			writer.flush();
			assert.strictEqual(written.join(""), "Error: boom\n", `split at ${i}`);
		}
	});

	test("formats coloured multi-line output the same however it is chunked", () => {
		const output =
			"\u001b[90m6:11AM\u001b[0m \u001b[31mERR\u001b[0m boom\n" +
			"\u001b[1mplain\u001b[0m line\n" +
			"  \u001b[90m9:57 AM\u001b[0m \u001b[33mWRN\u001b[0m slow\n" +
			"\u001b[38;5;2m10:00PM INF\u001b[0m ready\n" +
			"Enter value: ";
		const expected = plugin.formatC8RunOutput(output);
		for (let i = 0; i <= output.length; i++) {
			for (let j = i; j <= output.length; j++) {
				const written: string[] = [];
				const writer = plugin.createC8RunStderrWriter((s: string) =>
					written.push(s),
				);
				for (const chunk of [
					output.slice(0, i),
					output.slice(i, j),
					output.slice(j),
				]) {
					if (chunk) writer.write(chunk);
				}
				writer.flush();
				assert.strictEqual(written.join(""), expected, `split at ${i}/${j}`);
			}
		}
	});

	test("formats a record whose coloured message arrives after its header", () => {
		const written: string[] = [];
		const writer = plugin.createC8RunStderrWriter((s: string) =>
			written.push(s),
		);
		writer.write("6:11AM ERR ");
		writer.write("\u001b[1mboom\u001b[0m\n");
		writer.write("6:12AM WRN ");
		writer.write("\u001b[1mslow\u001b[0m");
		writer.flush();
		assert.strictEqual(written.join(""), "Error: boom\nWarning: slow");
	});

	test("passes text after an emitted fragment through as the same line", () => {
		const written: string[] = [];
		const writer = plugin.createC8RunStderrWriter((s: string) =>
			written.push(s),
		);
		writer.write("note: ");
		writer.write("6:11AM ERR not a header\n9:57AM WRN ");
		writer.write("slow");
		writer.flush();
		assert.strictEqual(
			written.join(""),
			"note: 6:11AM ERR not a header\nWarning: slow",
		);
	});

	test("maps c8run's unsupported-operation stderr to an upgrade hint", async () => {
		installFakeBinary("8.9");
		const { spawnFn } = makeFakeSpawn({
			exitCode: 1,
			stderrChunks: ["unsupported operation: secrets\n"],
		});
		const restoreExit = mockProcessExit();

		try {
			await plugin
				.runClusterSecrets(tempDir, ["list"], {
					explicitVersion: "8.9",
					spawnFn,
					cwd: tempDir,
					env: {},
				})
				.catch(() => {});
		} finally {
			restoreExit();
		}

		const output = captured.join("\n");
		assert.ok(output.includes('does not support "secrets"'));
		assert.ok(output.includes("c8ctl cluster install 8.9"));
	});

	test("exits 1 with an install hint when nothing is installed", async () => {
		const { spawnFn, calls } = makeFakeSpawn();
		const restoreExit = mockProcessExit();

		try {
			await plugin
				.runClusterSecrets(tempDir, ["list"], {
					spawnFn,
					cwd: tempDir,
					env: {},
				})
				.catch(() => {});
		} finally {
			restoreExit();
		}

		assert.strictEqual(
			calls.length,
			0,
			"should never spawn without a resolved version",
		);
		const output = captured.join("\n");
		assert.ok(output.includes("No c8run installed locally"));
	});
});

describe("Cluster Plugin – invalid --c8-version for local commands", () => {
	let cacheDir: string;
	let previousCacheDir: string | undefined;
	let errors: string[];
	let logs: string[];
	let originalError: typeof console.error;
	let originalLog: typeof console.log;

	beforeEach(() => {
		cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-badversion-"));
		previousCacheDir = process.env.C8RUN_CACHE_DIR;
		process.env.C8RUN_CACHE_DIR = cacheDir;
		errors = [];
		logs = [];
		originalError = console.error;
		originalLog = console.log;
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		};
		console.log = (...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		console.error = originalError;
		console.log = originalLog;
		if (previousCacheDir === undefined) delete process.env.C8RUN_CACHE_DIR;
		else process.env.C8RUN_CACHE_DIR = previousCacheDir;
		rmSync(cacheDir, { recursive: true, force: true });
	});

	for (const command of ["secrets", "physical-tenants"]) {
		for (const dryRun of [false, true]) {
			for (const bad of ["../outside", "bad version"]) {
				test(`cluster ${command} --c8-version ${JSON.stringify(bad)}${dryRun ? " --dry-run" : ""} fails cleanly with exit 1`, async () => {
					let exitCode: number | string | null | undefined;
					const restore = mockProcessExit((code) => {
						exitCode = code;
					});
					try {
						await assert.rejects(
							plugin.commands.cluster(
								[command, "--c8-version", bad, "list"],
								{},
								{ dryRun },
							),
							/exit/,
						);
					} finally {
						restore();
					}
					assert.strictEqual(exitCode, 1);
					const output = errors.join("\n");
					assert.match(output, /Invalid version string/);
					assert.doesNotMatch(output, /Unexpected error|\n\s+at /);
					assert.ok(
						!logs.some((l) => l.includes('"dryRun":true')),
						"a dry run must not preview an invalid version",
					);
				});
			}
		}
	}
});
