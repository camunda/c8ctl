/**
 * Picks the acceptance scenarios a pull request should run (#1211): the
 * scenarios it adds or changes, plus those of the commands it touches.
 *
 * Usage:
 *   git diff --name-only <base> HEAD | node --experimental-strip-types scripts/select-scenarios.ts
 *
 * Prints the selected scenario files, one per line (nothing when none apply).
 * With `--all` it prints every scenario file and ignores its input.
 *
 * - A changed scenario file runs itself.
 * - A file under `src/commands/` maps to commands through the dispatch map
 *   (`src/command-dispatch.ts` imports each handler from its file) and the
 *   registry; every scenario that exercises one of those commands runs.
 * - A file under `default-plugins/<plugin>/` runs the scenarios whose commands
 *   start with `c8 <plugin>`.
 * - When the mapping is unclear (command helpers, core, framework, services,
 *   the scenario runner, dependencies), every scenario runs.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitGlobals } from "../src/framework/index.ts";
import { coverageOfCommand } from "../tests/utils/scenario-coverage.ts";
import {
	allScenarioFiles,
	parseCommand,
	parseScenario,
	ROOT,
	type Scenario,
} from "../tests/utils/scenarios.ts";

/** Files whose change makes every scenario run. */
const RUN_ALL_FILES = new Set([
	"package.json",
	"package-lock.json",
	"tests/utils/cli.ts",
	"tests/utils/spawn.ts",
	"tests/utils/polling.ts",
	"tests/utils/scenarios.ts",
	"tests/utils/scenario-coverage.ts",
	"tests/scenarios/scenarios.test.ts",
	"scripts/run-scenarios.ts",
	"scripts/select-scenarios.ts",
	"scripts/run-integration-tests.ts",
]);

/** `verb:resource` dispatch keys per command file, from src/command-dispatch.ts. */
export function dispatchKeysByFile(
	dispatchSource: string,
): Map<string, string[]> {
	const handlerFile = new Map<string, string>();
	const importRe = /import\s*\{([^}]*)\}\s*from\s*"\.\/(commands\/[^"]+)"/g;
	for (const m of dispatchSource.matchAll(importRe)) {
		for (const name of m[1]
			.split(",")
			.map((n) => n.trim())
			.filter((n) => n !== "")) {
			handlerFile.set(name, `src/${m[2]}`);
		}
	}
	const byFile = new Map<string, string[]>();
	for (const m of dispatchSource.matchAll(
		/\["([a-z-]+:[a-z-]*)",\s*(\w+)\]/g,
	)) {
		const file = handlerFile.get(m[2]);
		if (!file) continue;
		byFile.set(file, [...(byFile.get(file) ?? []), m[1]]);
	}
	return byFile;
}

function scenarioCommands(scenario: Scenario): string[] {
	return scenario.steps.flatMap((s) =>
		s.command === undefined ? [] : [s.command],
	);
}

/** Whether a scenario exercises the command a dispatch key names. */
function exercisesKey(scenario: Scenario, key: string): boolean {
	const [verb, resource] = key.split(":");
	return scenarioCommands(scenario).some((cmd) =>
		coverageOfCommand(cmd).some((entry) => {
			const command = entry.split(" ")[0];
			return resource === ""
				? command === verb || command.startsWith(`${verb}:`)
				: command === `${verb}:${resource}`;
		}),
	);
}

function usesPlugin(scenario: Scenario, plugin: string): boolean {
	return scenarioCommands(scenario).some((cmd) => {
		try {
			return splitGlobals(parseCommand(cmd).args).verb === plugin;
		} catch {
			return false;
		}
	});
}

export function selectScenarios(
	changed: readonly string[],
	scenarios: readonly Scenario[],
	dispatch: Map<string, string[]>,
): { all: true } | { all: false; files: string[] } {
	const selected = new Set<string>();
	const known = new Set(scenarios.map((s) => s.file));
	for (const raw of changed) {
		const file = raw.trim().replace(/\\/g, "/");
		if (file === "") continue;
		if (RUN_ALL_FILES.has(file)) return { all: true };
		if (file.startsWith("tests/scenarios/")) {
			if (known.has(file)) selected.add(file);
			continue;
		}
		if (file.startsWith("src/commands/")) {
			const keys = dispatch.get(file);
			if (!keys) return { all: true };
			for (const s of scenarios) {
				if (keys.some((k) => exercisesKey(s, k))) selected.add(s.file);
			}
			continue;
		}
		if (file.startsWith("default-plugins/")) {
			const plugin = file.split("/")[1];
			const isDir = file.split("/").length > 2;
			if (!isDir || plugin === "shared") return { all: true };
			for (const s of scenarios)
				if (usesPlugin(s, plugin)) selected.add(s.file);
			continue;
		}
		if (file.startsWith("tests/fixtures/")) {
			const rel = file.slice("tests/fixtures/".length);
			for (const s of scenarios) {
				if (s.fixtures.some((f) => rel === f || rel.startsWith(`${f}/`)))
					selected.add(s.file);
			}
			continue;
		}
		if (file.startsWith("src/")) return { all: true };
	}
	return { all: false, files: [...selected].sort() };
}

if (import.meta.main) {
	const all = process.argv.includes("--all");
	const input = all ? "" : readFileSync(0, "utf8");
	const scenarios = allScenarioFiles().map((file) =>
		parseScenario(file, readFileSync(join(ROOT, file), "utf8")),
	);
	const dispatchFile = join(ROOT, "src", "command-dispatch.ts");
	const dispatch = existsSync(dispatchFile)
		? dispatchKeysByFile(readFileSync(dispatchFile, "utf8"))
		: new Map<string, string[]>();
	const result = selectScenarios(input.split("\n"), scenarios, dispatch);
	const files = all || result.all ? scenarios.map((s) => s.file) : result.files;
	if (files.length > 0) process.stdout.write(`${files.join("\n")}\n`);
}
