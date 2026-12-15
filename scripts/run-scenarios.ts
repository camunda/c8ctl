/**
 * Runs the acceptance scenarios in tests/scenarios/ (#1211).
 *
 * Usage:
 *   npm run test:scenarios [-- <file | directory | glob> …]
 *
 * Like `npm run test:integration` it needs `C8CTL_INTEGRATION=1` and an
 * explicit `CAMUNDA_BASE_URL` for a disposable cluster (#1074): without
 * `C8CTL_INTEGRATION` it skips (exit 0); with a missing or wrong
 * `CAMUNDA_BASE_URL` it fails (exit 1). Never point it at a live cluster.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectScenarioFiles } from "../tests/utils/scenarios.ts";
import { splitRunnerArgs } from "../tests/utils/shard-plan.ts";
import { integrationGate } from "./run-integration-tests.ts";

const ROOT = resolve(import.meta.dirname, "..");

/**
 * Split runner arguments into `node --test` options (keeping value-taking
 * options with their values, e.g. `--test-reporter spec`) and the selected
 * scenario files. Throws on a selector that matches nothing.
 */
export function scenarioRunnerArgs(
	args: readonly string[],
	cwd: string,
): { flags: string[]; files: string[] } {
	const { namedFiles, flags, missingValues } = splitRunnerArgs(
		args,
		(arg) => arg,
	);
	if (missingValues.length > 0) {
		throw new Error(`Missing value for option: ${missingValues.join(", ")}`);
	}
	return { flags, files: selectScenarioFiles(namedFiles, cwd) };
}

if (import.meta.main) {
	const gate = integrationGate(process.env);
	if (!gate.run) {
		(gate.fail ? console.error : console.log)(
			gate.reason.replace("integration tests", "acceptance scenarios"),
		);
		process.exit(gate.fail ? 1 : 0);
	}
	// C8CTL_TEST_CLI=dist runs the steps against the compiled CLI (#1297).
	if (
		process.env.C8CTL_TEST_CLI === "dist" &&
		!existsSync(join(ROOT, "dist/index.js"))
	) {
		console.error(
			"C8CTL_TEST_CLI=dist, but dist/index.js is missing: run `npm run build:dist` first.",
		);
		process.exit(2);
	}
	let flags: string[];
	let files: string[];
	try {
		({ flags, files } = scenarioRunnerArgs(
			process.argv.slice(2),
			process.env.INIT_CWD ?? process.cwd(),
		));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(2);
	}
	console.log(
		`Running ${files.length} scenario file(s):\n  ${files.join("\n  ")}`,
	);
	const result = spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--import",
			"./tests/utils/isolate-user-data-dir.ts",
			"--test",
			...flags,
			"tests/scenarios/scenarios.test.ts",
		],
		{
			cwd: ROOT,
			stdio: "inherit",
			env: { ...process.env, C8CTL_SCENARIOS: files.join("\n") },
		},
	);
	process.exit(result.status ?? 1);
}
