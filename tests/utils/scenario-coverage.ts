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
	resolveAlias,
	resolveVerbAlias,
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
			const flags =
				(resource !== "" && def.resourceFlags?.[resource]) || def.flags;
			for (const flag of Object.keys(flags)) {
				if (!GLOBAL_FLAG_NAMES.has(flag)) out.add(`${command} --${flag}`);
			}
		}
	}
	return [...out].sort();
}

/** The coverage entries one command line (`c8 …`) exercises. */
export function coverageOfCommand(line: string): string[] {
	const { args } = parseCommand(line);
	const positionals = args.filter((a) => !a.startsWith("-"));
	const verbWord = positionals[0];
	if (verbWord === undefined) return [];
	const verb = resolveVerbAlias(verbWord, positionals[1]);
	const def = getCommandDef(verb);
	if (!def || GENERATED_VERBS.has(verb)) return [];
	const resources = canonicalResources(def.resources);
	let command = verb;
	let flags = def.flags;
	if (resources.length > 0) {
		const resource =
			positionals[1] === undefined ? undefined : resolveAlias(positionals[1]);
		if (resource === undefined || !resources.includes(resource)) return [];
		command = `${verb}:${resource}`;
		flags = def.resourceFlags?.[resource] ?? def.flags;
	}
	const out = [command];
	const shortToName = new Map<string, string>();
	for (const [name, f] of Object.entries(flags)) {
		if (f.short) shortToName.set(f.short, name);
	}
	for (const arg of args) {
		let name: string | undefined;
		if (arg.startsWith("--")) name = arg.slice(2).split("=")[0];
		else if (/^-[A-Za-z]$/.test(arg)) name = shortToName.get(arg.slice(1));
		if (
			name !== undefined &&
			Object.hasOwn(flags, name) &&
			!GLOBAL_FLAG_NAMES.has(name)
		) {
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
