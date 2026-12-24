/**
 * Declarative command registry — single source of truth for all
 * verb×resource combinations, their flags, constraints, and metadata.
 *
 * Consumers (help, completion, validation, dispatch) derive their
 * data from this registry instead of maintaining separate copies.
 */

import {
	clusterApiCatalog,
	clusterApiOperationWords,
	clusterApiResources,
	hubApiCatalog,
} from "../utils/index.ts";
import {
	apiCatalogFlags,
	CLUSTER_API_FLAGS,
	clusterApiFlags,
	HUB_FLAGS,
	hubApiFlags,
	replaceFlags,
} from "./registry/api-catalog.ts";
import { ASSIGNMENT_COMMANDS } from "./registry/assignment.ts";
import {
	type CommandDef,
	type FlagDef,
	GLOBAL_FLAGS,
	RESOURCE_ALIASES,
	SEARCH_FLAGS,
} from "./registry/common.ts";
import { GET_PD_FLAGS, GET_PD_POSITIONALS } from "./registry/flags.ts";
import { MUTATING_COMMANDS } from "./registry/mutating.ts";
import { OPERATIONAL_COMMANDS } from "./registry/operational.ts";
import { PROFILE_PLUGIN_COMMANDS } from "./registry/profiles-plugins.ts";
import { READ_COMMANDS } from "./registry/read.ts";
import { SESSION_COMMANDS } from "./registry/session.ts";
import { UTILITY_COMMANDS } from "./registry/utility.ts";

export * from "./registry/common.ts";
export { apiCatalogFlags, GET_PD_FLAGS, GET_PD_POSITIONALS };

/**
 * The command group modules under `registry/`, in registry order. A new
 * command's declaration goes in its group's module. The order is significant:
 * it drives the order of help, completions and generated docs.
 */
export const COMMAND_REGISTRY_MODULES = {
	read: READ_COMMANDS,
	mutating: MUTATING_COMMANDS,
	assignment: ASSIGNMENT_COMMANDS,
	operational: OPERATIONAL_COMMANDS,
	"profiles-plugins": PROFILE_PLUGIN_COMMANDS,
	session: SESSION_COMMANDS,
	utility: UTILITY_COMMANDS,
} as const satisfies Record<string, Record<string, CommandDef>>;

/** Every command, assembled from {@link COMMAND_REGISTRY_MODULES}. */
export const COMMAND_REGISTRY = {
	...READ_COMMANDS,
	...MUTATING_COMMANDS,
	...ASSIGNMENT_COMMANDS,
	...OPERATIONAL_COMMANDS,
	...PROFILE_PLUGIN_COMMANDS,
	...SESSION_COMMANDS,
	...UTILITY_COMMANDS,
} satisfies Record<string, CommandDef>;

/**
 * Pick up a refreshed (or reset) catalog in this process: read the
 * catalog cache of `namespace` again and rebuild its query and file flags,
 * so help and completions generated afterwards show its operations.
 */
export function reloadApiCatalog(namespace: "cluster-api" | "hub"): void {
	if (namespace === "hub") {
		hubApiCatalog.reload();
		replaceFlags(HUB_FLAGS, hubApiFlags());
		replaceResources(
			"hub",
			hubApiCatalog.resources(),
			hubApiCatalog.operationWords(),
		);
	} else {
		clusterApiCatalog.reload();
		replaceFlags(CLUSTER_API_FLAGS, clusterApiFlags());
		replaceResources(
			"cluster-api",
			clusterApiResources(),
			clusterApiOperationWords(),
		);
	}
}

/** Point the registry entry of `namespace` at the reloaded command words. */
function replaceResources(
	namespace: "cluster-api" | "hub",
	resources: string[],
	words: Record<string, string[]>,
): void {
	const entry = COMMAND_REGISTRY[namespace];
	if (!entry) return;
	entry.resources = resources;
	entry.resourceWords = words;
}

/**
 * String-indexed view of {@link COMMAND_REGISTRY} for dynamic lookups by
 * unvalidated verb strings. The registry itself is declared with `satisfies`
 * so its literal key/value types drive compile-time inference (see {@link Verb}
 * and `ResolvedFlags`); this view widens it to
 * `Record<string, CommandDef | undefined>` through a typed declaration — not an
 * `as` cast — so runtime string indexing needs no `biome-ignore lint/plugin`
 * suppression.
 *
 * The value type is intentionally `CommandDef | undefined`: indexing with an
 * arbitrary CLI verb can miss, and this keeps callers honest about handling the
 * absent case. For entry iteration, use {@link commandRegistryEntries} instead,
 * whose values are always present.
 */
