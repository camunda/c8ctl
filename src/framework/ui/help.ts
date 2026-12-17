/**
 * Help and version commands
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getLogger, type Logger } from "../../core/index.ts";
import type { InstalledExtension } from "../../services/index.ts";
import {
	type ApiCatalog,
	type ApiCommand,
	type ApiParamDoc,
	type ApiSchemaField,
	type CatalogOrigin,
	clusterApiCatalog,
	describeCatalogOrigin,
	hubApiCatalog,
	isRefreshableApiCatalog,
	isVersionNewer,
	sanitizeTerminalText,
} from "../../utils/index.ts";
import {
	COMMAND_REGISTRY,
	type CommandDef,
	ENVIRONMENT_VARIABLES_HELP,
	type FlagDef,
	GLOBAL_FLAGS,
	getCommandDef,
	lookupCommandDef,
	RESOURCE_ALIASES,
	SEARCH_FLAGS,
} from "../command-registry.ts";
import {
	extensionCatalog,
	findInstalledExtension,
	installedExtensions,
} from "../extensions.ts";
import {
	getPluginCommandsInfo,
	isPluginCommand,
	type PluginCommandInfo,
} from "../plugins/plugin-loader.ts";
import {
	buildBuiltinHelp,
	type HelpChildJson,
	type HelpFlagJson,
	type HelpLevelJson,
	jsonHelpCommand,
	resolveHelpVerb,
} from "./help-levels.ts";
import { HELP_TOPICS } from "./help-topics.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Typed entries for COMMAND_REGISTRY — avoids `as CommandDef` on every loop. */
function registryEntries(): [string, CommandDef][] {
	return Object.entries(COMMAND_REGISTRY);
}

/** Typed entries for a flag record — avoids `as FlagDef` on every loop. */
function flagEntries(flags: Record<string, FlagDef>): [string, FlagDef][] {
	return Object.entries(flags);
}

