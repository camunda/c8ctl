/**
 * Which curated commands and flags the acceptance scenarios exercise (#1211).
 *
 * A coverage entry is `verb:resource` (or `verb` for a verb without
 * resources) for a command, and `verb:resource --flag` for each of its
 * flags except the global ones. Generated `cluster-api` and `hub` operations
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
]);

const GLOBAL_FLAG_NAMES = new Set(Object.keys(GLOBAL_FLAGS));

function canonicalResources(resources: readonly string[]): string[] {
	return [...new Set(resources.map(resolveAlias))];
}

/** Every curated coverage entry derived from COMMAND_REGISTRY, sorted. */
export function requiredCoverage(): string[] {
	const out = new Set<string>();
	for (const [verb, def] of commandRegistryEntries()) {
		if (GENERATED_VERBS.has(verb)) continue;
		const resources = canonicalResources(def.resources);
		const scopes = resources.length === 0 ? [""] : resources;
		for (const resource of scopes) {
			const command = resource === "" ? verb : `${verb}:${resource}`;
			out.add(command);
			// Same merge stage 2 parses with: verb-level flags plus the
			// resource's bucket.
			const flags = {
				...def.flags,
				...(resource === "" ? {} : def.resourceFlags?.[resource]),
			};
			for (const flag of Object.keys(flags)) {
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
	if (resources.length > 0) {
		const resource = parsed.normalizedResource;
		if (resource === "" || !resources.includes(resource)) return [];
		command = `${verb}:${resource}`;
		flags = { ...def.flags, ...def.resourceFlags?.[resource] };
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
