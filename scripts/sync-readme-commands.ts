/**
 * Generates the Command Reference section of README.md from COMMAND_REGISTRY,
 * and optionally a standalone Docusaurus-compatible markdown page.
 *
 * Usage:
 *   node --experimental-strip-types scripts/sync-readme-commands.ts          # update README
 *   node --experimental-strip-types scripts/sync-readme-commands.ts --check  # CI check (exit 1 if stale)
 *   node --experimental-strip-types scripts/sync-readme-commands.ts --docs   # generate docs/command-reference.md
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	CommandDef,
	FlagDef,
	PositionalDef,
} from "../src/framework/command-registry.ts";
import {
	COMMAND_REGISTRY,
	GLOBAL_FLAGS,
	RESOURCE_ALIASES,
	SEARCH_FLAGS,
} from "../src/framework/command-registry.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "..");
const README_PATH = resolve(ROOT, "README.md");
const DOCS_PATH = resolve(ROOT, "docs", "command-reference.md");

export const START_MARKER = "<!-- command-reference:start -->";
export const END_MARKER = "<!-- command-reference:end -->";
export const VRL_START_MARKER = "<!-- verb-resource-list:start -->";
export const VRL_END_MARKER = "<!-- verb-resource-list:end -->";

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Deduplicate resource aliases: collapse entries where the alias is just the plural form of the canonical. */
export function uniqueAliases(): Array<{ alias: string; canonical: string }> {
	const seen = new Map<string, string[]>();
	for (const [alias, canonical] of Object.entries(RESOURCE_ALIASES)) {
		// Skip plural/singular forms that match the canonical name itself
		if (alias === canonical) continue;
		const list = seen.get(canonical) ?? [];
		list.push(alias);
		seen.set(canonical, list);
	}

	const result: Array<{ alias: string; canonical: string }> = [];
	for (const [canonical, aliases] of seen) {
		// Only include short aliases (not plural forms like "process-instances")
		for (const alias of aliases) {
			if (!alias.includes("-") && alias !== `${canonical}s`) {
				result.push({ alias, canonical });
			}
		}
	}
	return result.sort((a, b) => a.canonical.localeCompare(b.canonical));
}

/** Get all short aliases for a canonical resource name. */
function aliasesForResource(canonical: string): string[] {
	const aliases: string[] = [];
	for (const [alias, target] of Object.entries(RESOURCE_ALIASES)) {
		if (
			target === canonical &&
			alias !== canonical &&
			alias !== `${canonical}s`
		) {
			aliases.push(alias);
		}
	}
	return aliases.sort();
}

/** Format a flag name for display: `--name` or `--name` / `-s` */
export function formatFlag(name: string, def: FlagDef): string {
	const long = `\`--${name}\``;
	return def.short ? `${long} / \`-${def.short}\`` : long;
}

/** Escape `<` outside backtick spans: MDX parses a bare `<name>` as a JSX tag. */
export function escapeMdxAngleBrackets(text: string): string {
	return text.replace(/`[^`]*`|(<)/g, (match, lt) => (lt ? "\\<" : match));
}

/** Render a flags table */
export function renderFlagsTable(flags: Record<string, FlagDef>): string[] {
	const entries = Object.entries(flags);
	if (entries.length === 0) return [];

	const lines: string[] = [];
	lines.push("| Flag | Type | Required | Description |");
	lines.push("|------|------|----------|-------------|");
	for (const [name, def] of entries) {
		const req = def.required ? "Yes" : "";
		lines.push(
			`| ${formatFlag(name, def)} | ${def.type} | ${req} | ${escapeMdxAngleBrackets(def.description)} |`,
		);
	}
	return lines;
}

/** Render positionals for a resource */
export function renderPositionals(
	positionals: readonly PositionalDef[],
): string {
	return positionals
		.map((p) => {
			const req = p.required ? "required" : "optional";
			return `\`<${p.name}>\` (${req})`;
		})
		.join(", ");
}

