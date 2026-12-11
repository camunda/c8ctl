/**
 * CLI behaviour for `c8ctl llm remove`: it deletes only the three
 * Camunda-provided LLM connector secrets, tolerates absent secrets, needs
 * no key service or browser sign-in, and previews with --dry-run/--json.
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { isRecord } from "../../src/core/index.ts";
import { c8, c8WithEnv } from "../utils/cli.ts";

const CLI = resolve(import.meta.dirname, "../../src/index.ts");
const STRIP_DIAGNOSTICS = pathToFileURL(
	resolve(import.meta.dirname, "../utils/ts-strip-diagnostics.ts"),
).href;
const SECRET_STORE_STUB = pathToFileURL(
	resolve(import.meta.dirname, "../utils/llm-secret-store-stub.mjs"),
).href;

const LLM_SECRETS = [
	"CAMUNDA_PROVIDED_LLM_API_KEY",
	"CAMUNDA_PROVIDED_LLM_API_ENDPOINT",
	"CAMUNDA_PROVIDED_LLM_DEFAULT_MODEL",
];

interface CliResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function installFakeC8Run(cacheDir: string): void {
	const installDir = join(cacheDir, "c8run-8.10.0");
	mkdirSync(installDir, { recursive: true });
	writeFileSync(
		join(installDir, process.platform === "win32" ? "c8run.exe" : "c8run"),
		"",
	);
}

function readState(stateFile: string): string[] {
	const names: unknown = JSON.parse(readFileSync(stateFile, "utf-8"));
	assert.ok(
		Array.isArray(names) && names.every((name) => typeof name === "string"),
	);
	return names;
}

async function runLlmRemove({
	args = [],
	env,
	safetyTimeoutMs = 30_000,
}: {
	args?: string[];
	env: Record<string, string>;
	safetyTimeoutMs?: number;
}): Promise<CliResult> {
	const dataDir = makeTempDir("c8ctl-llm-remove-test-");
	const childEnv: NodeJS.ProcessEnv = {
		...process.env,
		CAMUNDA_BASE_URL: "http://test-cluster/v2",
		C8CTL_DATA_DIR: dataDir,
		C8CTL_OUTPUT_MODE: "json",
		HOME: dataDir,
		...env,
	};
	delete childEnv.DEBUG;
	delete childEnv.C8CTL_DEBUG;
	delete childEnv.NODE_DEBUG;
	delete childEnv.NODE_OPTIONS;

	try {
		return await new Promise((resolveResult, rejectResult) => {
			const child = spawn(
				process.execPath,
				[
					"--experimental-strip-types",
					"--import",
					STRIP_DIAGNOSTICS,
					"--import",
					SECRET_STORE_STUB,
					CLI,
					"llm",
					"remove",
					...args,
					"--json",
				],
				{ env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
			);
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf-8");
			child.stderr.setEncoding("utf-8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			const safetyTimer = setTimeout(() => {
				child.kill("SIGKILL");
				rejectResult(new Error("llm remove did not finish in time."));
			}, safetyTimeoutMs);
			child.on("error", rejectResult);
			child.on("close", (status) => {
				clearTimeout(safetyTimer);
				resolveResult({ status, stdout, stderr });
			});
		});
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

/** A temp dir holding a secrets state file and a fake c8run install. */
function secretStoreSandbox(presentSecrets: string[]): {
	env: Record<string, string>;
	stateFile: string;
	cleanup: () => void;
} {
	const tempDir = makeTempDir("c8ctl-llm-remove-store-");
	const cacheDir = join(tempDir, "c8run-cache");
	const stateFile = join(tempDir, "secret-state.json");
	installFakeC8Run(cacheDir);
	writeFileSync(stateFile, JSON.stringify(presentSecrets));
	return {
		env: {
			C8RUN_CACHE_DIR: cacheDir,
			C8CTL_LLM_SECRET_STATE_FILE: stateFile,
		},
		stateFile,
		cleanup: () => rmSync(tempDir, { recursive: true, force: true }),
	};
}

