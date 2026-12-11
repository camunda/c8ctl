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
 * Without them it skips with a message and exits 0. Arguments are passed on to
 * `node --test` (default: every file in tests/integration/).
 */

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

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

if (import.meta.main) {
	const gate = integrationGate(process.env);
	if (!gate.run) {
		(gate.fail ? console.error : console.log)(gate.reason);
		process.exit(gate.fail ? 1 : 0);
	}
	const args = process.argv.slice(2);
	const files = args.some((a) => !a.startsWith("-"))
		? []
		: readdirSync(join(ROOT, "tests", "integration"))
				.filter((f) => f.endsWith(".test.ts"))
				.sort()
				.map((f) => join("tests", "integration", f));
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--experimental-test-isolation=none",
			"--import",
			"./tests/utils/isolate-user-data-dir.ts",
			"--test",
			...args,
			...files,
		],
		{ cwd: ROOT, stdio: "inherit" },
	);
	process.exit(result.status ?? 1);
}