/** Get the display description for a verb (escapes bare angle brackets for MDX compatibility) */
function verbDescription(def: CommandDef): string {
	return escapeMdxAngleBrackets(def.helpDescription ?? def.description);
}

/** Resolve resource short name to canonical, returning the display form */
/**
 * The docs use the short `c8` alias in command examples. `c8ctl` and `c8` are
 * equivalent bin aliases, and CLI help output keeps `c8ctl`, so only the
 * generated docs rewrite the leading command name.
 */
export function docsCommand(command: string): string {
	return command.replace(/^c8ctl(?=\s|$)/, "c8");
}

export function resourceDisplay(resource: string): string {
	// Only show the canonical form when it differs from the requested resource.
	const canonical = RESOURCE_ALIASES[resource];
	return canonical && canonical !== resource
		? `${resource} (${canonical})`
		: resource;
}

// ─── Generation ──────────────────────────────────────────────────────────────

/**
 * Generate the shared command reference body (sections + verb entries).
 * The `headingBase` parameter sets the markdown heading level for top sections:
 *   - headingBase=3 → ### Global Flags, #### verb (README, nested under ## Command Reference)
 *   - headingBase=2 → ## Global Flags, ### verb (standalone docs page, title is h1)
 */
export type CommandContentHeadingBase = 2 | 3;