describe("c8ctl llm remove", () => {
	test("dry-run previews the present LLM secrets without deleting them", async () => {
		const sandbox = secretStoreSandbox([...LLM_SECRETS, "UNRELATED_SECRET"]);
		try {
			const result = await runLlmRemove({
				args: ["--dry-run"],
				env: sandbox.env,
			});
			assert.strictEqual(
				result.status,
				0,
				`stderr: ${result.stderr}\nstdout: ${result.stdout}`,
			);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.dryRun, true);
			assert.strictEqual(output.command, "llm remove");
			assert.strictEqual(output.wouldChange, true);
			assert.deepStrictEqual(output.secrets, LLM_SECRETS);
			assert.deepStrictEqual(readState(sandbox.stateFile), [
				...LLM_SECRETS,
				"UNRELATED_SECRET",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("dry-run reports no change when no LLM secrets exist", async () => {
		const sandbox = secretStoreSandbox(["UNRELATED_SECRET"]);
		try {
			const result = await runLlmRemove({
				args: ["--dry-run"],
				env: sandbox.env,
			});
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.dryRun, true);
			assert.strictEqual(output.wouldChange, false);
			assert.deepStrictEqual(output.secrets, []);
			assert.deepStrictEqual(readState(sandbox.stateFile), [
				"UNRELATED_SECRET",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("removes only the three LLM secrets and leaves unrelated secrets", async () => {
		const sandbox = secretStoreSandbox([...LLM_SECRETS, "UNRELATED_SECRET"]);
		try {
			const result = await runLlmRemove({ env: sandbox.env });
			assert.strictEqual(
				result.status,
				0,
				`stderr: ${result.stderr}\nstdout: ${result.stdout}`,
			);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.status, "success");
			assert.deepStrictEqual(output.removed, LLM_SECRETS);
			assert.match(result.stderr, /"status":"warning"/);
			assert.match(result.stderr, /running cluster.*restarted/i);
			assert.deepStrictEqual(readState(sandbox.stateFile), [
				"UNRELATED_SECRET",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("succeeds when only some of the LLM secrets exist", async () => {
		const sandbox = secretStoreSandbox(["CAMUNDA_PROVIDED_LLM_API_KEY"]);
		try {
			const result = await runLlmRemove({ env: sandbox.env });
			assert.strictEqual(
				result.status,
				0,
				`stderr: ${result.stderr}\nstdout: ${result.stdout}`,
			);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.status, "success");
			assert.deepStrictEqual(output.removed, ["CAMUNDA_PROVIDED_LLM_API_KEY"]);
			assert.match(result.stderr, /"status":"warning"/);
			assert.match(result.stderr, /running cluster.*restarted/i);
			assert.deepStrictEqual(readState(sandbox.stateFile), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("succeeds as a no-op when none of the LLM secrets exist", async () => {
		const sandbox = secretStoreSandbox([]);
		try {
			const result = await runLlmRemove({ env: sandbox.env });
			assert.strictEqual(
				result.status,
				0,
				`stderr: ${result.stderr}\nstdout: ${result.stdout}`,
			);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(isRecord(output));
			assert.strictEqual(output.status, "success");
			assert.deepStrictEqual(output.removed, []);
			assert.match(String(output.message), /No Camunda-provided LLM/);
			assert.doesNotMatch(result.stderr, /running cluster.*restarted/i);
		} finally {
			sandbox.cleanup();
		}
	});

	test("fails closed when c8run is unavailable but a secrets directory remains", async () => {
		const tempDir = makeTempDir("c8ctl-llm-remove-no-c8run-");
		const cacheDir = join(tempDir, "empty-cache");
		const secretsDir = join(tempDir, "persistent-secrets");
		mkdirSync(cacheDir, { recursive: true });
		mkdirSync(secretsDir, { recursive: true });
		try {
			const result = await runLlmRemove({
				env: {
					C8RUN_CACHE_DIR: cacheDir,
					C8RUN_SECRETS_DIR: secretsDir,
				},
			});
			assert.notStrictEqual(result.status, 0);
			const output = `${result.stdout}\n${result.stderr}`;
			assert.match(output, /Cannot inspect the local connector secrets/i);
			assert.match(output, /c8run/i);
			assert.doesNotMatch(result.stdout, /"status":"success"/);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("reports a secret-store failure and still removes the other secrets", async () => {
		const sandbox = secretStoreSandbox([...LLM_SECRETS, "UNRELATED_SECRET"]);
		try {
			const result = await runLlmRemove({
				env: {
					...sandbox.env,
					C8CTL_LLM_SECRET_DELETE_FAIL_NAME:
						"CAMUNDA_PROVIDED_LLM_API_ENDPOINT",
				},
			});
			assert.notStrictEqual(result.status, 0);
			const output = `${result.stdout}\n${result.stderr}`;
			assert.match(output, /CAMUNDA_PROVIDED_LLM_API_ENDPOINT/);
			assert.match(result.stderr, /"status":"warning"/);
			assert.match(result.stderr, /running cluster.*restarted/i);
			// The failure of one secret does not stop the others.
			assert.deepStrictEqual(readState(sandbox.stateFile), [
				"CAMUNDA_PROVIDED_LLM_API_ENDPOINT",
				"UNRELATED_SECRET",
			]);
		} finally {
			sandbox.cleanup();
		}
	});

	test("does not contact the LLM key service", async () => {
		const sandbox = secretStoreSandbox([...LLM_SECRETS]);
		try {
			const result = await runLlmRemove({
				// An unreachable service URL must not matter to removal.
				env: {
					...sandbox.env,
					C8CTL_LLM_KEY_SERVICE_URL: "http://127.0.0.1:1",
				},
			});
			assert.strictEqual(
				result.status,
				0,
				`stderr: ${result.stderr}\nstdout: ${result.stdout}`,
			);
			assert.deepStrictEqual(readState(sandbox.stateFile), []);
		} finally {
			sandbox.cleanup();
		}
	});

	test("rejects configure-only flags and unknown arguments", async () => {
		const sandbox = secretStoreSandbox([...LLM_SECRETS]);
		try {
			const withServiceUrl = await runLlmRemove({
				args: ["--service-url", "http://127.0.0.1:1"],
				env: sandbox.env,
			});
			assert.notStrictEqual(withServiceUrl.status, 0);
			assert.match(
				`${withServiceUrl.stdout}\n${withServiceUrl.stderr}`,
				/--service-url.*llm configure/,
			);
			assert.deepStrictEqual(readState(sandbox.stateFile), LLM_SECRETS);

			const withExtraArg = await runLlmRemove({
				args: ["extra"],
				env: sandbox.env,
			});
			assert.notStrictEqual(withExtraArg.status, 0);
			assert.match(
				`${withExtraArg.stdout}\n${withExtraArg.stderr}`,
				/Usage: c8ctl llm/,
			);
			assert.deepStrictEqual(readState(sandbox.stateFile), LLM_SECRETS);
		} finally {
			sandbox.cleanup();
		}
	});

	test("help and shell completion describe the remove subcommand", async () => {
		const help = await c8WithEnv({ C8CTL_OUTPUT_MODE: "text" }, "help", "llm");
		assert.strictEqual(help.status, 0, `stderr: ${help.stderr}`);
		assert.match(help.stdout, /configure/);
		assert.match(help.stdout, /remove/);

		const completion = await c8("completion", "bash");
		assert.strictEqual(completion.status, 0, `stderr: ${completion.stderr}`);
		assert.match(completion.stdout, /llm/);
		assert.match(completion.stdout, /remove/);
	});
});
