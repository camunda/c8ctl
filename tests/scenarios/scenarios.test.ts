/**
 * Runs the acceptance scenarios (#1211) as `node:test` cases: one suite per
 * scenario file, one test per step. Use `npm run test:scenarios`, which
 * applies the integration gate (C8CTL_INTEGRATION + CAMUNDA_BASE_URL) and
 * passes the selected files in `C8CTL_SCENARIOS` (newline-separated).
 *
 * Scenarios with `cluster: true` run only when the gate passes; the others
 * use `--dry-run` or local behaviour and never reach a cluster.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { integrationGate } from "../../scripts/run-integration-tests.ts";
import { resolveEnvBasicAuth } from "../../src/core/index.ts";
import {
	allScenarioFiles,
	camundaVersionSkip,
	parseScenario,
	prepareScenario,
	ROOT,
	runStep,
} from "../utils/scenarios.ts";

const selected = (process.env.C8CTL_SCENARIOS ?? "")
	.split("\n")
	.map((f) => f.trim())
	.filter((f) => f !== "");
const known = allScenarioFiles();
// Run exactly the files selected: each must name a scenario file as is.
for (const f of selected) {
	if (!known.includes(f)) throw new Error(`Not a scenario file: ${f}`);
}
const files = selected.length > 0 ? selected : known;
const gate = integrationGate(process.env);
// The test cluster's credentials, aliases resolved as the CLI does.
const clusterAuth = resolveEnvBasicAuth(process.env);

for (const file of files) {
	const scenario = parseScenario(file, readFileSync(join(ROOT, file), "utf8"));
	const skipReason =
		scenario.cluster && !gate.run
			? "needs a cluster: run through npm run test:scenarios with C8CTL_INTEGRATION=1"
			: camundaVersionSkip(scenario.camunda, process.env.CAMUNDA_VERSION);
	describe(file, { concurrency: 1 }, () => {
		const ctx = skipReason
			? undefined
			: prepareScenario(
					scenario,
					gate.run
						? {
								baseUrl: gate.baseUrl,
								username: clusterAuth.username,
								password: clusterAuth.password,
							}
						: undefined,
				);
		let failedAt: string | undefined;
		scenario.steps.forEach((step, index) => {
			const name = `${index + 1}. ${step.manual ? "manual: " : ""}${step.title} (${file}:${step.line})`;
			if (step.manual) {
				test(name, { skip: "manual step: checked by a person" }, () => {});
				return;
			}
			test(name, { ...(skipReason && { skip: skipReason }) }, async (t) => {
				if (failedAt) {
					t.skip(`an earlier step failed (${failedAt})`);
					return;
				}
				assert.ok(ctx);
				let outcome: Awaited<ReturnType<typeof runStep>>;
				try {
					outcome = await runStep(ctx, step);
				} catch (error) {
					// A thrown step (bad placeholder, JSON or regex) stops the
					// scenario like a failed one.
					failedAt = `${file}:${step.line}`;
					throw error;
				}
				if (!outcome.ok) {
					failedAt = `${file}:${step.line}`;
					assert.fail(outcome.report);
				}
			});
		});
	});
}