export function generateCommandContent(
	headingBase: CommandContentHeadingBase,
): string[] {
	if (headingBase !== 2 && headingBase !== 3) {
		throw new RangeError(
			`Unsupported headingBase: ${headingBase}. Expected 2 or 3.`,
		);
	}
	const h = (level: number) => "#".repeat(headingBase + level);
	const lines: string[] = [];

	// ── Global Flags ──
	lines.push(`${h(0)} Global Flags`);
	lines.push("");
	lines.push("These flags are accepted by every command.");
	lines.push("");
	lines.push(...renderFlagsTable(GLOBAL_FLAGS));
	lines.push("");

	// ── Resource Aliases ──
	const aliases = uniqueAliases();
	if (aliases.length > 0) {
		lines.push(`${h(0)} Resource Aliases`);
		lines.push("");
		lines.push("| Alias | Resource |");
		lines.push("|-------|----------|");
		for (const { alias, canonical } of aliases) {
			lines.push(`| \`${alias}\` | \`${canonical}\` |`);
		}
		lines.push("");
	}

	// ── Search Flags ──
	const searchFlagEntries = Object.entries(SEARCH_FLAGS);
	if (searchFlagEntries.length > 0) {
		lines.push(`${h(0)} Search Flags`);
		lines.push("");
		lines.push("These flags are available on `list` and `search` commands.");
		lines.push("");
		lines.push(...renderFlagsTable(SEARCH_FLAGS));
		lines.push("");
	}

	// ── Commands ──
	lines.push(`${h(0)} Commands`);
	lines.push("");

	const registry: Record<string, CommandDef> = COMMAND_REGISTRY;

	for (const [verb, def] of Object.entries(registry)) {
		lines.push(`${h(1)} \`${verb}\``);
		lines.push("");
		lines.push(verbDescription(def));
		lines.push("");

		// Usage (from helpResource)
		if (def.helpResource) {
			lines.push(`**Usage:** \`c8 ${verb} ${def.helpResource}\``);
			lines.push("");
		}

		// Aliases
		if (def.aliases && def.aliases.length > 0) {
			lines.push(
				`**Aliases:** ${def.aliases.map((a) => `\`${a}\``).join(", ")}`,
			);
			lines.push("");
		}

		// Resources (cluster-api lists its generated commands in docsNotes instead)
		if (def.resources.length > 0 && verb !== "cluster-api") {
			const resourceList = def.resources
				.map((r) => resourceDisplay(r))
				.join(", ");
			lines.push(`**Resources:** ${resourceList}`);
			lines.push("");
		}

		// Positionals (per-resource)
		if (def.resourcePositionals) {
			const positionalEntries = Object.entries(def.resourcePositionals);
			if (positionalEntries.length > 0) {
				lines.push("**Positional arguments:**");
				lines.push("");
				for (const [resource, positionals] of positionalEntries) {
					lines.push(`- **${resource}:** ${renderPositionals(positionals)}`);
				}
				lines.push("");
			}
		}

		// Flags — filter out search flags and global flags (shown separately)
		const verbFlags = filterVerbSpecificFlags(def);

		if (def.resourceFlags && Object.keys(def.resourceFlags).length > 0) {
			// Show per-resource flag breakdown
			if (Object.keys(verbFlags).length > 0) {
				lines.push("**Verb-level flags:**");
				lines.push("");
				lines.push(...renderFlagsTable(verbFlags));
				lines.push("");
			}

			lines.push("**Resource-specific flags:**");
			lines.push("");
			for (const [resource, rFlags] of Object.entries(def.resourceFlags)) {
				if (Object.keys(rFlags).length === 0) continue;
				const aliases = aliasesForResource(resource);
				const aliasSuffix =
					aliases.length > 0
						? ` (${aliases.map((a) => `<code>${a}</code>`).join(", ")})`
						: "";
				lines.push(`<details>`);
				lines.push(`<summary><code>${resource}</code>${aliasSuffix}</summary>`);
				lines.push("");
				lines.push(...renderFlagsTable(rFlags));
				lines.push("");
				lines.push(`</details>`);
				lines.push("");
			}
		} else if (Object.keys(verbFlags).length > 0) {
			lines.push("**Flags:**");
			lines.push("");
			lines.push(...renderFlagsTable(verbFlags));
			lines.push("");
		}

		// Examples
		if (def.helpExamples && def.helpExamples.length > 0) {
			lines.push("**Examples:**");
			lines.push("");
			lines.push("```bash");
			for (const ex of def.helpExamples) {
				const command = docsCommand(ex.command);
				const padding = 60 - command.length;
				const pad = padding > 2 ? " ".repeat(padding) : "  ";
				lines.push(`${command}${pad}# ${ex.description}`);
			}
			lines.push("```");
			lines.push("");
		}

		// Docs-only notes (e.g. an exit-code table) — not part of help.
		if (def.docsNotes && def.docsNotes.length > 0) {
			lines.push(...def.docsNotes);
			lines.push("");
		}

		lines.push("---");
		lines.push("");
	}

	// Remove trailing ---
	if (lines[lines.length - 1] === "" && lines[lines.length - 2] === "---") {
		lines.splice(lines.length - 2, 2);
	}

	return lines;
}

/**
 * Generate the README command reference section (a short pointer).
 *
 * The full, per-command reference lives in docs/command-reference.md — the source of
 * truth that is synced to camunda-docs. The README intentionally keeps only the compact
 * verb/resource list (see generateVerbResourceList) plus this pointer, to avoid
 * duplicating ~1000 lines of generated content.
 */
export function generate(): string {
	const lines: string[] = [];

	lines.push("## Command Reference");
	lines.push("");
	lines.push("<!-- Auto-generated pointer. Do not edit manually.");
	lines.push(
		"     Run: node --experimental-strip-types scripts/sync-readme-commands.ts -->",
	);
	lines.push("");
	lines.push(
		"A compact list of every verb and resource is in [Command Structure](#command-structure) above.",
	);
	lines.push("");
	lines.push(
		"For the complete reference of every command, flag, resource, and alias, see:",
	);
	lines.push("");
	lines.push(
		"- [`docs/command-reference.md`](docs/command-reference.md) in this repository, or",
	);
	lines.push(
		"- the [c8ctl command reference](https://docs.camunda.io/docs/next/apis-tools/c8ctl/command-reference/) on docs.camunda.io.",
	);

	return lines.join("\n");
}

