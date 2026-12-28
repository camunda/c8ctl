/**
 * `c8ctl catalog --json` (#1194): the deliberate full dump of every command
 * c8ctl can run — built-in verbs (one entry per verb + resource), plugin
 * commands, the generated `cluster-api` and `hub` namespaces and installed
 * runtime extensions — in one machine-readable document.
 *
 * Help is progressive (`c8ctl help`, then `--help --json` and its `next`
 * pointers); the catalog is for an agent that wants everything at once.
 * `--namespace` and `--resource` narrow it.
 */

import { isRecord } from "../../core/index.ts";
import {
	type ApiCatalog,
	clusterApiCatalog,
	consoleApiCatalog,
	hubApiCatalog,
	sanitizeTerminalText,
} from "../../utils/index.ts";
import {
	COMMAND_REGISTRY,
	getCommandDef,
	RESOURCE_ALIASES,
} from "../command-registry.ts";
import { extensionCatalog } from "../extensions.ts";
import {
	getPluginCommandsInfo,
	type PluginCommandInfo,
} from "../plugins/plugin-loader.ts";
import { apiEntryJson, getVersion, reachableExtensions } from "./help.ts";
import {
	buildResourceHelp,
	buildVerbHelp,
	type HelpLevelJson,
} from "./help-levels.ts";

/** A namespace of commands in the catalog. */
export interface CatalogNamespace {
	/** "built-in", "plugins", "cluster-api", "hub", "console", or an extension's name. */
	name: string;
	kind: "built-in" | "plugin" | "api" | "extension";
	commands: unknown[];
}

export interface CatalogJson {
	version: string;
	namespaces: CatalogNamespace[];
}

export interface CatalogFilter {
	/** Keep only this namespace. */
	namespace?: string;
	/** Keep only commands on this resource (any alias). */
	resource?: string;
	/** Include extensions' operator-audience operations (`--operator`). */
	operator?: boolean;
}

/** Namespaces that live in the registry but are listed on their own. */
const API_NAMESPACES = new Set(["cluster-api", "hub", "console"]);

function canonicalOf(resource: string): string {
	return RESOURCE_ALIASES[resource] ?? resource;
}

function builtinCommands(resource: string | undefined): HelpLevelJson[] {
	const out: HelpLevelJson[] = [];
	for (const [verb, def] of Object.entries(COMMAND_REGISTRY)) {
		if (API_NAMESPACES.has(verb)) continue;
		if (def.resources.length === 0) {
			if (resource !== undefined) continue;
			const level = buildVerbHelp(verb);
			if (level) out.push(level.json);
			continue;
		}
		for (const r of def.resources) {
			if (resource !== undefined && canonicalOf(r) !== canonicalOf(resource))
				continue;
			const level = buildResourceHelp(verb, r);
			if (level) out.push(level.json);
		}
	}
	return out;
}

function pluginCommands(
	infos: readonly PluginCommandInfo[],
	resource: string | undefined,
) {
	return infos
		.filter((p) => !getCommandDef(p.commandName))
		.filter(
			(p) =>
				resource === undefined ||
				(p.subcommands ?? []).some(
					(s) => s.name === resource || (s.aliases ?? []).includes(resource),
				),
		)
		.map((p) => ({
			command: `c8ctl ${p.commandName}`,
			plugin: p.pluginName,
			pluginVersion: p.pluginVersion,
			description: p.description ?? "",
			...(p.helpDescription ? { helpDescription: p.helpDescription } : {}),
			...(p.passthrough ? { passthrough: true } : {}),
			flags: Object.entries(p.flags ?? {}).map(([name, def]) => ({
				name: `--${name}`,
				type: def.type,
				description: def.description ?? "",
				...(def.short ? { short: `-${def.short}` } : {}),
				...(def.required ? { required: true } : {}),
				...(def.multiple ? { multiple: true } : {}),
			})),
			subcommands: p.subcommands ?? [],
			examples: p.examples ?? [],
		}));
}

function apiCommands(catalog: ApiCatalog, resource: string | undefined) {
	return catalog
		.commands()
		.filter(
			(c) =>
				resource === undefined ||
				c.command[0] === resource ||
				c.aliases.some((a) => a[0] === resource),
		)
		.map((c) => apiEntryJson(catalog, c, { fieldVersions: true }));
}

/** Build the full catalog, optionally narrowed to one namespace or resource. */
export function buildCatalog(filter: CatalogFilter = {}): CatalogJson {
	const { namespace, resource, operator } = filter;
	const namespaces: CatalogNamespace[] = [];
	const wants = (name: string) => namespace === undefined || namespace === name;
	if (wants("built-in")) {
		namespaces.push({
			name: "built-in",
			kind: "built-in",
			commands: builtinCommands(resource),
		});
	}
	if (wants("plugins")) {
		namespaces.push({
			name: "plugins",
			kind: "plugin",
			commands: pluginCommands(getPluginCommandsInfo(), resource),
		});
	}
	if (wants("cluster-api")) {
		namespaces.push({
			name: "cluster-api",
			kind: "api",
			commands: apiCommands(clusterApiCatalog, resource),
		});
	}
	if (wants("hub")) {
		namespaces.push({
			name: "hub",
			kind: "api",
			commands: apiCommands(hubApiCatalog, resource),
		});
	}
	if (wants("console")) {
		namespaces.push({
			name: "console",
			kind: "api",
			commands: apiCommands(consoleApiCatalog, resource),
		});
	}
	for (const extension of reachableExtensions()) {
		const name = extension.manifest.name;
		if (!wants(name)) continue;
		namespaces.push({
			name,
			kind: "extension",
			commands: apiCommands(
				extensionCatalog(extension, { operator }),
				resource,
			),
		});
	}
	return { version: getVersion(), namespaces };
}

/** The names `--namespace` accepts. */
export function catalogNamespaceNames(): string[] {
	return [
		"built-in",
		"plugins",
		"cluster-api",
		"hub",
		"console",
		...reachableExtensions().map((e) => e.manifest.name),
	];
}

/** The text form: one line per command, grouped by namespace. */
export function catalogText(catalog: CatalogJson): string {
	const lines: string[] = [];
	for (const ns of catalog.namespaces) {
		lines.push(`${ns.name} (${ns.commands.length})`);
		for (const entry of ns.commands) {
			const { command, description, summary, operator } = describeEntry(entry);
			lines.push(
				`  ${command}${description || summary ? `  ${description || summary}` : ""}${operator ? " [operator]" : ""}`,
			);
		}
		lines.push("");
	}
	lines.push("Machine-readable: c8ctl catalog --json");
	// Descriptions come from extension specs and plugins: no escape sequences.
	return sanitizeTerminalText(lines.join("\n"));
}

function describeEntry(entry: unknown): {
	command: string;
	description: string;
	summary: string;
	operator: boolean;
} {
	const text = (key: string): string => {
		const value = isRecord(entry) ? entry[key] : undefined;
		return typeof value === "string" ? value : "";
	};
	const command = text("command");
	return {
		command: command.startsWith("c8ctl ") ? command : `c8ctl ${command}`,
		description: text("description"),
		summary: text("summary"),
		operator: text("audience") === "operator",
	};
}
