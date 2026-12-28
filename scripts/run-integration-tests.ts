/**
 * Runs the integration tests, but only when explicitly enabled (#1074).
 *
 * The integration suite deploys processes, starts instances and suspends and
 * batch-operates on definitions. It must never run against whatever happens to
 * answer on localhost:8080, so it needs both:
 *
 * - `C8CTL_INTEGRATION=1` — the acknowledgement that the target is a
 *   disposable test cluster the suite may freely mutate;
 * - `CAMUNDA_BASE_URL` — the explicit cluster address. There is no default.
 *
 * Without `C8CTL_INTEGRATION` it skips with a message and exits 0; with it but a
 * missing, invalid or non-localhost:8080 `CAMUNDA_BASE_URL` it fails (exit 1).
 * Arguments are passed on to
 * `node --test` (default: every file in tests/integration/).
 */

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { splitRunnerArgs } from "../tests/utils/shard-plan.ts";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * Many integration tests still address the cluster as localhost:8080
 * directly, so the explicit address must be that origin; anything else would
 * leave the suite mutating a cluster other than the one named.
 */
const SUITE_ORIGIN = "http://localhost:8080";

export function integrationGate(
	env: NodeJS.ProcessEnv,
):
	| { run: true; baseUrl: string }
	| { run: false; reason: string; fail: boolean } {
	if (env.C8CTL_INTEGRATION !== "1") {
		return {
			run: false,
			fail: false,
			reason:
				"Skipping integration tests: they mutate the target cluster. To run them against a disposable test cluster, set C8CTL_INTEGRATION=1 and CAMUNDA_BASE_URL (e.g. http://localhost:8080/v2).",
		};
	}
	const baseUrl = env.CAMUNDA_BASE_URL?.trim();
	if (!baseUrl) {
		return {
			run: false,
			fail: true,
			reason:
				"C8CTL_INTEGRATION=1 is set but CAMUNDA_BASE_URL is not. Name the disposable test cluster explicitly; there is no localhost:8080 fallback.",
		};
	}
	let origin: string;
	try {
		origin = new URL(baseUrl).origin;
	} catch {
		return {
			run: false,
			fail: true,
			reason: `CAMUNDA_BASE_URL is not a URL: ${baseUrl}`,
		};
	}
	if (origin !== SUITE_ORIGIN) {
		return {
			run: false,
			fail: true,
			reason: `CAMUNDA_BASE_URL (${origin}) must be ${SUITE_ORIGIN}: parts of the suite address that origin directly.`,
		};
	}
	return { run: true, baseUrl };
}

/**
 * Splits the runner's arguments into `node --test` options and integration
 * test files. Options that take a separate value (`--test-name-pattern x`)
 * keep it, so the value is never mistaken for a file. Without named files it
 * runs every integration test: `node --test` with no files would discover
 * every test in the repository instead.
 */
export function integrationArgs(
	args: readonly string[],
	allFiles: readonly string[],
	cwd: string,
): { flags: string[]; files: string[] } | { error: string } {
	const known = new Set(allFiles);
	const { namedFiles, flags, unknown, missingValues } = splitRunnerArgs(
		args,
		(arg) => {
			for (const base of [cwd, ROOT]) {
				const file = relative(ROOT, resolve(base, arg));
				if (known.has(file)) return file;
			}
			return undefined;
		},
	);
	if (missingValues.length > 0) {
		return { error: `Missing value for option: ${missingValues.join(", ")}` };
	}
	if (unknown.length > 0) {
		return {
			error:
				`Not an integration test file in tests/integration: ${unknown.join(", ")}\n` +
				"Pass options that take a value as --option=value if the runner does not know them.",
		};
	}
	return { flags, files: namedFiles.length > 0 ? namedFiles : [...allFiles] };
}

if (import.meta.main) {
	const gate = integrationGate(process.env);
	if (!gate.run) {
		(gate.fail ? console.error : console.log)(gate.reason);
		process.exit(gate.fail ? 1 : 0);
	}
	const allFiles = readdirSync(join(ROOT, "tests", "integration"))
		.filter((f) => f.endsWith(".test.ts"))
		.sort()
		.map((f) => join("tests", "integration", f));
	const parsed = integrationArgs(
		process.argv.slice(2),
		allFiles,
		process.cwd(),
	);
	if ("error" in parsed) {
		console.error(parsed.error);
		process.exit(2);
	}
	const { flags: args, files } = parsed;
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--experimental-test-isolation=none",
			"--import",
			"./tests/utils/isolate-user-data-dir.ts",
			"--import",
			"./tests/utils/load-cluster-sdk.ts",
			"--test",
			...args,
			...files,
		],
		{ cwd: ROOT, stdio: "inherit" },
	);
	process.exit(result.status ?? 1);
}
