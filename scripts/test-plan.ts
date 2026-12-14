/**
 * Writes one Markdown checklist from every acceptance scenario (#1211), for a
 * release candidate's test-plan issue.
 *
 * Usage:
 *   npm run test-plan                  # prints the checklist
 *   npm run test-plan -- --out plan.md # writes it to a file
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	allScenarioFiles,
	parseScenario,
	ROOT,
	renderChecklist,
} from "../tests/utils/scenarios.ts";

if (import.meta.main) {
	const args = process.argv.slice(2);
	const outIndex = args.indexOf("--out");
	const out = outIndex >= 0 ? args[outIndex + 1] : undefined;
	if (outIndex >= 0 && out === undefined) {
		console.error("Usage: npm run test-plan [-- --out <file>]");
		process.exit(2);
	}
	const scenarios = allScenarioFiles().map((file) =>
		parseScenario(file, readFileSync(join(ROOT, file), "utf8")),
	);
	const checklist = renderChecklist(scenarios);
	if (out === undefined) {
		process.stdout.write(checklist);
	} else {
		const target = resolve(process.env.INIT_CWD ?? process.cwd(), out);
		writeFileSync(target, checklist);
		console.error(
			`Wrote the test plan (${scenarios.length} scenarios) to ${target}`,
		);
	}
}
