/**
 * Picks the acceptance scenarios a pull request should run (#1211): the
 * scenarios it adds or changes, plus those of the commands it touches.
 *
 * Usage:
 *   git diff --name-only <base> HEAD | node --experimental-strip-types scripts/select-scenarios.ts
 *
 * Prints the selected scenario files, one per line (nothing when none apply).
 * With `--all` it prints every scenario file and ignores its input.
 * With `--shard <i>/<n>` it prints only shard i's part of the selection:
 * the files are split by the durations recorded in
 * `tests/scenarios/scenario-durations.json`, longest first, each to the
 * shard with the least work so far (`tests/utils/shard-plan.ts`). The split
 * is deterministic, so every CI shard computes the same plan and each file
 * runs on exactly one shard. A file without a recorded duration weighs the
 * median of the recorded ones.
 *
 * Refresh the durations from the logs of a full scenario run (the default
 * `node --test` output in CI, timestamps and all; a log of one shard
 * updates only its files):
 *   node --experimental-strip-types scripts/select-scenarios.ts --update-durations <log>...
 *
 * - A changed scenario file runs itself.
 * - A file under `src/commands/` maps to commands through the dispatch map
 *   (`src/command-dispatch.ts` imports each handler from its file) and the
 *   registry; every scenario that exercises one of those commands runs.
 * - A file under `default-plugins/<plugin>/` runs the scenarios whose commands
 *   start with `c8 <plugin>`.
 * - A command helper imported only by dispatched command files maps to
 *   those files' commands (`withHelperKeys`).
 * - When the mapping is unclear (other command helpers, core, framework, services,
 *   the scenario runner, the plugin build, dependencies), or a changed file
 *   selects no scenario (fail open), every scenario runs.
 * - Other files (docs, for example), and an empty change list, select nothing.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript-compiler-api";
import { splitGlobals } from "../src/framework/index.ts";
import { coverageOfCommand } from "../tests/utils/scenario-coverage.ts";
import {
	allScenarioFiles,
	parseCommand,
	parseScenario,
	ROOT,
	type Scenario,
} from "../tests/utils/scenarios.ts";
import {
	type Durations,
	parseShard,
	shardFiles,
} from "../tests/utils/shard-plan.ts";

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
	// Builds the plugin bundles the scenarios run against.
	"scripts/build-plugins.mjs",
	// Refreshes the operation catalogue every cluster-api and hub command reads.
	"src/commands/helpers/catalog-refresh.ts",
	// Also runs runtime extension verbs, which are routed outside COMMAND_DISPATCH.
	"src/commands/helpers/api-command.ts",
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

/**
 * Every module a source file references: `import … from`, side-effect
 * `import "…"`, `export … from`, literal `import("…")` and `require("…")`.
 */