export const DOCS_FRONTMATTER = [
	"---",
	"id: command-reference",
	'title: "Command reference"',
	'sidebar_label: "Command reference"',
	'description: "Complete reference of all Camunda 8 CLI (c8ctl) commands, flags, resources, and aliases, auto-generated from the command registry."',
	"---",
].join("\n");

export const DOCS_PREAMBLE = [
	"<!-- Auto-generated from COMMAND_REGISTRY in the c8ctl repo. Do not edit manually or in camunda-docs.",
	"     This page is the source of truth in c8ctl and is synced to camunda-docs automatically.",
	"     Run: node --experimental-strip-types scripts/sync-readme-commands.ts --docs -->",
].join("\n");

/** Generate a standalone Docusaurus-compatible command reference page. */
export function generateDocs(): string {
	const lines: string[] = [];

	lines.push(DOCS_FRONTMATTER);
	lines.push("");
	lines.push(DOCS_PREAMBLE);
	lines.push("");
	lines.push(...generateCommandContent(2));

	return `${lines.join("\n")}\n`;
}

/**
 * Filter out flags that are already shown in the Global Flags or Search Flags sections.
 * Returns only verb-specific flags.
 */
export function filterVerbSpecificFlags(
	def: CommandDef,
): Record<string, FlagDef> {
	const globalKeys = new Set(Object.keys(GLOBAL_FLAGS));
	const searchKeys = new Set(Object.keys(SEARCH_FLAGS));

	// Collect all resource-specific flag keys
	const resourceFlagKeys = new Set<string>();
	if (def.resourceFlags) {
		for (const rFlags of Object.values(def.resourceFlags)) {
			for (const key of Object.keys(rFlags)) {
				resourceFlagKeys.add(key);
			}
		}
	}

	const result: Record<string, FlagDef> = {};
	for (const [name, flagDef] of Object.entries(def.flags)) {
		// Skip if it's a global flag, search flag, or already shown per-resource
		if (globalKeys.has(name)) continue;
		if (searchKeys.has(name)) continue;
		if (resourceFlagKeys.has(name)) continue;
		result[name] = flagDef;
	}
	return result;
}

// ─── Verb / Resource List ────────────────────────────────────────────────────

/**
 * Generate the verb and resource summary list from COMMAND_REGISTRY.
 * This populates the <!-- verb-resource-list:start/end --> markers in README.md.
 */
export function generateVerbResourceList(): string {
	const lines: string[] = [];
	lines.push(
		"<!-- Auto-generated from COMMAND_REGISTRY. Do not edit manually.",
	);
	lines.push(
		"     Run: node --experimental-strip-types scripts/sync-readme-commands.ts -->",
	);
	lines.push("");

	// ── Verbs ──
	lines.push("**Verbs**:");
	lines.push("");

	const registry: Record<string, CommandDef> = COMMAND_REGISTRY;
	for (const [verb, def] of Object.entries(registry)) {
		const aliasStr =
			def.aliases && def.aliases.length > 0
				? ` (alias: \`${def.aliases[0]}\`)`
				: "";
		const desc = escapeMdxAngleBrackets(def.description);
		lines.push(`- \`${verb}\`${aliasStr} - ${desc}`);
	}
	lines.push("");

	// ── Resources ──
	// Collect canonical resources from domain verbs only (skip utility verbs
	// whose "resources" are really subcommand arguments like shell names or app names).
	const UTILITY_VERBS = new Set([
		"completion",
		"output",
		"open",
		"cluster",
		"cluster-api",
		"extension",
		"which",
	]);
	const canonicalResources = new Set<string>();
	for (const [verb, def] of Object.entries(registry)) {
		if (UTILITY_VERBS.has(verb)) continue;
		for (const r of def.resources) {
			const canonical = RESOURCE_ALIASES[r] ?? r;
			canonicalResources.add(canonical);
		}
	}

	// Build display: canonical (alias1, alias2)
	const resourceEntries: string[] = [];
	for (const canonical of [...canonicalResources].sort()) {
		const aliases = aliasesForResource(canonical);
		if (aliases.length > 0) {
			resourceEntries.push(`${canonical} (${aliases.join(", ")})`);
		} else {
			resourceEntries.push(canonical);
		}
	}
	lines.push(`**Resources**: ${resourceEntries.join(", ")}`);

	return lines.join("\n");
}