export const COMMAND_REGISTRY_BY_VERB: Readonly<
	Record<string, CommandDef | undefined>
> = COMMAND_REGISTRY;

/**
 * Typed entries of {@link COMMAND_REGISTRY} for iteration. `COMMAND_REGISTRY` is
 * declared with `satisfies`, so its inferred value type is a union of literal
 * command shapes (some without optional fields like `aliases`). This helper
 * views each value as the full {@link CommandDef} — the values are always
 * present, so no `undefined` handling is needed — without an `as` cast.
 */
export function commandRegistryEntries(): [string, CommandDef][] {
	return Object.entries(COMMAND_REGISTRY);
}

/** Union of all known verb names, derived from COMMAND_REGISTRY keys. */
export type Verb = keyof typeof COMMAND_REGISTRY;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Maps verb aliases to their canonical verb names.
 * Built from COMMAND_REGISTRY aliases fields.
 * e.g. { "rm": ["remove", "unload"], "w": ["watch"] }
 */
export const VERB_ALIASES: Record<string, string[]> = (() => {
	const map: Record<string, string[]> = {};
	for (const [verb, def] of commandRegistryEntries()) {
		for (const alias of def.aliases ?? []) {
			if (!map[alias]) {
				map[alias] = [];
			}
			map[alias].push(verb);
		}
	}
	return map;
})();

/**
 * Resolve a resource alias to its canonical form.
 * Returns the input unchanged if no alias exists.
 */
export function resolveAlias(resource: string): string {
	if (!Object.hasOwn(RESOURCE_ALIASES, resource)) return resource;
	return RESOURCE_ALIASES[resource];
}

/**
 * Whether `resource` (as typed or canonical) names a resource of `def`:
 * a declared resource or alias, a flag bucket, or a deprecated resource.
 * The `""` free-text bucket never counts.
 */
export function isKnownResource(def: CommandDef, resource: string): boolean {
	if (!resource) return false;
	const known = new Set<string>();
	for (const r of def.resources ?? []) {
		known.add(r);
		known.add(resolveAlias(r));
	}
	for (const r of Object.keys(def.resourceFlags ?? {})) known.add(r);
	for (const r of Object.keys(def.deprecatedResources ?? {})) known.add(r);
	for (const r of Object.keys(def.resourceOperations ?? {})) known.add(r);
	known.delete("");
	const canonical = resolveAlias(resource);
	return (
		known.has(resource) ||
		known.has(canonical) ||
		known.has(canonical.replace(/s$/, ""))
	);
}

/**
 * The flag bucket of `resource` for `def`: `resourceFlags[resource]`
 * (or its singular form). A verb with a `""` bucket (the free-text form,
 * `search <text>`) uses that bucket for no resource or for a positional
 * that is not one of its resources (#1674).
 */
export function resourceFlagBucket(
	def: CommandDef,
	resource: string,
): Record<string, FlagDef> | undefined {
	const buckets = def.resourceFlags;
	if (!buckets) return undefined;
	if (resource) {
		const bucket =
			buckets[resource] ?? buckets[resource.replace(/s$/, "")] ?? undefined;
		if (bucket) return bucket;
	}
	if (Object.hasOwn(buckets, "") && !isKnownResource(def, resource)) {
		return buckets[""];
	}
	return undefined;
}

/**
 * Look up a command definition by verb (resolves verb aliases).
 * For alias verbs that map to multiple commands (e.g. "rm" → remove + unload),
 * returns the first match. Use VERB_ALIASES directly for multi-target aliases.
 */
export function getCommandDef(verb: string): CommandDef | undefined {
	const direct = lookupCommandDef(verb);
	if (direct) return direct;
	if (!Object.hasOwn(VERB_ALIASES, verb)) return undefined;
	const targets = VERB_ALIASES[verb];
	return targets.length > 0 ? lookupCommandDef(targets[0]) : undefined;
}

/**
 * Look up a canonical verb's definition. Only own registry keys count, so
 * words like `constructor` or `toString` (inherited from `Object.prototype`)
 * are unknown verbs rather than crashing lookups.
 */
export function lookupCommandDef(verb: string): CommandDef | undefined {
	return Object.hasOwn(COMMAND_REGISTRY_BY_VERB, verb)
		? COMMAND_REGISTRY_BY_VERB[verb]
		: undefined;
}