/** Look up a verb in COMMAND_REGISTRY, returning undefined for unknown verbs. */
function lookupVerb(verb: string): CommandDef | undefined {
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
function resourceDisplayName(resource: string): string {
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
function formatFlag(name: string, def: FlagDef, col: number): string {
	const flag = def.short ? `--${name}, -${def.short}` : `--${name}`;
	const typeHint = def.type === "string" ? ` <${name}>` : "";
	return `    ${(flag + typeHint).padEnd(col)}${def.description}`;
}

/** Short resource aliases → "canonical(s)", as on the root help page. */
function shortResourceAliases(): Record<string, string> {
	const aliases: Record<string, string> = {};
	for (const [alias, canonical] of Object.entries(RESOURCE_ALIASES)) {
		if (alias.length <= 4 && alias !== canonical) {
			aliases[alias] = `${canonical}(s)`;
		}
	}
	return aliases;
}

/** Search flags shared by every list/search resource, plus their per-resource filters. */
function searchFlagEntries(): [string, FlagDef][] {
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
function sharedFlagsJson(): SharedFlagsJson {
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

/**
 * The root help level as JSON (#1194): every command one line each (built-in
 * verbs, plugin commands, the generated API namespaces and extensions), the
 * global and search flags, aliases and env vars, and `next` pointing at
 * each command's own help. No examples and no per-resource flags: those
 * live one or two levels down, and `c8ctl catalog --json` is the full dump.
 */
export function buildRootHelpJson(
	version: string,
	pluginCommandsInfo: readonly PluginCommandInfo[],
): RootHelpJson {
	const children: HelpChildJson[] = [];
	for (const [verb, def] of registryEntries()) {
		const isApi = verb === "cluster-api" || verb === "hub";
		children.push({
			name: verb,
			aliases: [...(def.aliases ?? [])],
			usage: `c8ctl ${verb} ${deriveResourcePlaceholder(verb, def)}`.trim(),
			description: def.helpDescription ?? def.description,
			kind: isApi ? "api" : "built-in",
			mutating: def.mutating,
			// `c8ctl help --help --json` is root help; the help verb's own level
			// is reached through `help help`.
			help: jsonHelpCommand(verb === "help" ? ["help", "help"] : [verb]),
		});
	}
	for (const cmd of pluginCommandsInfo) {
		if (getCommandDef(cmd.commandName)) continue;
		children.push({
			name: cmd.commandName,
			aliases: [],
			usage: `c8ctl ${cmd.commandName}`,
			description: cmd.description || "",
			kind: "plugin",
			help: jsonHelpCommand([cmd.commandName]),
		});
	}
	for (const extension of reachableExtensions()) {
		children.push({
			name: extension.manifest.name,
			aliases: [],
			usage: `c8ctl ${extension.manifest.name} <resource> <verb> [args]`,
			description: extensionDescription(extension),
			kind: "extension",
			mutating: true,
			help: jsonHelpCommand([extension.manifest.name]),
		});
	}
	const flags: HelpFlagJson[] = [
		...flagEntries(GLOBAL_FLAGS).map(([name, def]) => ({
			name: `--${name}`,
			...(def.short ? { short: `-${def.short}` } : {}),
			type: def.type,
			description: def.description,
			scope: "global" as const,
			...(def.agentDescription
				? { agentDescription: def.agentDescription.replace(/\n/g, " ") }
				: {}),
			...(def.agentAppliesTo ? { appliesTo: def.agentAppliesTo } : {}),
		})),
		...searchFlagEntries().map(([name, def]) => ({
			name: `--${name}`,
			type: def.type,
			description: def.description,
			scope: "search" as const,
		})),
	];
	return {
		level: "root",
		command: "c8ctl",
		version,
		usage: "c8ctl <command> [resource] [options]",
		description: "Camunda 8 CLI",
		children,
		flags,
		resourceAliases: shortResourceAliases(),
		environmentVariables: ENVIRONMENT_VARIABLES_HELP.map((v) => ({ ...v })),
		notes: [
			"Help narrows per level: c8ctl help <verb>, then c8ctl <verb> <resource> --help.",
			"Add --json to any help for this shape; follow `next` for the level below.",
			"Full machine-readable dump: c8ctl catalog --json. What can come next: c8ctl complete --json --line '<partial command>'.",
		],
		next: children.map((c) => c.help),
	};
}

/**
 * Get package version
 */
export function getVersion(): string {
	const packagePath = join(__dirname, "../../../package.json");
	const packageJson = JSON.parse(readFileSync(packagePath, "utf-8"));
	return packageJson.version;
}

/**
 * Display version
 */
export function showVersion(): void {
	getLogger().info(`c8ctl v${getVersion()}`, {
		stream: "stdout",
		essential: true,
	});
}

// ─── Derived help generation ─────────────────────────────────────────────────

/**
 * Derive the resource placeholder for a command's help line.
 * Uses helpResource override if set, otherwise auto-derives from
 * resources list, positionals, and requiresResource flag.
 */
function deriveResourcePlaceholder(_verb: string, def: CommandDef): string {
	if (def.helpResource) return def.helpResource;

	const resources = def.resources;

	// Single-resource commands: show "resource <positional>"
	if (resources.length === 1) {
		const canonical = RESOURCE_ALIASES[resources[0]] ?? resources[0];
		const positionals = def.resourcePositionals?.[canonical];
		if (positionals && positionals.length > 0) {
			const posArgs = positionals
				.map((p) => (p.required ? `<${p.name}>` : `[${p.name}]`))
				.join(" ");
			return `${resources[0]} ${posArgs}`;
		}
		return resources[0];
	}

	// Multi-resource commands
	if (resources.length > 1 && def.requiresResource) {
		// Find common positional shape across resources
		const allPositionals = def.resourcePositionals
			? Object.values(def.resourcePositionals)
			: [];

		if (allPositionals.length > 0) {
			// Use the first resource's positionals as representative
			const first = allPositionals[0];
			if (first.length > 0) {
				const posArgs = first
					.map((p) => (p.required ? `<${p.name}>` : `[${p.name}]`))
					.join(" ");
				return `<resource> ${posArgs}`;
			}
		}
		return "<resource>";
	}

	return "";
}

/**
 * Build the resource suffix for description (e.g. "(pi, pd, ut, inc)")
 * Shows the valid resources when the placeholder is generic (<resource>, <app>).
 */
function deriveResourceSuffix(verb: string, def: CommandDef): string {
	if (def.resources.length === 0) return "";
	const placeholder = deriveResourcePlaceholder(verb, def);
	// Show suffix only when placeholder is generic (contains <resource> or <app>)
	if (placeholder.includes("<resource>") || placeholder.includes("<app>")) {
		return ` (${def.resources.join(", ")})`;
	}
	return "";
}

/**
 * Generate the Commands section lines from the registry.
 */
function generateCommandLines(): string {
	const lines: string[] = [];
	const DESC_COL = 36; // description starts at column 36

	for (const [verb, def] of registryEntries()) {
		const resource = deriveResourcePlaceholder(verb, def);
		const desc = def.helpDescription ?? def.description;
		const suffix = deriveResourceSuffix(verb, def);

		// Ensure at least 2 spaces between verb and resource, and between resource and desc
		const verbPadded = verb.length >= 10 ? `${verb}  ` : verb.padEnd(10);
		const leftPart = `  ${verbPadded}${resource}`;
		const padding = Math.max(2, DESC_COL - leftPart.length);
		lines.push(`${leftPart}${" ".repeat(padding)}${desc}${suffix}`);
	}

	return lines.join("\n");
}

/**
 * Generate the top-level Flags section.
 *
 * Per #321, this lists ONLY truly global flags (the keys in GLOBAL_FLAGS).
 * Command-specific flags are surfaced via `c8ctl help <verb>` instead.
 */
function generateFlagsSection(): string {
	// Per #321, the top-level Flags section lists ONLY truly global flags.
	// Command-specific flags belong in `c8ctl help <verb>`.
	const lines: string[] = [];
	const FLAG_COL = 36;
	for (const [name, def] of flagEntries(GLOBAL_FLAGS)) {
		const flag = def.short ? `--${name}, -${def.short}` : `--${name}`;
		const typeHint = def.type === "string" ? ` <${name}>` : "";
		lines.push(`  ${(flag + typeHint).padEnd(FLAG_COL)}${def.description}`);
	}
	return lines.join("\n");
}

/**
 * Generate the Environment Variables section from ENVIRONMENT_VARIABLES_HELP.
 * These are the CAMUNDA_* variables c8ctl resolves when no `--profile` or
 * session profile is selected — documented here so an SDK project's `.env`
 * (CAMUNDA_REST_ADDRESS, CAMUNDA_AUTH_STRATEGY, …) is discoverable.
 */
function generateEnvironmentVariablesSection(): string {
	const lines: string[] = [];
	const COL = 28;
	for (const { name, description } of ENVIRONMENT_VARIABLES_HELP) {
		lines.push(`  ${name.padEnd(COL)}${description}`);
	}
	lines.push(
		"  Env vars apply when no --profile or session profile is selected; a profile always wins.",
	);
	return lines.join("\n");
}

/**
 * Generate the Search Flags section from SEARCH_FLAGS and
 * all unique search-specific flags across command resourceFlags.
 */
function generateSearchFlagsSection(): string {
	const lines: string[] = [];
	const FLAG_COL = 36;

	// Collect unique search flags from list and search commands
	const searchFlagMap = new Map<string, FlagDef>();
	for (const verb of ["list", "search"] as const) {
		const def: CommandDef = COMMAND_REGISTRY[verb];
		if (def.resourceFlags) {
			for (const resourceFlags of Object.values(def.resourceFlags)) {
				for (const [name, flagDef] of Object.entries(resourceFlags)) {
					if (!searchFlagMap.has(name)) {
						searchFlagMap.set(name, flagDef);
					}
				}
			}
		}
	}

	// Search/list shared flags
	for (const [name, def] of Object.entries(SEARCH_FLAGS)) {
		const typeHint = def.type === "string" ? ` <${name}>` : "";
		lines.push(
			`  ${(`--${name}${typeHint}`).padEnd(FLAG_COL)}${def.description}`,
		);
	}

	// Separate case-sensitive and case-insensitive flags
	const caseSensitive: [string, FlagDef][] = [];
	const caseInsensitive: [string, FlagDef][] = [];

	for (const [name, def] of searchFlagMap) {
		// Skip flags already in SEARCH_FLAGS
		if (name in SEARCH_FLAGS) continue;
		if (
			name.startsWith("i") &&
			name.length > 1 &&
			name[1] === name[1].toLowerCase()
		) {
			// Check if there's a non-i version
			const baseName = name.slice(1);
			const firstLower = baseName[0].toLowerCase() + baseName.slice(1);
			if (searchFlagMap.has(firstLower)) {
				caseInsensitive.push([name, def]);
				continue;
			}
		}
		caseSensitive.push([name, def]);
	}

	for (const [name, def] of caseSensitive) {
		const typeHint = def.type === "string" ? ` <${name}>` : "";
		lines.push(
			`  ${(`--${name}${typeHint}`).padEnd(FLAG_COL)}${def.description}`,
		);
	}

	if (caseInsensitive.length > 0) {
		lines.push("");
		lines.push("  Case-Insensitive Search (--i prefix):");
		for (const [name, def] of caseInsensitive) {
			const typeHint = def.type === "string" ? " <pattern>" : "";
			lines.push(
				`  ${(`--${name}${typeHint}`).padEnd(FLAG_COL)}${def.description}`,
			);
		}
	}

	return lines.join("\n");
}

/**
 * Generate resource aliases section from RESOURCE_ALIASES.
 */
function generateResourceAliases(): string {
	// Collect unique alias → long-name mappings
	// We want to show short aliases (pi, pd, ut, inc, msg, auth, mr)
	const displayed = new Map<string, string>();
	for (const [alias, canonical] of Object.entries(RESOURCE_ALIASES)) {
		// Only show short aliases (not the long plural forms)
		if (alias.length <= 4 && alias !== canonical) {
			if (!displayed.has(alias)) {
				// Find the plural/long form for display
				const plural = Object.entries(RESOURCE_ALIASES).find(
					([k, v]) => v === canonical && k.includes("-") && k !== alias,
				);
				const displayName = plural ? `${canonical}(s)` : canonical;
				displayed.set(alias, displayName);
			}
		}
	}

	const lines: string[] = [];
	for (const [alias, longName] of displayed) {
		lines.push(`  ${alias.padEnd(5)}= ${longName}`);
	}
	return lines.join("\n");
}

/**
 * Generate the "For detailed help" footer from commands with hasDetailedHelp.
 */
function generateHelpFooter(): string {
	const lines: string[] = [];
	const CMD_COL = 35;

	for (const [verb, def] of registryEntries()) {
		if (def.hasDetailedHelp) {
			const label =
				def.helpFooterLabel ?? `Show ${verb} command with all flags`;
			lines.push(`  ${`c8ctl help ${verb}`.padEnd(CMD_COL)}${label}`);
		}
	}

	// Special entries: profiles and plugin (virtual help topics)
	lines.push(
		`  ${`c8ctl help profiles`.padEnd(CMD_COL)}Show profile management help`,
	);
	lines.push(
		`  ${`c8ctl help plugin`.padEnd(CMD_COL)}Show plugin management help`,
	);
	lines.push(
		`  ${`c8ctl help plugins`.padEnd(CMD_COL)}Show plugin management help (alias)`,
	);

	return lines.join("\n");
}

/**
 * Generate the Examples section from registry helpExamples.
 */
function generateExamplesSection(): string {
	const lines: string[] = [];
	const DESC_COL = 36;

	for (const [, def] of registryEntries()) {
		if (!def.helpExamples) continue;
		for (const ex of def.helpExamples) {
			const padding = Math.max(2, DESC_COL - ex.command.length - 2);
			lines.push(`  ${ex.command}${" ".repeat(padding)}${ex.description}`);
		}
	}

	return lines.join("\n");
}

/**
 * Generate the Agent Flags section from GLOBAL_FLAGS entries
 * that have agentDescription set.
 */
function generateAgentFlagsSection(): string {
	const lines: string[] = [];

	for (const [name, def] of flagEntries(GLOBAL_FLAGS)) {
		if (!def.agentDescription) continue;
		const typeHint = def.type === "string" ? ` <${name}>` : "";
		const flag = `--${name}${typeHint}`;
		const descLines = def.agentDescription.split("\n");
		// First line: flag + first description line
		lines.push(`  ${flag.padEnd(22)}${descLines[0]}`);
		// Continuation lines: indented to align
		for (let i = 1; i < descLines.length; i++) {
			lines.push(`  ${"".padEnd(22)}${descLines[i]}`);
		}
		if (def.agentAppliesTo) {
			lines.push(`  ${"".padEnd(22)}Applies to ${def.agentAppliesTo}.`);
		}
		lines.push("");
	}

	return lines.join("\n").trimEnd();
}

/**
 * Display the full reference (`c8ctl help all`): every command, flag,
 * environment variable, alias and example, including plugin examples.
 */
export function showFullHelp(): void {
	const logger = getLogger();
	const version = getVersion();
	const pluginCommandsInfo = getPluginCommandsInfo();

	// JSON mode: emit structured command tree for machine consumption
	if (logger.mode === "json") {
		logger.json(buildRootHelpJson(version, pluginCommandsInfo));
		return;
	}

	let pluginSection = "";
	if (pluginCommandsInfo.length > 0) {
		pluginSection = "\n\nPlugin Commands:";
		for (const cmd of pluginCommandsInfo) {
			const desc = cmd.description ? `  ${cmd.description}` : "";
			pluginSection += sanitizeTerminalText(
				`\n  ${cmd.commandName.padEnd(20)}${desc}`,
			);
		}
	}

	const extensions = reachableExtensions();
	if (extensions.length > 0) {
		pluginSection += "\n\nExtension Commands:";
		for (const extension of extensions) {
			pluginSection += sanitizeTerminalText(
				`\n  ${extension.manifest.name.padEnd(20)}  ${extensionDescription(extension)}`,
			);
		}
	}

	let pluginExamples = "";
	for (const cmd of pluginCommandsInfo) {
		for (const ex of cmd.examples ?? []) {
			// Match generateExamplesSection: at least two spaces between the
			// command and its description, however long the command is.
			const padding = Math.max(2, 36 - ex.command.length - 2);
			pluginExamples += sanitizeTerminalText(
				`\n  ${ex.command}${" ".repeat(padding)}${ex.description}`,
			);
		}
	}

	const commandLines = generateCommandLines();
	const flagsSection = generateFlagsSection();
	const searchFlagsSection = generateSearchFlagsSection();
	const resourceAliases = generateResourceAliases();
	const helpFooter = generateHelpFooter();
	const examplesSection = generateExamplesSection();
	const agentFlagsSection = generateAgentFlagsSection();
	const envVarsSection = generateEnvironmentVariablesSection();

	console.log(
		`
c8ctl - Camunda 8 CLI v${version}

Usage: c8ctl <command> [resource] [options]

Commands:
${commandLines}${pluginSection}

Flags:
${flagsSection}

Search Flags:
${searchFlagsSection}

Resource Aliases:
${resourceAliases}

Environment Variables:
${envVarsSection}

━━━ Agent Flags (for programmatic / AI-agent consumption) ━━━

${agentFlagsSection}

  Note: In JSON output mode (c8ctl output json), help is returned as structured JSON.
        Use 'c8ctl output json && c8ctl help' to get machine-readable command reference.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Examples:
${examplesSection}${pluginExamples}

For detailed help on specific commands with all available flags:
${helpFooter}

Feedback & Issues:
  https://github.com/camunda/c8ctl/issues
  Or run: c8ctl feedback
`.trim(),
	);
}

// ─── Short root help and topic pages ────────────────────────────────────────

/** Size budget of the root help text, in bytes. */
export const ROOT_HELP_BUDGET_BYTES = 2560;

/**
 * Command groups shown on the root help, one line each. Every built-in verb
 * belongs to exactly one group so `c8ctl help <verb>` is reachable from the
 * root (guarded by a unit test).
 */
export const HELP_COMMAND_GROUPS: readonly {
	readonly title: string;
	readonly verbs: readonly string[];
}[] = [
	{
		title: "Process work",
		verbs: [
			"list",
			"search",
			"get",
			"create",
			"await",
			"cancel",
			"delete",
			"suspend",
			"resume",
			"migrate",
			"modify",
			"activate",
			"complete",
			"fail",
			"update",
			"resolve",
			"publish",
			"correlate",
			"set",
		],
	},
	{ title: "Identity", verbs: ["assign", "unassign"] },
	{ title: "Deploy & dev loop", verbs: ["deploy", "run", "watch", "open"] },
	{ title: "API namespaces", verbs: ["cluster-api", "hub", "extension"] },
	{
		title: "Profiles & session",
		verbs: ["add", "remove", "use", "which", "output"],
	},
	{
		title: "Plugins",
		verbs: ["load", "unload", "upgrade", "downgrade", "sync", "init", "doctor"],
	},
	{
		title: "Other",
		verbs: ["completion", "catalog", "mcp-proxy", "feedback", "help"],
	},
];

export { HELP_TOPICS };

/** How many plugin / extension names the root lists before "+N more". */
const ROOT_NAME_LIMIT = 6;
/** Byte allowance of one plugin / extension listing line (names only). */
const ROOT_NAMES_MAX_BYTES = 120;

/**
 * List names up to ROOT_NAME_LIMIT and ROOT_NAMES_MAX_BYTES, counting the
 * rest in "+N more", so neither many nor long names grow the root help.
 */
function boundedNames(names: readonly string[]): string {
	const unique = [...new Set(names)];
	const shown: string[] = [];
	let size = 0;
	for (const name of unique) {
		if (shown.length >= ROOT_NAME_LIMIT) break;
		const added = Buffer.byteLength(name, "utf8") + (shown.length > 0 ? 2 : 0);
		if (size + added > ROOT_NAMES_MAX_BYTES) break;
		shown.push(name);
		size += added;
	}
	const more = unique.length - shown.length;
	if (more === 0) return shown.join(", ");
	return shown.length > 0
		? `${shown.join(", ")} +${more} more`
		: `+${more} more`;
}

/**
 * Render the short root help. Pure: plugins and extensions are passed in, so
 * the size guard can test it with fake plugins. Its size does not grow with
 * the number of plugins: they are listed by name, capped, and their summaries
 * and examples live in `c8ctl help plugins` and `c8ctl help examples <plugin>`.
 */
export function renderRootHelp(
	version: string,
	pluginCommands: readonly string[],
	extensionNames: readonly string[] = [],
): string {
	const lines: string[] = [];
	lines.push(`c8ctl - Camunda 8 CLI v${version}`);
	lines.push("");
	lines.push("Usage: c8ctl <verb> <resource> [args] [flags]");
	lines.push(
		"  Resources have short aliases (pi, pd, ut, inc …): c8ctl help resources",
	);
	lines.push("");
	lines.push("Commands:");
	const col = Math.max(...HELP_COMMAND_GROUPS.map((g) => g.title.length)) + 4;
	for (const group of HELP_COMMAND_GROUPS) {
		lines.push(`  ${group.title.padEnd(col)}${group.verbs.join(" ")}`);
	}
	if (pluginCommands.length > 0) {
		lines.push(
			`  ${"Plugin commands".padEnd(col)}${boundedNames(pluginCommands.map(sanitizeTerminalText))}`,
		);
	}
	if (extensionNames.length > 0) {
		lines.push(
			`  ${"Extensions".padEnd(col)}${boundedNames(extensionNames.map(sanitizeTerminalText))}`,
		);
	}
	lines.push("");
	lines.push(
		"Connection: --profile <name>, `c8ctl use profile`, or CAMUNDA_* env (help env)",
	);
	lines.push(
		"Output:     --json for machine-readable output (help agents); --fields to pick",
	);
	lines.push(
		"Dry run:    --dry-run prints the request a mutation would send, sends nothing",
	);
	lines.push("");
	lines.push("More help:");
	lines.push(
		"  c8ctl help <verb>                 Resources and flags of a verb",
	);
	lines.push("  c8ctl <verb> <resource> --help    Help for one command");
	const topicCol = 34;
	for (const topic of HELP_TOPICS) {
		lines.push(
			`  ${`c8ctl help ${topic.name}`.padEnd(topicCol)}${topic.description}`,
		);
	}
	lines.push("");
	lines.push("Feedback: c8ctl feedback");
	return lines.join("\n");
}

/**
 * Display the short root help (`c8ctl`, `c8ctl help`, `c8ctl --help`).
 * JSON mode still returns the full structured command tree.
 */
export function showHelp(): void {
	const logger = getLogger();
	const version = getVersion();
	const pluginCommandsInfo = getPluginCommandsInfo();
	if (logger.mode === "json") {
		logger.json(buildRootHelpJson(version, pluginCommandsInfo));
		return;
	}
	console.log(
		renderRootHelp(
			version,
			pluginCommandsInfo.map((p) => p.commandName),
			reachableExtensions().map((e) => e.manifest.name),
		),
	);
}

function formatExampleLines(
	examples: readonly { command: string; description: string }[],
): string[] {
	return examples.map((ex) => {
		const padding = Math.max(2, 36 - ex.command.length - 2);
		return `  ${ex.command}${" ".repeat(padding)}${ex.description}`;
	});
}

/** Resolve a verb or verb alias to its registry key. */
function resolveVerbName(name: string): string | undefined {
	if (lookupVerb(name)) return name;
	for (const [v, d] of registryEntries()) {
		if (d.aliases?.includes(name)) return v;
	}
	return undefined;
}

/**
 * Render `c8ctl help examples [verb|plugin]`. Returns undefined when the
 * argument names neither a verb nor a plugin (or plugin command).
 */
export function renderExamplesTopic(
	target: string | undefined,
	plugins: readonly PluginCommandInfo[],
): string | undefined {
	if (!target) {
		const lines = ["c8ctl help examples - Examples", ""];
		for (const [verb, def] of registryEntries()) {
			if (!def.helpExamples?.length) continue;
			lines.push(`${verb}:`);
			lines.push(...formatExampleLines(def.helpExamples));
			lines.push("");
		}
		const withExamples = plugins.filter((p) => p.examples?.length);
		if (withExamples.length > 0) {
			lines.push(
				`Plugin examples: c8ctl help examples <plugin> (${boundedNames(withExamples.map((p) => p.pluginName))})`,
			);
		}
		return lines.join("\n").trimEnd();
	}
	const verb = resolveVerbName(target);
	if (verb) {
		const def = lookupCommandDef(verb);
		const examples = def?.helpExamples ?? [];
		const lines = [`c8ctl help examples ${verb}`, ""];
		lines.push(
			...(examples.length > 0
				? formatExampleLines(examples)
				: [`  No examples for ${verb}. See: c8ctl help ${verb}`]),
		);
		return lines.join("\n");
	}
	const matching = plugins.filter(
		(p) => p.pluginName === target || p.commandName === target,
	);
	if (matching.length === 0) return undefined;
	const lines = [`c8ctl help examples ${target}`, ""];
	for (const p of matching) {
		lines.push(...formatExampleLines(p.examples ?? []));
	}
	if (lines.length === 2) lines.push(`  No examples for ${target}.`);
	return lines.join("\n");
}

function renderEnvTopic(): string {
	return [
		"c8ctl help env - Environment variables",
		"",
		generateEnvironmentVariablesSection(),
	].join("\n");
}

function renderAgentsTopic(): string {
	return [
		"c8ctl help agents - Agent flags (for programmatic / AI-agent consumption)",
		"",
		generateAgentFlagsSection(),
		"",
		"JSON output: --json (or `c8ctl output json`) returns structured output,",
		"  and help itself as structured JSON: c8ctl help --json",
		"Dry run: --dry-run on a mutation prints { method, url, body } and sends nothing.",
	].join("\n");
}

function renderResourcesTopic(): string {
	return [
		"c8ctl help resources - Resource aliases",
		"",
		generateResourceAliases(),
		"",
		"Which resources a verb takes: c8ctl help <verb>",
	].join("\n");
}

function renderPluginsListing(plugins: readonly PluginCommandInfo[]): string {
	if (plugins.length === 0) return "Loaded plugin commands: none";
	const lines = ["Loaded plugin commands:"];
	for (const p of plugins) {
		const desc = p.description ? `  ${p.description}` : "";
		lines.push(`  ${p.commandName.padEnd(20)}${desc}`);
	}
	lines.push("");
	lines.push(
		"Plugin help and examples: c8ctl help <command>, c8ctl help examples <plugin>",
	);
	return lines.join("\n");
}

/**
 * Render a text help topic page (`c8ctl help <topic> [arg]`). Returns
 * undefined when `topic` is not a topic page handled here.
 */
export function renderHelpTopic(
	topic: string,
	arg: string | undefined,
	plugins: readonly PluginCommandInfo[],
): string | undefined {
	switch (topic) {
		case "examples":
			// Raw text: JSON output keeps it unchanged; showTopicPage sanitizes
			// the terminal output.
			return renderExamplesTopic(arg, plugins);
		case "env":
			return renderEnvTopic();
		case "agents":
			return renderAgentsTopic();
		case "resources":
			return renderResourcesTopic();
		default:
			return undefined;
	}
}

// ─── Derived verb help ───────────────────────────────────────────────────────

/**
 * Show available resources for a verb. Derived from COMMAND_REGISTRY.
 */
export function showVerbResources(verb: string): void {
	// Resolve verb aliases (e.g. "rm" → "remove", "w" → "watch")
	let resolvedVerb = verb;
	if (!lookupVerb(verb)) {
		for (const [v, d] of registryEntries()) {
			if (d.aliases?.includes(verb)) {
				resolvedVerb = v;
				break;
			}
		}
	}

	const def = lookupVerb(resolvedVerb);
	if (!def) {
		console.log(`\nUnknown command: ${verb}`);
		console.log('Run "c8ctl help" for usage information.');
		return;
	}

	const resources = def.resources;

	// For "help" verb, show all verbs that have detailed help + virtual topics
	if (resolvedVerb === "help") {
		const helpTopics: string[] = [];
		for (const [v, d] of registryEntries()) {
			if (d.hasDetailedHelp) helpTopics.push(v);
		}
		helpTopics.push("profiles", "profile", "plugin", "plugins");
		const placeholder = deriveResourcePlaceholder(resolvedVerb, def);
		console.log(`\nUsage: c8ctl ${resolvedVerb} ${placeholder}\n`);
		console.log(`Available resources:\n  ${helpTopics.join(", ")}`);
		return;
	}

	if (resources.length === 0) {
		const placeholder = deriveResourcePlaceholder(resolvedVerb, def);
		console.log(`\nUsage: c8ctl ${resolvedVerb} ${placeholder}\n`);
		console.log(`Argument:\n  ${placeholder || "(none)"}`);
		return;
	}

	const displayNames = resources.map((r) => resourceDisplayName(r));
	const placeholder = deriveResourcePlaceholder(resolvedVerb, def);
	console.log(`\nUsage: c8ctl ${resolvedVerb} ${placeholder}\n`);
	console.log(`Available resources:\n  ${displayNames.join(", ")}`);
}

/** The text answer for a help topic that names no command. */
function showGenericVerbHelp(verb: string): void {
	console.error(`\nNo detailed help available for: ${verb}`);
	console.error('Run "c8ctl help" for general usage information.');
}

/**
 * Show help for a "virtual topic" that spans multiple verbs.
 * Collects all verbs that operate on the given resource.
 */
function showVirtualTopicHelp(topic: string, resource: string): void {
	const lines: string[] = [];
	const FLAG_COL = 32;
	const canonical = RESOURCE_ALIASES[resource] ?? resource;
	const children: HelpChildJson[] = [];

	lines.push(
		`c8ctl ${topic} - ${topic.charAt(0).toUpperCase() + topic.slice(1)} management`,
	);
	lines.push("");
	lines.push(`Usage: c8ctl <command> ${resource} [args] [flags]`);
	lines.push("");

	// Find all verbs that operate on this resource
	for (const [verb, def] of registryEntries()) {
		if (!def.resources.some((r) => (RESOURCE_ALIASES[r] ?? r) === canonical))
			continue;

		const positionals = def.resourcePositionals?.[canonical];
		const posStr = positionals
			? ` ${positionals.map((p) => (p.required ? `<${p.name}>` : `[${p.name}]`)).join(" ")}`
			: "";
		children.push({
			name: verb,
			aliases: [...(def.aliases ?? [])],
			usage: `c8ctl ${verb} ${resource}${posStr}`,
			description: def.description,
			mutating: def.mutating,
			help: jsonHelpCommand([verb, resource]),
		});

		lines.push(`  ${verb} ${resource}${posStr}`);
		lines.push(`    ${def.description}`);

		// Show flags for this verb (filtered to resource-specific or verb-level)
		const resFlags = def.resourceFlags?.[canonical];
		if (resFlags) {
			for (const [name, flagDef] of flagEntries(resFlags)) {
				lines.push(formatFlag(name, flagDef, FLAG_COL));
			}
		}
		for (const [name, flagDef] of flagEntries(def.flags)) {
			lines.push(formatFlag(name, flagDef, FLAG_COL));
		}
		lines.push("");
	}

	const logger = getLogger();
	if (logger.mode === "json") {
		logger.json({
			level: "topic",
			command: `c8ctl help ${topic}`,
			usage: `c8ctl <command> ${resource} [args] [flags]`,
			description: `${topic.charAt(0).toUpperCase() + topic.slice(1)} management`,
			children,
			next: children.map((c) => c.help),
		} satisfies HelpLevelJson);
		return;
	}
	console.log(`\n${lines.join("\n").trimEnd()}`);
}

/**
 * Render help for a flag-aware (non-passthrough) plugin command (#377).
 *
 * The host owns rendering so the boundary stays declarative: plugins
 * declare metadata + typed `flags`, the host renders. In JSON mode the
 * payload mirrors the registry-driven `showCommandHelp` shape with a
 * `kind: "plugin"` discriminator and `pluginName` / `pluginVersion`
 * identification, so agents can tell a plugin verb apart from a
 * built-in.
 */
function showFlagAwarePluginHelp(command: string): void {
	const logger = getLogger();
	const pluginInfo = getPluginCommandsInfo().find(
		(p) => p.commandName === command,
	);
	if (!pluginInfo) {
		showGenericVerbHelp(command);
		return;
	}

	if (logger.mode === "json") {
		const allHelp = sharedFlagsJson();
		logger.json({
			level: "verb",
			command,
			usage: `c8ctl ${command}${(pluginInfo.subcommands ?? []).length > 0 ? " <subcommand>" : ""} [flags]`,
			verb: command,
			kind: "plugin",
			pluginName: pluginInfo.pluginName,
			pluginVersion: pluginInfo.pluginVersion,
			description: pluginInfo.description ?? "",
			helpDescription: pluginInfo.helpDescription,
			flags: pluginInfo.flags
				? Object.fromEntries(
						Object.entries(pluginInfo.flags).map(([name, def]) => [
							name,
							{
								type: def.type,
								description: def.description ?? "",
								...(def.short ? { short: def.short } : {}),
								...(def.required ? { required: true } : {}),
								...(def.multiple ? { multiple: true } : {}),
							},
						]),
					)
				: {},
			subcommands: pluginInfo.subcommands ?? [],
			sections: resolvePluginSections(pluginInfo),
			examples: pluginInfo.examples ?? [],
			globalFlags: allHelp.globalFlags,
			searchFlags: allHelp.searchFlags,
			agentFlags: allHelp.agentFlags,
			environmentVariables: allHelp.environmentVariables,
			next: [],
		});
		return;
	}

	const lines: string[] = [];
	const description = pluginInfo.description?.trim();
	lines.push(
		description ? `c8ctl ${command} — ${description}` : `c8ctl ${command}`,
	);
	lines.push(
		`  (plugin: ${pluginInfo.pluginName} ${pluginInfo.pluginVersion})`,
	);
	if (pluginInfo.helpDescription) {
		lines.push("");
		lines.push(pluginInfo.helpDescription);
	}
	if (pluginInfo.flags && Object.keys(pluginInfo.flags).length > 0) {
		lines.push("");
		lines.push("Flags:");
		const FLAG_COL = 28;
		for (const [name, def] of Object.entries(pluginInfo.flags)) {
			lines.push(formatFlag(name, def, FLAG_COL));
		}
	}
	lines.push(...pluginUsageLines(command, pluginInfo.subcommands));
	lines.push(...pluginSubcommandLines(pluginInfo.subcommands));
	lines.push(...pluginSectionLines(resolvePluginSections(pluginInfo)));
	lines.push(...pluginExampleLines(pluginInfo.examples));
	logger.info(sanitizeTerminalText(lines.join("\n")), { essential: true });
}

type PluginSubcommand = NonNullable<PluginCommandInfo["subcommands"]>[number];

/** A subcommand's label in help: its name and positionals. */
function subcommandLabel(sub: PluginSubcommand): string {
	return sub.positionals ? `${sub.name} ${sub.positionals}` : sub.name;
}

/** Usage lines derived from a plugin command's subcommands. */
function pluginUsageLines(
	command: string,
	subcommands: readonly PluginSubcommand[] | undefined,
): string[] {
	if (!subcommands || subcommands.length === 0) return [];
	return [
		"",
		"Usage:",
		...subcommands.map((sub) => `  c8ctl ${command} ${subcommandLabel(sub)}`),
	];
}

/** The "Subcommands:" block of plugin help, with aliases. */
function pluginSubcommandLines(
	subcommands: readonly PluginSubcommand[] | undefined,
): string[] {
	if (!subcommands || subcommands.length === 0) return [];
	const col = subcommandColumn(subcommands);
	return [
		"",
		"Subcommands:",
		...subcommands.map((sub) => {
			const aliases =
				sub.aliases && sub.aliases.length > 0
					? ` (alias: ${sub.aliases.join(", ")})`
					: "";
			return `  ${sub.name.padEnd(col)}${sub.description}${aliases}`;
		}),
	];
}

/** The "Examples:" block of plugin help. */
function pluginExampleLines(examples: PluginCommandInfo["examples"]): string[] {
	if (!examples || examples.length === 0) return [];
	return [
		"",
		"Examples:",
		...examples.flatMap((ex) => [`  ${ex.command}`, `      ${ex.description}`]),
	];
}

/**
 * Resolve a plugin command's custom help sections: static `lines`
 * first, then whatever `render` returns. A failing `render` is reported in
 * the section rather than breaking help.
 */
export function resolvePluginSections(
	info: Pick<PluginCommandInfo, "sections">,
): { title: string; lines: string[] }[] {
	return (info.sections ?? []).map((section) => {
		const lines = [...(section.lines ?? [])];
		if (typeof section.render === "function") {
			try {
				const rendered = section.render();
				if (Array.isArray(rendered)) {
					lines.push(...rendered.map((line) => String(line)));
				}
			} catch (error) {
				lines.push(
					`(could not render: ${error instanceof Error ? error.message : String(error)})`,
				);
			}
		}
		return { title: section.title, lines };
	});
}

/** Text rendering of resolved plugin help sections. */
function pluginSectionLines(
	sections: readonly { title: string; lines: readonly string[] }[],
): string[] {
	return sections.flatMap((section) => [
		"",
		`${section.title}:`,
		...section.lines.map((line) => (line === "" ? "" : `  ${line}`)),
	]);
}

/** Subcommand name column: at least 16 wide, always leaving a gap before the description. */
function subcommandColumn(subcommands: readonly { name: string }[]): number {
	return Math.max(16, ...subcommands.map((sub) => sub.name.length + 2));
}

/** Topic pages that are not also verbs or virtual verb topics. */
const TOPIC_FIRST: ReadonlySet<string> = new Set([
	"examples",
	"env",
	"agents",
	"resources",
	"all",
]);

/** Render a TOPIC_FIRST page in the current output mode. */
function showTopicPage(
	logger: Logger,
	topic: string,
	words: readonly string[],
): void {
	if (topic === "all") {
		showFullHelp();
		return;
	}
	const page = renderHelpTopic(topic, words[0], getPluginCommandsInfo());
	if (page === undefined) {
		// Only `examples <target>` can miss: the other topics take no target.
		logger.error(
			`No verb or plugin named '${sanitizeTerminalText(words[0] ?? "")}'. Run 'c8ctl help examples' for all examples.`,
		);
		process.exitCode = 1;
		return;
	}
	if (logger.mode === "json") {
		logger.json({ command: topic, topic, text: page });
		return;
	}
	console.log(sanitizeTerminalText(page));
}

/**
 * Show detailed help for a specific command.
 * Dispatches to the generic renderer for all verbs.
 */
export async function showCommandHelp(
	command: string,
	words: readonly string[] = [],
	options: { topic?: boolean } = {},
): Promise<void> {
	const logger = getLogger();
	if (command === "cluster-api") {
		showClusterApiHelp(logger, { words });
		return;
	}
	if (command === "hub") {
		showHubHelp(logger, { words });
		return;
	}
	// An explicit `c8ctl help <topic>` names a topic page, even when a plugin
	// command shares the name (that plugin keeps `c8ctl <name> --help`).
	if (options.topic && TOPIC_FIRST.has(command)) {
		showTopicPage(logger, command, words);
		return;
	}
	const extension = findInstalledExtension(command);
	if (extension) {
		showExtensionHelp(logger, extension, { words });
		return;
	}

	// Passthrough plugin contract (#366): if the command is a registered
	// passthrough plugin command AND the name does not collide with a
	// built-in verb (including aliases), render the passthrough help shape
	// — NOT the registry-driven shape and NOT the plugin's own handler.
	// This keeps the boundary visible to users and agents. Built-in verbs
	// always win over plugins of the same name (consistent with dispatch).
	// `getCommandDef` is alias-aware (e.g. `w` → `watch`), unlike the
	// local `lookupVerb` which only checks COMMAND_REGISTRY keys.
	const pluginInfo = getCommandDef(command)
		? undefined
		: getPluginCommandsInfo().find(
				(p) => p.commandName === command && p.passthrough === true,
			);
	if (pluginInfo) {
		if (logger.mode === "json") {
			// Match the standard `showCommandHelp()` JSON shape so callers
			// can rely on `globalFlags` / `searchFlags` / `agentFlags` being
			// present regardless of `kind`. Passthrough adds the
			// `kind: "passthrough"` discriminator plus the passthrough-only
			// fields on top.
			const allHelp = sharedFlagsJson();
			logger.json({
				level: "verb",
				command,
				verb: command,
				kind: "passthrough",
				usage: `c8ctl ${command} [args...]`,
				description: pluginInfo.description ?? "",
				helpDescription: pluginInfo.helpDescription,
				passthroughHint: pluginInfo.passthroughHint,
				flagsHint: pluginInfo.flagsHint ?? [],
				subcommands: pluginInfo.subcommands ?? [],
				sections: resolvePluginSections(pluginInfo),
				examples: pluginInfo.examples ?? [],
				globalFlags: allHelp.globalFlags,
				searchFlags: allHelp.searchFlags,
				agentFlags: allHelp.agentFlags,
				environmentVariables: allHelp.environmentVariables,
				next: [],
			});
			return;
		}
		const lines: string[] = [];
		const description = pluginInfo.description?.trim();
		lines.push(
			description ? `c8ctl ${command} — ${description}` : `c8ctl ${command}`,
		);
		if (pluginInfo.helpDescription) {
			lines.push("");
			lines.push(pluginInfo.helpDescription);
		}
		lines.push("");
		lines.push("Passthrough command");
		lines.push(
			`  ${pluginInfo.passthroughHint ?? ""}\n  c8ctl forwards args to the plugin verbatim after stripping its global flags.`,
		);
		lines.push(...pluginUsageLines(command, pluginInfo.subcommands));
		lines.push(...pluginSubcommandLines(pluginInfo.subcommands));
		if (pluginInfo.flagsHint && pluginInfo.flagsHint.length > 0) {
			lines.push("");
			lines.push(
				"Plugin/tool flags (handled by the plugin or underlying tool):",
			);
			for (const f of pluginInfo.flagsHint) {
				lines.push(`  ${f}`);
			}
		}
		lines.push(...pluginSectionLines(resolvePluginSections(pluginInfo)));
		lines.push(...pluginExampleLines(pluginInfo.examples));
		logger.info(sanitizeTerminalText(lines.join("\n")), { essential: true });
		return;
	}

	// Flag-aware plugin commands render their own declarative help in both
	// output modes — this check must precede the generic JSON branch, which
	// would otherwise answer with the thin allHelp entry (no flags, no
	// helpDescription). Alias resolution runs first so a plugin command
	// never shadows a built-in verb's alias.
	let resolvedPluginVerb = command;
	if (!lookupVerb(command)) {
		for (const [v, d] of registryEntries()) {
			if (d.aliases?.includes(command)) {
				resolvedPluginVerb = v;
				break;
			}
		}
	}
	if (!lookupVerb(resolvedPluginVerb) && isPluginCommand(resolvedPluginVerb)) {
		showFlagAwarePluginHelp(resolvedPluginVerb);
		return;
	}

	// Topic pages, in both output modes.
	if (TOPIC_FIRST.has(command)) {
		showTopicPage(logger, command, words);
		return;
	}
	// Built-in verbs: the verb level, or the verb + resource level when a
	// resource follows (either word order: `help search pi`, `help pi search`).
	const isTopic =
		command === "profiles" ||
		command === "profile" ||
		command === "plugin" ||
		command === "plugins";
	if (!isTopic || (words[0] !== undefined && resolveHelpVerb(words[0]))) {
		const level = buildBuiltinHelp([command, ...words]);
		if (level) {
			// mcp-proxy's connection notes point at the credential variables.
			const withEnv = command === "mcp-proxy";
			if (logger.mode === "json") {
				logger.json(
					withEnv
						? {
								...level.json,
								environmentVariables: ENVIRONMENT_VARIABLES_HELP.map((v) => ({
									...v,
								})),
							}
						: level.json,
				);
			} else {
				console.log(
					`\n${level.text}${withEnv ? `\n${generateEnvironmentVariablesSection()}` : ""}`,
				);
			}
			return;
		}
	}

	// Virtual help topics that span multiple verbs
	if (command === "profiles" || command === "profile") {
		showVirtualTopicHelp("profiles", "profile");
		return;
	}
	if (command === "plugin" || command === "plugins") {
		showVirtualTopicHelp("plugin", "plugin");
		if (logger.mode !== "json") {
			console.log(
				sanitizeTerminalText(
					`\n${renderPluginsListing(getPluginCommandsInfo())}`,
				),
			);
		}
		return;
	}

	if (logger.mode === "json") {
		logger.json({
			level: "topic",
			command: `c8ctl ${command}`,
			usage: "c8ctl help",
			description: `No detailed help available for: ${command}`,
			next: [jsonHelpCommand([])],
		} satisfies HelpLevelJson);
		process.exitCode = 1;
		return;
	}
	showGenericVerbHelp(command);
	process.exitCode = 1;
}

// ─── Generated API commands (cluster-api, hub) ───────────────────────────────

/** How the help of one generated API namespace is titled. */
interface ApiHelpText {
	/** e.g. "Call any Orchestration Cluster API operation". */
	readonly title: string;
	/** Where the commands come from (default "the SDK"). */
	readonly generatedFrom?: string;
	/** Extra explanation lines after the standard generated-commands text. */
	readonly notes?: readonly string[];
}

/** A catalogue that may have been refreshed (`c8ctl <namespace> refresh`). */
function refreshInfo(catalog: ApiCatalog):
	| {
			origin: CatalogOrigin;
			/** Operation IDs the installed SDK does not know. */
			notInSdk: ReadonlySet<string>;
	  }
	| undefined {
	if (!isRefreshableApiCatalog(catalog)) return undefined;
	const refreshable = catalog;
	const origin = refreshable.origin();
	if (origin.kind !== "refreshed") return { origin, notInSdk: new Set() };
	const sdkIds = new Set(
		refreshable
			.sdk()
			.commands()
			.map((c) => c.operationId),
	);
	return {
		origin,
		notInSdk: new Set(
			refreshable
				.commands()
				.map((c) => c.operationId)
				.filter((id) => !sdkIds.has(id)),
		),
	};
}

function catalogJson(origin: CatalogOrigin) {
	if (origin.kind === "sdk") {
		return {
			source: "sdk" as const,
			...(origin.warning && { warning: origin.warning }),
		};
	}
	const m = origin.manifest;
	return {
		source: "refreshed" as const,
		from: m.source,
		fetchedAt: m.fetchedAt,
		specHash: m.specHash,
		sdk: m.sdk,
	};
}

/**
 * One command's catalog entry. `fieldVersions` adds the versions of its body
 * fields by dotted path (`bodyFieldsAddedInVersion`); the resource level
 * leaves them out to stay small, and an operation's detail lists them per
 * body field and nested ones in `nestedBodyFieldsAddedInVersion`.
 */
export function apiEntryJson(
	catalog: ApiCatalog,
	c: ApiCommand,
	{ fieldVersions = false }: { fieldVersions?: boolean } = {},
) {
	return {
		command: [catalog.namespace, ...c.command].join(" "),
		aliases: c.aliases.map((a) => [catalog.namespace, ...a].join(" ")),
		operationId: c.operationId,
		method: c.method,
		path: c.path,
		summary: c.summary,
		positionals: c.positionals,
		flags: [
			...c.queryFlags.map((q) => {
				const added = c.params.find(
					(p) => p.name === q.param && p.in === "query",
				)?.addedInVersion;
				return {
					name: q.flag,
					queryParam: q.param,
					required: q.required,
					...(added && { addedInVersion: added }),
				};
			}),
			...(c.hasBody
				? [{ name: "body", required: false, multipart: c.multipart }]
				: []),
			...c.fileFields.map((f) => ({
				name: f.flag,
				required: true,
				multiple: f.multiple,
				bodyField: f.name,
			})),
		],
		audience: c.audience,
		...(c.addedInVersion && { addedInVersion: c.addedInVersion }),
		...(fieldVersions &&
			c.bodyFieldVersions && {
				bodyFieldsAddedInVersion: c.bodyFieldVersions,
			}),
	};
}

/**
 * The body field versions `bodyFields` cannot show: nested fields (and any
 * top-level field without a flag), as `nestedBodyFieldsAddedInVersion`.
 * A field no newer than its parent (or its operation) is left out.
 */
function nestedFieldVersions(c: ApiCommand) {
	const versions = c.bodyFieldVersions ?? {};
	const shown = new Set(
		c.bodyFlags.filter((f) => f.addedInVersion).map((f) => f.field),
	);
	// The version a field inherits: its nearest versioned parent's, else the
	// operation's. A field no newer than that says nothing new.
	const inherited = (path: string): string | undefined => {
		for (
			let i = path.lastIndexOf(".");
			i > 0;
			i = path.lastIndexOf(".", i - 1)
		) {
			const v = versions[path.slice(0, i)];
			if (v) return v;
		}
		return c.addedInVersion;
	};
	const rest = Object.entries(versions).filter(([path, v]) => {
		if (shown.has(path)) return false;
		const floor = inherited(path);
		return !floor || isVersionNewer(v, floor) !== false;
	});
	return rest.length > 0
		? { nestedBodyFieldsAddedInVersion: Object.fromEntries(rest) }
		: {};
}

/** A positional's parameter: a path parameter, else a query parameter it binds. */
function positionalDoc(c: ApiCommand, name: string) {
	return (
		c.params.find((p) => p.name === name && p.in === "path") ??
		c.params.find((p) => p.name === name && p.in === "query")
	);
}

/** The query flags not already bound to a positional. */
function queryFlagsOf(c: ApiCommand) {
	return c.queryFlags.filter(
		(q) =>
			!c.positionals.includes(q.param) ||
			positionalDoc(c, q.param)?.in === "path",
	);
}

/** The full operation detail for `--help --json` on one command. */
export function apiDetailJson(c: ApiCommand) {
	return {
		parameters: c.positionals
			.map((name) => {
				const doc = positionalDoc(c, name);
				return {
					name,
					in: doc?.in ?? "path",
					required: true,
					...docFields(doc),
				};
			})
			.concat(
				queryFlagsOf(c).map((q) => {
					const doc = c.params.find(
						(p) => p.name === q.param && p.in === "query",
					);
					return {
						name: q.param,
						in: "query",
						flag: q.flag,
						required: q.required,
						...docFields(doc),
					};
				}),
			),
		bodyFields: c.bodyFlags.map((f) => ({
			name: f.field,
			flag: f.flag,
			type: f.type,
			required: f.required,
			json: f.json,
			...(f.description && { description: f.description }),
			...(f.addedInVersion && { addedInVersion: f.addedInVersion }),
		})),
		...nestedFieldVersions(c),
		...(c.response && { response: c.response }),
		bodyPrecedence: "--body wins over body field flags on conflict",
		fields:
			"--fields=a,b.c selects response fields; dotted paths keep nesting and apply to each element of an array",
	};
}

function docFields(doc: ApiParamDoc | undefined) {
	return {
		...(doc?.type && { type: doc.type }),
		...(doc?.description && { description: doc.description }),
		...(doc?.example !== undefined && { example: doc.example }),
		...(doc?.addedInVersion && { addedInVersion: doc.addedInVersion }),
	};
}

function exampleText(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** The lines of a schema field tree, indented by depth. */
function fieldTreeLines(
	catalog: ApiCatalog,
	fields: readonly ApiSchemaField[],
	indent: string,
): string[] {
	return fields.flatMap((f) => [
		`${indent}${f.name}${f.required ? "*" : ""}  ${f.type}${sinceText(catalog, f.addedInVersion)}${f.description ? `  ${firstLine(f.description)}` : ""}`,
		...(f.fields ? fieldTreeLines(catalog, f.fields, `${indent}  `) : []),
	]);
}

/** The versions `--help` lists under body field `field`, by dotted path. */
function nestedVersionsOf(c: ApiCommand, field: string): [string, string][] {
	return Object.entries(
		nestedFieldVersions(c).nestedBodyFieldsAddedInVersion ?? {},
	).filter(([path]) => path.startsWith(`${field}.`));
}

/** The short version note of a field or parameter, e.g. `  (Camunda 8.10+)`. */
export function sinceText(
	catalog: ApiCatalog,
	version: string | undefined,
): string {
	if (!version) return "";
	return catalog.versionProduct
		? `  (${catalog.versionProduct} ${version}+)`
		: `  (version ${version}+)`;
}

function firstLine(text: string): string {
	return text.split("\n")[0]?.trim() ?? "";
}

/** The help line naming the version (of `catalog`'s product) that added an operation. */
export function addedInLine(catalog: ApiCatalog, version: string): string {
	return catalog.versionProduct
		? `Available from ${catalog.versionProduct} ${version}`
		: `Added in version ${version}`;
}

function apiDetail(catalog: ApiCatalog, c: ApiCommand): string[] {
	const lines = [
		`c8ctl ${catalog.usage(c)}`,
		"",
		`  ${c.summary || c.operationId}`,
		`  ${c.method} ${c.path}  (operation ${c.operationId})`,
	];
	if (c.addedInVersion)
		lines.push(`  ${addedInLine(catalog, c.addedInVersion)}`);
	if (c.audience === "operator") lines.push("  Operator command");
	for (const alias of c.aliases) {
		lines.push(`  Alias: c8ctl ${catalog.namespace} ${alias.join(" ")}`);
	}
	if (c.description) {
		lines.push(
			"",
			...c.description
				.trim()
				.split("\n")
				.map((l) => `  ${l}`),
		);
	}
	const params = [
		...c.positionals.map((name) => ({
			label: `<${name}>`,
			doc: positionalDoc(c, name),
			required: true,
		})),
		...queryFlagsOf(c).map((q) => ({
			label: `--${q.flag}`,
			doc: c.params.find((p) => p.name === q.param && p.in === "query"),
			required: q.required,
		})),
	];
	if (params.length > 0) {
		lines.push("", "  Parameters:");
		for (const p of params) {
			lines.push(
				`    ${p.label}${p.required ? " (required)" : ""}${p.doc?.type ? `  ${p.doc.type}` : ""}${sinceText(catalog, p.doc?.addedInVersion)}${p.doc?.description ? `  ${firstLine(p.doc.description)}` : ""}`,
			);
			if (p.doc?.example !== undefined) {
				lines.push(`        Example: ${exampleText(p.doc.example)}`);
			}
		}
	}
	if (c.bodyFlags.length > 0) {
		lines.push(
			"",
			"  Body fields (merged into the request body; --body wins on conflict):",
		);
		for (const f of c.bodyFlags) {
			lines.push(
				`    --${f.flag} <${f.type === "union" ? "json|string" : f.json ? "json" : f.type}>${f.required ? " (required)" : ""}  ${f.type}${sinceText(catalog, f.addedInVersion)}${f.description ? `  ${firstLine(f.description)}` : ""}`,
			);
			for (const [path, version] of nestedVersionsOf(c, f.field)) {
				lines.push(`        ${path}${sinceText(catalog, version)}`);
			}
		}
	}
	if (c.hasBody) {
		lines.push("", "  --body <json|@file>: the request body as a JSON object.");
	}
	for (const f of c.fileFields) {
		lines.push(
			f.multiple
				? `  --${f.flag} <path>: a file to upload as '${f.name}'; repeat for several files.`
				: `  --${f.flag} <path>: the file to upload as '${f.name}'.`,
		);
	}
	if (c.response) {
		lines.push("", `  Response (${c.response.type}; * = required):`);
		if (c.response.fields)
			lines.push(...fieldTreeLines(catalog, c.response.fields, "    "));
	}
	lines.push(
		"",
		"  --fields=a,b.c selects response fields; dotted paths keep nesting and",
		"  apply to each element of an array (e.g. --fields=items.key keeps 'page').",
	);
	return lines;
}

/**
 * Help for a generated API namespace: the command list, one command's
 * details, or (with `json`, or in JSON output mode) the catalog for agents.
 */
export function showApiHelp(
	logger: Logger,
	catalog: ApiCatalog,
	text: ApiHelpText,
	{
		words = [],
		json = false,
		linkFlags = [],
	}: {
		words?: readonly string[];
		json?: boolean;
		/** Flags the `next` links keep (e.g. `--operator`), so following them sees the same catalog. */
		linkFlags?: readonly string[];
	} = {},
): void {
	const ns = catalog.namespace;
	const link = (w: readonly string[]) =>
		[jsonHelpCommand(w), ...linkFlags].join(" ");
	const refreshed = refreshInfo(catalog);
	const match = words.length > 0 ? catalog.find(words) : undefined;
	const commands = match
		? [match.command]
		: words.length > 0
			? catalog.commandsFor(words[0])
			: catalog.commands();
	if (json || logger.mode === "json") {
		// The level below: a namespace's resources, a resource's operations;
		// an operation is a leaf (#1194).
		const next = match
			? []
			: words.length > 0
				? commands.map((c) => link([ns, ...c.command]))
				: [...new Set(commands.map((c) => c.command[0]))].map((resource) =>
						link([ns, resource]),
					);
		logger.json({
			level: match ? "operation" : words.length > 0 ? "resource" : "verb",
			command: ["c8ctl", ns, ...(match ? match.command.command : words)].join(
				" ",
			),
			usage: match
				? `c8ctl ${catalog.usage(match.command)}`
				: words.length > 0
					? `c8ctl ${ns} ${words[0]} <operation> [flags]`
					: `c8ctl ${ns} <resource> <operation> [flags]`,
			description: match
				? (match.command.summary ?? "")
				: `${ns} API commands${words.length > 0 ? ` for ${words[0]}` : ""}`,
			namespace: ns,
			next,
			...(refreshed && { catalog: catalogJson(refreshed.origin) }),
			...(words.length > 0 && !match && { resource: words[0] }),
			commands: commands.map((c) => ({
				...apiEntryJson(catalog, c, { fieldVersions: words.length === 0 }),
				...(match && apiDetailJson(c)),
				...(refreshed?.notInSdk.has(c.operationId) && { inSdk: false }),
			})),
			...(words.length === 0 && {
				excluded: catalog.exclusions().map((e) => e.operationId),
			}),
			...(words.length === 0 && text.notes && { notes: text.notes }),
		});
		return;
	}
	if (refreshed?.origin.kind === "sdk" && refreshed.origin.warning) {
		logger.warn(refreshed.origin.warning);
	}
	if (match) {
		const lines = apiDetail(catalog, match.command);
		if (refreshed?.notInSdk.has(match.command.operationId)) {
			lines.push(
				"",
				"  From the refreshed catalog: the installed SDK does not know this",
				"  operation, so c8ctl sends it as a plain HTTP request.",
			);
		}
		console.log(sanitizeTerminalText(`\n${lines.join("\n")}`));
		return;
	}
	const width =
		Math.max(...commands.map((c) => c.command.join(" ").length)) + 2;
	if (words.length > 0) {
		if (commands.length === 0) {
			console.log(
				`\nNo ${ns} commands for '${words.join(" ")}'. Run 'c8ctl ${ns} --help' for the list.`,
			);
			return;
		}
		const resourceLines = [
			`c8ctl ${ns} ${words[0]} - ${commands.length} command${commands.length === 1 ? "" : "s"}`,
			"",
			...commands.flatMap((c) => [
				`  ${c.command.join(" ").padEnd(width)}${c.summary}${c.audience === "operator" ? " [operator]" : ""}${refreshed?.notInSdk.has(c.operationId) ? " (new)" : ""}`,
				`  ${"".padEnd(width)}${c.method} ${c.path}${c.addedInVersion ? `  (${addedInLine(catalog, c.addedInVersion)})` : ""}`,
			]),
			"",
			`Details: c8ctl ${ns} <resource> <verb> --help`,
		];
		console.log(sanitizeTerminalText(`\n${resourceLines.join("\n")}`));
		return;
	}
	const lines = [
		`c8ctl ${ns} - ${text.title}`,
		"",
		`Usage: c8ctl ${ns} <resource> <verb> [positionals] [flags]`,
		"",
		`Commands are generated from ${text.generatedFrom ?? "the SDK"}. Path parameters are positionals,`,
		"query parameters are flags, and --body takes the request body as JSON",
		"(or @file). Output is JSON. --dry-run previews the request.",
		...(text.notes ? ["", ...text.notes] : []),
		...(refreshed
			? [
					"",
					`Catalog: ${describeCatalogOrigin(refreshed.origin)}.`,
					refreshed.origin.kind === "refreshed"
						? `Operations marked (new) are not in the installed SDK. Restore the SDK catalog: c8ctl ${ns} refresh --reset`
						: `Pick up operations of a newer API spec: c8ctl ${ns} refresh${ns === "hub" ? " --spec <file|url>" : " [--ref <git ref>]"}`,
				]
			: []),
		"",
		"Commands:",
		...commands.map(
			(c) =>
				`  ${c.command.join(" ").padEnd(width)}${c.summary}${c.audience === "operator" ? " [operator]" : ""}${refreshed?.notInSdk.has(c.operationId) ? " (new)" : ""}`,
		),
		"",
		`Details: c8ctl ${ns} <resource> <verb> --help`,
		`Catalog for agents: c8ctl ${ns} catalog (JSON)`,
	];
	console.log(sanitizeTerminalText(`\n${lines.join("\n")}`));
}

/** Help for `c8ctl cluster-api` (see `showApiHelp`). */
export function showClusterApiHelp(
	logger: Logger,
	options: { words?: readonly string[]; json?: boolean } = {},
): void {
	showApiHelp(
		logger,
		clusterApiCatalog,
		{ title: "Call any Orchestration Cluster API operation" },
		options,
	);
}

/** Help for `c8ctl hub` (see `showApiHelp`). */
export function showHubHelp(
	logger: Logger,
	options: { words?: readonly string[]; json?: boolean } = {},
): void {
	showApiHelp(
		logger,
		hubApiCatalog,
		{
			title: "Call any Camunda Hub Public API operation",
			notes: [
				"Hub is configured by environment variables: CAMUNDA_HUB_ADDRESS",
				"(SaaS: https://hub.camunda.io) and an organization API client. Paste",
				"the block from Console's Organization > API page:",
				"CAMUNDA_CONSOLE_CLIENT_ID, CAMUNDA_CONSOLE_CLIENT_SECRET,",
				"CAMUNDA_OAUTH_URL, CAMUNDA_CONSOLE_OAUTH_AUDIENCE. It is used in",
				"preference to CAMUNDA_CLIENT_ID/SECRET (with CAMUNDA_HUB_TOKEN_AUDIENCE),",
				"which cluster commands keep using. CAMUNDA_CONSOLE_BASE_URL is the",
				"Console API, not Hub. --verbose names the credential set used.",
			],
		},
		options,
	);
}

// ─── Runtime extensions ──────────────────────────────────────────────────────

/** Installed extensions that dispatch (a built-in or plugin command wins). */
export function reachableExtensions(): InstalledExtension[] {
	return installedExtensions().filter((e) =>
		findInstalledExtension(e.manifest.name),
	);
}

function extensionDescription(extension: InstalledExtension): string {
	const n = extensionCatalog(extension).commands().length;
	return `Extension (${n} command${n === 1 ? "" : "s"}) from ${extension.manifest.spec}`;
}

/** Help for an extension namespace, `c8ctl <name>` (see `showApiHelp`). */
export function showExtensionHelp(
	logger: Logger,
	extension: InstalledExtension,
	options: {
		words?: readonly string[];
		json?: boolean;
		/** List operator-audience operations too (`--operator`). */
		operator?: boolean;
	} = {},
): void {
	const m = extension.manifest;
	const { operator, ...rest } = options;
	const hiddenOperator = operator
		? 0
		: extension.operations.filter((op) => op.cli?.audience === "operator")
				.length;
	showApiHelp(
		logger,
		extensionCatalog(extension, { operator }),
		{
			title: `Extension from ${m.spec}`,
			generatedFrom: "the extension's OpenAPI spec",
			notes: [
				m.source === "relative"
					? `API: ${m.baseUrl || "/"} on the selected profile's host.`
					: `API: ${m.baseUrl}`,
				m.profile
					? `Auth: profile '${m.profile}' (override with --profile).`
					: "Auth: none (pass --profile <name> to use a profile's credentials).",
				`Refresh: c8ctl extension update ${m.name}`,
				...(hiddenOperator > 0
					? [
							`Operator commands: ${hiddenOperator} hidden; pass --operator to list and run them.`,
						]
					: []),
			],
		},
		{ ...rest, ...(operator && { linkFlags: ["--operator"] }) },
	);
}
