/**
 * Help: top-level
 */

import { getLogger } from "../../../core/index.ts";
import { sanitizeTerminalText } from "../../../utils/index.ts";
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
} from "../../command-registry.ts";
import {
	getPluginCommandsInfo,
	type PluginCommandInfo,
} from "../../plugins/plugin-loader.ts";
import {
	type HelpChildJson,
	type HelpFlagJson,
	jsonHelpCommand,
} from "../help-levels.ts";
import { HELP_TOPICS } from "../help-topics.ts";
import { extensionDescription, reachableExtensions } from "./api.ts";
import {
	flagEntries,
	lookupVerb,
	type RootHelpJson,
	registryEntries,
	searchFlagEntries,
	shortResourceAliases,
} from "./shared.ts";
import { getVersion } from "./version.ts";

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
		const isApi =
			verb === "cluster-api" || verb === "hub" || verb === "console";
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

// ─── Derived help generation ─────────────────────────────────────────────────

/**
 * Derive the resource placeholder for a command's help line.
 * Uses helpResource override if set, otherwise auto-derives from
 * resources list, positionals, and requiresResource flag.
 */
export function deriveResourcePlaceholder(
	_verb: string,
	def: CommandDef,
): string {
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
export function generateEnvironmentVariablesSection(): string {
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
	{
		title: "API namespaces",
		verbs: ["cluster-api", "hub", "console", "extension"],
	},
	{
		title: "Profiles & session",
		verbs: ["auth", "add", "remove", "use", "which", "output"],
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

export function renderPluginsListing(
	plugins: readonly PluginCommandInfo[],
): string {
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
