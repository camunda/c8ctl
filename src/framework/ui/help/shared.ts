import {
	COMMAND_REGISTRY,
	type CommandDef,
	ENVIRONMENT_VARIABLES_HELP,
	type FlagDef,
	GLOBAL_FLAGS,
	lookupCommandDef,
	RESOURCE_ALIASES,
	SEARCH_FLAGS,
} from "../../command-registry.ts";
import type { HelpLevelJson } from "../help-levels.ts";

/** Typed entries for COMMAND_REGISTRY — avoids `as CommandDef` on every loop. */
export function registryEntries(): [string, CommandDef][] {
	return Object.entries(COMMAND_REGISTRY);
}

/** Typed entries for a flag record — avoids `as FlagDef` on every loop. */
export function flagEntries(
	flags: Record<string, FlagDef>,
): [string, FlagDef][] {
	return Object.entries(flags);
}

/** Look up a verb in COMMAND_REGISTRY, returning undefined for unknown verbs. */
export function lookupVerb(verb: string): CommandDef | undefined {
	return lookupCommandDef(verb);
}

interface HelpFlag {
	flag: string;
	type: string;
	description: string;
	short?: string;
	appliesTo?: string;
}

/** Global, search and agent flags plus env vars: the envelope of plugin help JSON. */
interface SharedFlagsJson {
	globalFlags: HelpFlag[];
	searchFlags: HelpFlag[];
	agentFlags: HelpFlag[];
	environmentVariables: Array<{ name: string; description: string }>;
}

/** The root help level's JSON: the shared level shape plus root-only facts. */
export interface RootHelpJson extends HelpLevelJson {
	level: "root";
	version: string;
	resourceAliases: Record<string, string>;
	environmentVariables: Array<{ name: string; description: string }>;
}

/**
 * Derive the display name for a resource, showing long name with alias.
 * e.g. "pi" → "process-instance (pi)", "jobs" → "jobs"
 */
export function resourceDisplayName(resource: string): string {
	const canonical = RESOURCE_ALIASES[resource];
	// No alias mapping — show as-is
	if (!canonical || canonical === resource) return resource;
	// Resource is longer than canonical (e.g. "process-instances" → "process-instance")
	if (resource.length > canonical.length) return `${resource} (${canonical})`;
	// Resource is a short alias (e.g. "pi" → "process-instance")
	return `${canonical} (${resource})`;
}

/**
 * Format a single flag for display.
 */
export function formatFlag(name: string, def: FlagDef, col: number): string {
	const flag = def.short ? `--${name}, -${def.short}` : `--${name}`;
	const typeHint = def.type === "string" ? ` <${name}>` : "";
	return `    ${(flag + typeHint).padEnd(col)}${def.description}`;
}

/** Short resource aliases → "canonical(s)", as on the root help page. */
export function shortResourceAliases(): Record<string, string> {
	const aliases: Record<string, string> = {};
	for (const [alias, canonical] of Object.entries(RESOURCE_ALIASES)) {
		if (alias.length <= 4 && alias !== canonical) {
			aliases[alias] = `${canonical}(s)`;
		}
	}
	return aliases;
}

/** Search flags shared by every list/search resource, plus their per-resource filters. */
export function searchFlagEntries(): [string, FlagDef][] {
	const entries: [string, FlagDef][] = [];
	const seen = new Set<string>();
	for (const [name, def] of flagEntries(SEARCH_FLAGS)) {
		seen.add(name);
		entries.push([name, def]);
	}
	for (const verb of ["list", "search"] as const) {
		const cmdDef = lookupVerb(verb);
		for (const resourceFlags of Object.values(cmdDef?.resourceFlags ?? {})) {
			for (const [name, fd] of flagEntries(resourceFlags)) {
				if (!seen.has(name)) {
					seen.add(name);
					entries.push([name, fd]);
				}
			}
		}
	}
	return entries;
}

/** The flag envelope that plugin and passthrough help JSON carries. */
export function sharedFlagsJson(): SharedFlagsJson {
	return {
		globalFlags: flagEntries(GLOBAL_FLAGS).map(([name, def]) => ({
			flag: `--${name}`,
			type: def.type,
			description: def.description,
			...(def.short ? { short: `-${def.short}` } : {}),
		})),
		searchFlags: searchFlagEntries().map(([name, def]) => ({
			flag: `--${name}`,
			type: def.type,
			description: def.description,
		})),
		agentFlags: flagEntries(GLOBAL_FLAGS)
			.filter(([, f]) => f.agentDescription)
			.map(([name, f]) => ({
				flag: `--${name}`,
				type: f.type,
				description: (f.agentDescription ?? "").replace(/\n/g, " "),
				...(f.agentAppliesTo ? { appliesTo: f.agentAppliesTo } : {}),
			})),
		environmentVariables: ENVIRONMENT_VARIABLES_HELP.map((v) => ({ ...v })),
	};
}
