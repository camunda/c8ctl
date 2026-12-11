/** Unit tests for the cluster plugin (default-plugins/cluster) */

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
import { afterEach, beforeEach, describe, test } from "node:test";
import { C8RUN_BINARY, plugin } from "../utils/cluster-plugin-test-helpers.ts";
import { mockProcessExit } from "../utils/mocks.ts";

describe("Cluster Plugin – withForwardedYes", () => {
	// --yes/-y are c8ctl GLOBAL flags: the passthrough host consumes them
	// (ctx.yes) and strips them from the args, so the plugin restores the one
	// c8run verb documented to take it.
	test("re-adds --yes to `secrets delete` when the host saw --yes", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["delete", "API_KEY"], { yes: true }),
			["delete", "API_KEY", "--yes"],
		);
	});

	test("does nothing when --yes was not passed", () => {
		const tail = ["delete", "API_KEY"];
		assert.strictEqual(plugin.withForwardedYes(tail, { yes: false }), tail);
		assert.strictEqual(plugin.withForwardedYes(tail, undefined), tail);
	});

	test("never appends --yes to a verb other than delete", () => {
		const tail = ["list"];
		assert.strictEqual(plugin.withForwardedYes(tail, { yes: true }), tail);
	});

	test("finds the verb behind a leading --c8-version", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["--c8-version", "8.9", "delete", "K"], {
				yes: true,
			}),
			["--c8-version", "8.9", "delete", "K", "--yes"],
		);
		assert.deepStrictEqual(
			plugin.withForwardedYes(["--c8-version=8.9", "delete", "K"], {
				yes: true,
			}),
			["--c8-version=8.9", "delete", "K", "--yes"],
		);
	});

	test("does not duplicate a --yes / -y that is already present", () => {
		const a = ["delete", "K", "--yes"];
		const b = ["delete", "K", "-y"];
		assert.strictEqual(plugin.withForwardedYes(a, { yes: true }), a);
		assert.strictEqual(plugin.withForwardedYes(b, { yes: true }), b);
	});

	test("inserts --yes immediately before a forwarded `--` terminator", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["delete", "K", "--", "literal"], { yes: true }),
			["delete", "K", "--yes", "--", "literal"],
		);
	});

	test("a --yes / -y that only appears after `--` does not count as already present", () => {
		assert.deepStrictEqual(
			plugin.withForwardedYes(["delete", "K", "--", "--yes"], { yes: true }),
			["delete", "K", "--yes", "--", "--yes"],
		);
	});

	test("does not mutate the tail it receives", () => {
		const tail = ["delete", "K"];
		plugin.withForwardedYes(tail, { yes: true });
		assert.deepStrictEqual(tail, ["delete", "K"]);
	});
});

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
