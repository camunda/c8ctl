/**
 * Which curated commands and flags the acceptance scenarios exercise (#1211).
 *
 * A coverage entry is `verb:resource` (or `verb` for a verb without
 * resources) for a command, and `verb:resource --flag` for each of its
 * flags except the global ones. Generated `cluster-api`, `hub` and `console` operations
 * are out of scope (camunda/api-test-generator covers them).
 */

import {
	commandRegistryEntries,
	GLOBAL_FLAGS,
	getCommandDef,
	parseVerbArgs,
	resolveAlias,
	splitGlobals,
} from "../../src/framework/index.ts";
import { parseCommand, type Scenario } from "./scenarios.ts";

/** Verbs whose operations are generated from an API catalogue. */
export const GENERATED_VERBS: ReadonlySet<string> = new Set([
	"cluster-api",
	"hub",
	"console",
]);

const GLOBAL_FLAG_NAMES = new Set(Object.keys(GLOBAL_FLAGS));

/**
 * Verbs that also run without a resource when one of these flags is given
 * (mirrors `isCompletionQuery` in src/index.ts): `c8 complete --line …` is
 * the completion query, a scope of its own. Its flags belong to that
 * resourceless scope, not to the verb's resources.
 */
export const RESOURCELESS_QUERY_FLAGS: Readonly<
	Record<string, readonly string[]>
> = {
	complete: ["line", "tokens"],
};

function canonicalResources(resources: readonly string[]): string[] {
	return [...new Set(resources.map(resolveAlias))];
}

/** Every curated coverage entry derived from COMMAND_REGISTRY, sorted. */
export function requiredCoverage(): string[] {
	const out = new Set<string>();
	for (const [verb, def] of commandRegistryEntries()) {
		if (GENERATED_VERBS.has(verb)) continue;
		const resources = canonicalResources(def.resources);
		const query = RESOURCELESS_QUERY_FLAGS[verb] ?? [];
		if (resources.length > 0 && query.length > 0) {
			out.add(verb);
			for (const flag of query) out.add(`${verb} --${flag}`);
		}
		const scopes = resources.length === 0 ? [""] : resources;
		for (const resource of scopes) {
			const command = resource === "" ? verb : `${verb}:${resource}`;
			out.add(command);
			// A deprecated resource runs its replacement's handler with the
			// same flags, so its flags are covered by the replacement's
			// scenarios; tests/unit/deprecated-search.test.ts pins that both
			// send the same request. Only the command itself is required.
			if (
				resource !== "" &&
				Object.hasOwn(def.deprecatedResources ?? {}, resource)
			)
				continue;
			// Same merge stage 2 parses with: verb-level flags plus the
			// resource's bucket.
			const flags = {
				...def.flags,
				...(resource === "" ? {} : def.resourceFlags?.[resource]),
			};
			for (const flag of Object.keys(flags)) {
				if (resource !== "" && query.includes(flag)) continue;
				if (!GLOBAL_FLAG_NAMES.has(flag)) out.add(`${command} --${flag}`);
			}
		}
	}
	return [...out].sort();
}

/**
 * The coverage entries one command line (`c8 …`) exercises. The line is
 * split the way the CLI parses it (stage 1 globals, then stage 2 against
 * the verb's flags), so global flags and option values before or after the
 * verb are never mistaken for the verb or resource.
 */
export function coverageOfCommand(line: string): string[] {
	const { args } = parseCommand(line);
	const { verb: rawVerb, rest } = splitGlobals(args);
	if (rawVerb === undefined) return [];
	const parsed = parseVerbArgs({ rawVerb, rest });
	const verb = parsed.verb;
	const def = getCommandDef(verb);
	if (!def || GENERATED_VERBS.has(verb)) return [];
	const resources = canonicalResources(def.resources);
	let command = verb;
	let flags: Record<string, unknown> = def.flags;
	const query = RESOURCELESS_QUERY_FLAGS[verb] ?? [];
	const options = parsed.tokens.flatMap((t) =>
		t.kind === "option" ? [t.name] : [],
	);
	if (resources.length > 0 && parsed.normalizedResource === "") {
		if (!options.some((name) => query.includes(name))) return [];
		const out = [verb];
		for (const name of new Set(options)) {
			if (query.includes(name)) out.push(`${verb} --${name}`);
		}
		return out;
	}
	if (resources.length > 0) {
		const resource = parsed.normalizedResource;
		if (!resources.includes(resource)) return [];
		command = `${verb}:${resource}`;
		flags = Object.fromEntries(
			Object.entries({ ...def.flags, ...def.resourceFlags?.[resource] }).filter(
				([name]) => !query.includes(name),
			),
		);
	}
	const out = [command];
	for (const token of parsed.tokens) {
		if (token.kind !== "option") continue;
		const name = token.name;
		if (Object.hasOwn(flags, name) && !GLOBAL_FLAG_NAMES.has(name)) {
			out.push(`${command} --${name}`);
		}
	}
	return out;
}

/** Every coverage entry the scenarios exercise, automated or manual. */
export function scenarioCoverage(scenarios: readonly Scenario[]): Set<string> {
	const covered = new Set<string>();
	for (const scenario of scenarios) {
		for (const step of scenario.steps) {
			if (step.command === undefined) continue;
			for (const entry of coverageOfCommand(step.command)) covered.add(entry);
		}
	}
	return covered;
}

/**
 * Which branch the coverage allow-list is compared with, and whether that
 * comparison is required. `C8CTL_COVERAGE_BASE` (set by CI for every event:
 * pull requests, the merge queue, schedules and automation runs) wins, then
 * a pull request's `GITHUB_BASE_REF`, else `main`. In any CI run (`CI` or
 * `GITHUB_ACTIONS`) a missing base ref fails the guard instead of skipping
 * it, so no run mode bypasses the allow-list check.
 */
export function coverageBase(
	env: Readonly<Record<string, string | undefined>>,
): {
	ref: string;
	required: boolean;
} {
	const explicit =
		env.C8CTL_COVERAGE_BASE?.trim() || env.GITHUB_BASE_REF?.trim();
	const ref = (explicit || "main").replace(/^refs\/heads\//, "");
	const ci = [env.CI, env.GITHUB_ACTIONS].some(
		(v) => v !== undefined && v !== "" && v.toLowerCase() !== "false",
	);
	return { ref, required: Boolean(explicit) || ci };
}
