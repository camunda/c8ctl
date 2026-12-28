import { getLogger, type Logger } from "../../../core/index.ts";
import { sanitizeTerminalText } from "../../../utils/index.ts";
import {
	ENVIRONMENT_VARIABLES_HELP,
	getCommandDef,
	RESOURCE_ALIASES,
} from "../../command-registry.ts";
import { findInstalledExtension } from "../../extensions.ts";
import {
	getPluginCommandsInfo,
	isPluginCommand,
	type PluginCommandInfo,
} from "../../plugins/plugin-loader.ts";
import {
	buildBuiltinHelp,
	type HelpChildJson,
	type HelpLevelJson,
	jsonHelpCommand,
	resolveHelpVerb,
} from "../help-levels.ts";
import {
	showClusterApiHelp,
	showConsoleHelp,
	showExtensionHelp,
	showHubHelp,
} from "./api.ts";
import {
	flagEntries,
	formatFlag,
	lookupVerb,
	registryEntries,
	resourceDisplayName,
	sharedFlagsJson,
} from "./shared.ts";
import {
	deriveResourcePlaceholder,
	generateEnvironmentVariablesSection,
	renderHelpTopic,
	renderPluginsListing,
	showFullHelp,
} from "./top-level.ts";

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
export function showTopicPage(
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
	options: {
		topic?: boolean;
		/** List operator-audience extension operations too (`--operator`). */
		operator?: boolean;
	} = {},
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
	if (command === "console") {
		showConsoleHelp(logger, { words });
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
		showExtensionHelp(logger, extension, {
			words,
			...(options.operator && { operator: true }),
		});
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