/**
 * Resolve a verb alias to its canonical verb name.
 * Returns the input unchanged if it is already canonical (i.e. a direct
 * registry key) or if no alias mapping exists.
 *
 * For multi-target aliases (e.g. "rm" → ["remove", "unload"]),
 * disambiguates using the resource argument: picks the canonical verb
 * whose `resources` list includes `resource`. Falls back to the first
 * target when no resource is given or no match is found.
 *
 * Multi-target aliases should be unambiguous at declaration time: each
 * target verb should own a disjoint set of resources. If two targets
 * both declare the same resource, the first match wins — fix the
 * registry to remove the overlap rather than adding runtime tiebreakers.
 */
export function resolveVerbAlias(verb: string, resource?: string): string {
	// Already a canonical verb — no resolution needed.
	if (Object.hasOwn(COMMAND_REGISTRY, verb)) return verb;

	if (!Object.hasOwn(VERB_ALIASES, verb)) return verb;
	const targets = VERB_ALIASES[verb];
	if (!Array.isArray(targets) || targets.length === 0) return verb;

	// Unambiguous alias — single target.
	if (targets.length === 1) return targets[0];

	// Multi-target alias — disambiguate by resource.
	if (resource) {
		const normalizedResource = resolveAlias(resource);
		for (const candidate of targets) {
			const def = lookupCommandDef(candidate);
			if (def?.resources?.includes(normalizedResource)) {
				return candidate;
			}
		}
	}

	// Fallback: first target (matches getCommandDef behaviour).
	return targets[0];
}

/**
 * Get all flags accepted for a given verb, including global flags and any
 * resource-scoped flags declared under `resourceFlags`.
 */
export function getAcceptedFlags(
	verb: string,
): Record<string, FlagDef> | undefined {
	const def = getCommandDef(verb);
	if (!def) return undefined;
	const merged: Record<string, FlagDef> = { ...GLOBAL_FLAGS, ...def.flags };
	if (def.resourceFlags) {
		for (const rFlags of Object.values(def.resourceFlags)) {
			Object.assign(merged, rFlags);
		}
	}
	return merged;
}

/**
 * Check whether a verb×resource combination is valid.
 * Accepts both raw aliases and canonical resource names.
 */
export function isValidCommand(verb: string, resource: string): boolean {
	const def = getCommandDef(verb);
	if (!def) return false;
	if (!def.requiresResource) return true;

	const canonical = resolveAlias(resource);
	return (
		def.resources.includes(resource) ||
		def.resources.includes(canonical) ||
		def.resources.some((r) => resolveAlias(r) === canonical)
	);
}

/**
 * Derive a flat parseArgs options table from the registry: every flag of
 * every command plus the globals.
 *
 * **Not used to parse the command line.** `src/index.ts` parses in two
 * stages (`src/framework/argv-parser.ts`), each against the flag table
 * of the command actually being run, so a flag name never has to have one
 * type for the whole CLI. This flat view remains as a registry-wide summary
 * (used by the structural tests that assert every registered flag is
 * representable).
 *
 * When the same flag name appears with different types across commands
 * (e.g. `--variables` is boolean for `get pi` but string for `create pi`),
 * "string" wins because parseArgs with `type: "string"` can accept any
 * value, whereas `type: "boolean"` would discard the string payload.
 */
export function deriveParseArgsOptions(
	pluginFlags?: Record<string, Record<string, FlagDef>>,
): Record<
	string,
	{ type: "string" | "boolean"; short?: string; multiple?: boolean }
> {
	const options: Record<
		string,
		{ type: "string" | "boolean"; short?: string; multiple?: boolean }
	> = {};

	function addFlags(flags: Record<string, FlagDef>): void {
		for (const [name, def] of Object.entries(flags)) {
			const existing = options[name];
			if (!existing) {
				options[name] = {
					type: def.type,
					...(def.short && { short: def.short }),
					...(def.multiple && { multiple: true }),
				};
			} else {
				// String is more permissive — upgrade when any usage is string
				if (def.type === "string") existing.type = "string";
				if (def.short && !existing.short) existing.short = def.short;
				if (def.multiple) existing.multiple = true;
			}
		}
	}

	// Global flags
	addFlags(GLOBAL_FLAGS);

	// Search flags
	addFlags(SEARCH_FLAGS);

	// All command-specific flags
	for (const cmd of Object.values(COMMAND_REGISTRY)) {
		addFlags(cmd.flags);
		// Include resource-specific flags so parseArgs can parse them
		if ("resourceFlags" in cmd && cmd.resourceFlags) {
			for (const rFlags of Object.values(cmd.resourceFlags)) {
				addFlags(rFlags);
			}
		}
	}

	// Add plugin flags if provided
	if (pluginFlags) {
		for (const commandFlags of Object.values(pluginFlags)) {
			addFlags(commandFlags);
		}
	}

	return options;
}