export function moduleSpecifiers(file: string, source: string): string[] {
	const sf = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const out: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			out.push(node.moduleSpecifier.text);
		} else if (ts.isCallExpression(node)) {
			const arg0 = node.arguments[0];
			const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
			const isRequire =
				ts.isIdentifier(node.expression) && node.expression.text === "require";
			if (arg0 && ts.isStringLiteralLike(arg0) && (isImport || isRequire))
				out.push(arg0.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
}

/**
 * Adds a dispatch entry for each command helper whose importers are all
 * dispatched command files: a helper maps to the commands of the handlers
 * that import it. A helper imported by anything else (another helper, a
 * non-command file) stays unmapped, so its change still runs every scenario.
 */
export function withHelperKeys(
	dispatch: Map<string, string[]>,
	sources: ReadonlyMap<string, string>,
): Map<string, string[]> {
	const out = new Map(dispatch);
	const importers = new Map<string, string[]>();
	for (const [file, source] of sources) {
		const dir = file.slice(0, file.lastIndexOf("/"));
		for (const spec of moduleSpecifiers(file, source)) {
			if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
			const parts = `${dir}/${spec}`.split("/");
			const resolved: string[] = [];
			for (const part of parts) {
				if (part === "..") resolved.pop();
				else if (part !== ".") resolved.push(part);
			}
			const target = resolved.join("/");
			if (!target.startsWith("src/commands/helpers/")) continue;
			importers.set(target, [...(importers.get(target) ?? []), file]);
		}
	}
	for (const [helper, files] of importers) {
		if (out.has(helper)) continue;
		if (!files.every((f) => dispatch.has(f))) continue;
		out.set(helper, [...new Set(files.flatMap((f) => dispatch.get(f) ?? []))]);
	}
	return out;
}

function scenarioCommands(scenario: Scenario): string[] {
	return scenario.steps.flatMap((s) =>
		s.command === undefined ? [] : [s.command],
	);
}

/** Whether a scenario exercises the command a dispatch key names. */
function exercisesKey(scenario: Scenario, key: string): boolean {
	const [verb, resource] = key.split(":");
	// A verb-wide key (`cluster-api:`, `hub:`) dispatches every command with
	// that verb; the coverage map does not list these generated commands, so
	// match the verb the command line names directly.
	if (resource === "" && usesPlugin(scenario, verb)) return true;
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
		// A change to a git-repo fixture's source selects its scenarios.
		for (const s of scenarios) {
			if (
				s.gitRepos.some(
					(r) => file === r.source || file.startsWith(`${r.source}/`),
				)
			)
				selected.add(s.file);
		}
		if (file.startsWith("tests/scenarios/")) {
			if (known.has(file)) selected.add(file);
			continue;
		}
		if (file.startsWith("src/commands/")) {
			const keys = dispatch.get(file);
			if (!keys) return { all: true };
			const hits = scenarios.filter((s) =>
				keys.some((k) => exercisesKey(s, k)),
			);
			// Fail open: a command no scenario exercises runs every scenario.
			if (hits.length === 0) return { all: true };
			for (const s of hits) selected.add(s.file);
			continue;
		}
		if (file.startsWith("default-plugins/")) {
			const plugin = file.split("/")[1];
			const isDir = file.split("/").length > 2;
			if (!isDir || plugin === "shared") return { all: true };
			const hits = scenarios.filter((s) => usesPlugin(s, plugin));
			// Fail open: a plugin no scenario uses runs every scenario.
			if (hits.length === 0) return { all: true };
			for (const s of hits) selected.add(s.file);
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

/** Where the per-file scenario durations (seconds) are recorded. */
export const SCENARIO_DURATIONS_FILE = join(
	ROOT,
	"tests",
	"scenarios",
	"scenario-durations.json",
);

/** Shard `index` of `total` of the selected scenario files. */
export function shardScenarios(
	files: readonly string[],
	durations: Durations,
	index: number,
	total: number,
): string[] {
	return shardFiles(files, durations, index, total, (file) => file);
}

/**
 * Seconds per scenario file from `node --test` TAP output: the
 * `duration_ms` of each top-level `ok N - tests/scenarios/….md` (or
 * `not ok`). CI log timestamps before each line are ignored.
 */
export function durationsFromTap(log: string): Record<string, number> {
	const out: Record<string, number> = {};
	let file: string | undefined;
	for (const raw of log.split("\n")) {
		const line = raw.replace(/^\S+Z /, "").replace(/\r$/, "");
		const done = /^(?:not )?ok \d+ - (tests\/scenarios\/\S+\.md)$/.exec(line);
		if (done) {
			file = done[1];
			continue;
		}
		if (file === undefined) continue;
		const ms = /^ {2}duration_ms: ([\d.]+)/.exec(line);
		if (ms) {
			out[file] = Math.round(Number(ms[1]) / 100) / 10;
			file = undefined;
		} else if (!/^ {2}/.test(line)) {
			file = undefined;
		}
	}
	return out;
}

function readDurations(): Durations {
	return existsSync(SCENARIO_DURATIONS_FILE)
		? JSON.parse(readFileSync(SCENARIO_DURATIONS_FILE, "utf8"))
		: {};
}

if (import.meta.main && process.argv[2] === "--update-durations") {
	const logs = process.argv.slice(3);
	if (logs.length === 0) {
		console.error("Usage: select-scenarios.ts --update-durations <log>...");
		process.exit(2);
	}
	const found: Record<string, number> = Object.assign(
		{},
		...logs.map((log) => durationsFromTap(readFileSync(log, "utf8"))),
	);
	if (Object.keys(found).length === 0) {
		console.error(`No scenario durations in ${logs.join(", ")}; unchanged.`);
		process.exit(1);
	}
	// Merge over the recorded durations; drop files that no longer exist.
	const existing = new Set(allScenarioFiles());
	const merged = Object.fromEntries(
		Object.entries({ ...readDurations(), ...found })
			.filter(([file]) => existing.has(file))
			.sort(([a], [b]) => a.localeCompare(b)),
	);
	writeFileSync(
		SCENARIO_DURATIONS_FILE,
		`${JSON.stringify(merged, null, "\t")}\n`,
	);
	console.log(
		`Recorded ${Object.keys(found).length} scenario durations in ${SCENARIO_DURATIONS_FILE}`,
	);
	process.exit(0);
}

/** Every `.ts` file under `src/` (repo-relative path → source). */
export function commandSources(): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of readdirSync(join(ROOT, "src"), {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
		const abs = join(entry.parentPath, entry.name);
		const rel = relative(ROOT, abs).replace(/\\/g, "/");
		out.set(rel, readFileSync(abs, "utf8"));
	}
	return out;
}

if (import.meta.main) {
	const all = process.argv.includes("--all");
	const shardAt = process.argv.indexOf("--shard");
	const shard =
		shardAt >= 0 ? parseShard(process.argv[shardAt + 1] ?? "") : undefined;
	const input = all ? "" : readFileSync(0, "utf8");
	const scenarios = allScenarioFiles().map((file) =>
		parseScenario(file, readFileSync(join(ROOT, file), "utf8")),
	);
	const dispatchFile = join(ROOT, "src", "command-dispatch.ts");
	const dispatch = existsSync(dispatchFile)
		? withHelperKeys(
				dispatchKeysByFile(readFileSync(dispatchFile, "utf8")),
				commandSources(),
			)
		: new Map<string, string[]>();
	const result = selectScenarios(input.split("\n"), scenarios, dispatch);
	const selected =
		all || result.all ? scenarios.map((s) => s.file) : result.files;
	const files = shard
		? shardScenarios(selected, readDurations(), shard.index, shard.total)
		: selected;
	if (files.length > 0) process.stdout.write(`${files.join("\n")}\n`);
}
