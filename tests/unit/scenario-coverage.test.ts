/**
 * Coverage guard for the acceptance scenarios (#1211).
 *
 * Every curated `verb:resource` in COMMAND_REGISTRY, and every flag of it
 * except the global ones, must be exercised by at least one scenario in
 * tests/scenarios/, or be listed in tests/scenarios/coverage-allowlist.json.
 * The allow-list may only shrink: an entry that a scenario now covers (or
 * that no longer exists in the registry) fails the guard until it is removed.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	requiredCoverage,
	scenarioCoverage,
} from "../utils/scenario-coverage.ts";
import {
	allScenarioFiles,
	parseScenario,
	ROOT,
	SCENARIOS_DIR,
} from "../utils/scenarios.ts";

const ALLOWLIST_FILE = join(SCENARIOS_DIR, "coverage-allowlist.json");

function loadAllowList(): string[] {
	const parsed: unknown = JSON.parse(readFileSync(ALLOWLIST_FILE, "utf8"));
	assert.ok(
		Array.isArray(parsed) && parsed.every((e) => typeof e === "string"),
		"coverage-allowlist.json must be a JSON array of strings",
	);
	return parsed;
}

describe("acceptance scenario coverage", () => {
	const scenarios = allScenarioFiles().map((file) =>
		parseScenario(file, readFileSync(join(ROOT, file), "utf8")),
	);
	const required = requiredCoverage();
	const covered = scenarioCoverage(scenarios);
	const allowList = loadAllowList();

	test("every scenario file parses", () => {
		assert.ok(scenarios.length > 0, "no scenarios found in tests/scenarios/");
	});

	test("every curated command and flag is exercised by a scenario or allow-listed", () => {
		const allowed = new Set(allowList);
		const missing = required.filter((e) => !covered.has(e) && !allowed.has(e));
		assert.deepStrictEqual(
			missing,
			[],
			`These commands/flags have no scenario. Add a scenario under tests/scenarios/ that exercises them (see tests/scenarios/README.md):\n  ${missing.join("\n  ")}`,
		);
	});

	test("the allow-list only shrinks: no entry is covered or stale", () => {
		const requiredSet = new Set(required);
		const stale = allowList.filter(
			(e) => covered.has(e) || !requiredSet.has(e),
		);
		assert.deepStrictEqual(
			stale,
			[],
			`Remove these entries from tests/scenarios/coverage-allowlist.json (a scenario covers them now, or the command/flag no longer exists):\n  ${stale.join("\n  ")}`,
		);
	});

	test("the allow-list is sorted and has no duplicates", () => {
		const sorted = [...new Set(allowList)].sort();
		assert.deepStrictEqual(allowList, sorted);
	});
});