// ─── Main ────────────────────────────────────────────────────────────────────

function main(): void {
	const checkMode = process.argv.includes("--check");
	const docsMode = process.argv.includes("--docs");

	if (docsMode) {
		const generated = generateDocs();
		if (checkMode) {
			let existing = "";
			try {
				existing = readFileSync(DOCS_PATH, "utf-8");
			} catch {
				// File doesn't exist yet — always out of sync
			}
			if (generated !== existing) {
				console.error(
					"docs/command-reference.md is out of sync with COMMAND_REGISTRY.",
				);
				console.error(
					"Run: node --experimental-strip-types scripts/sync-readme-commands.ts --docs",
				);
				process.exit(1);
			}
			console.log("docs/command-reference.md is up to date.");
			return;
		}
		writeFileSync(DOCS_PATH, generated, "utf-8");
		console.log("docs/command-reference.md updated.");
		return;
	}

	const originalReadme = readFileSync(README_PATH, "utf-8");
	let readme = originalReadme;

	// ── Sync verb-resource-list section ──
	const vrlStartIdx = readme.indexOf(VRL_START_MARKER);
	const vrlEndIdx = readme.indexOf(VRL_END_MARKER);

	if (vrlStartIdx !== -1 && vrlEndIdx !== -1 && vrlStartIdx < vrlEndIdx) {
		const vrlGenerated = generateVerbResourceList();
		const vrlBefore = readme.slice(0, vrlStartIdx + VRL_START_MARKER.length);
		const vrlAfter = readme.slice(vrlEndIdx);
		readme = `${vrlBefore}\n${vrlGenerated}\n${vrlAfter}`;
	}

	// ── Sync command-reference section ──
	// The full command reference lives in docs/command-reference.md (the source of truth
	// synced to camunda-docs); the README keeps only a short pointer inside the
	// command-reference markers. The markers are required so that an accidental deletion of
	// the block is caught by the sync check instead of silently passing.
	const startIdx = readme.indexOf(START_MARKER);
	const endIdx = readme.indexOf(END_MARKER);

	if (startIdx === -1 || endIdx === -1) {
		console.error(
			`ERROR: README.md is missing ${START_MARKER} and/or ${END_MARKER}.`,
		);
		process.exit(1);
	}
	if (startIdx > endIdx) {
		console.error(
			`ERROR: ${START_MARKER} must appear before ${END_MARKER} in README.md.`,
		);
		process.exit(1);
	}

	const generated = generate();
	const before = readme.slice(0, startIdx + START_MARKER.length);
	const after = readme.slice(endIdx);
	readme = `${before}\n\n${generated}\n\n${after}`;

	const updated = readme;

	if (checkMode) {
		if (updated !== originalReadme) {
			console.error("README.md is out of sync with COMMAND_REGISTRY.");
			console.error(
				"Run: node --experimental-strip-types scripts/sync-readme-commands.ts",
			);
			process.exit(1);
		}
		console.log("README.md is up to date.");
		return;
	}

	writeFileSync(README_PATH, updated, "utf-8");
	console.log("README.md updated.");
}

// Only run when executed directly (not when imported by tests)
const isDirectExecution =
	process.argv[1] &&
	(resolve(process.argv[1]) === __filename ||
		resolve(process.argv[1]).replace(/\.ts$/, "") ===
			__filename.replace(/\.ts$/, ""));
if (isDirectExecution) {
	main();
}
