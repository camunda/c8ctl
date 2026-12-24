/**
 * Scoped help levels (#1194).
 *
 * Help narrows as the command line grows:
 *
 *   root  →  verb (`c8ctl help search`: its resources, one line each)
 *         →  verb + resource (`c8ctl search pi --help`: that resource's
 *            flags, aliases and examples only)
 *         →  generated operation (`c8ctl cluster-api <resource> <verb> --help`)
 *
 * Every level has a text and a JSON form with the same content. The JSON
 * form shares one shape ({@link HelpLevelJson}) and carries `next`: the
 * exact commands that show the level below, so an agent can walk the whole
 * command tree from the root without a full dump (`c8ctl catalog --json`
 * is the deliberate full dump).
 *
 * Builders here are pure: they return `{ json, text }` and never print, so
 * the size and reachability guards can call them in-process.
 */

import {
	COMMAND_REGISTRY,
	type CommandDef,
	type FlagDef,
	lookupCommandDef,
	type PositionalDef,
	RESOURCE_ALIASES,
	resolveVerbAlias,
	SEARCH_FLAGS,
} from "../command-registry.ts";

/** Where a flag applies, relative to the level it is listed on. */
export type HelpFlagScope = "resource" | "search" | "verb" | "global";

/** One flag in a help level's JSON. */
export interface HelpFlagJson {
	/** e.g. "--state". */
	name: string;
	/** e.g. "-s". */
	short?: string;
	type: "string" | "boolean";
	description: string;
	scope: HelpFlagScope;
	required?: boolean;
	multiple?: boolean;
	/** Allowed values, for enum flags. */
	values?: string[];
	/** Long agent-facing explanation (global flags only). */
	agentDescription?: string;
	/** Which commands an agent flag applies to. */
	appliesTo?: string;
}

/** One entry one level down (a verb at the root, a resource at a verb). */
export interface HelpChildJson {
	/** The word to type, e.g. "search" or "pi". */
	name: string;
	/** Other words that mean the same, e.g. ["process-instance", "process-instances"]. */
	aliases: string[];
	/** e.g. "c8ctl get pi <key>". */
	usage: string;
	/** One-line purpose. */
	description: string;
	/** Kind of command, when not a built-in (plugin, api, extension). */
	kind?: "built-in" | "plugin" | "api" | "extension";
	mutating?: boolean;
	/** The exact command that shows this child's help as JSON. */
	help: string;
}

/** The shared JSON shape of every help level. */
export interface HelpLevelJson {
	level: "root" | "verb" | "resource" | "operation" | "topic";
	/** The command this help describes, e.g. "c8ctl search pi". */
	command: string;
	usage: string;
	description: string;
	aliases?: string[];
	children?: HelpChildJson[];
	flags?: HelpFlagJson[];
	examples?: { command: string; description: string }[];
	notes?: string[];
	/**
	 * Other forms of the command, besides `usage`, with the flags each
	 * takes (e.g. `search <text>` and `search --text=<text>`, #1674).
	 */
	forms?: HelpFormJson[];
	/** The exact commands that show the level below (empty at a leaf). */
	next: string[];
}

/** Another form of a command (see `HelpLevelJson.forms`). */
export interface HelpFormJson {
	/** e.g. "c8ctl search <text> [flags]". */
	usage: string;
	description: string;
	flags: HelpFlagJson[];
}

/** A rendered help level: JSON and text with the same content. */
export interface HelpLevel {
	json: HelpLevelJson;
	text: string;
}

const FLAG_COL = 32;

/** The exact command that shows the JSON help for `words`. */
export function jsonHelpCommand(words: readonly string[]): string {
	return ["c8ctl", ...words, "--help", "--json"].join(" ");
}

function registryEntries(): [string, CommandDef][] {
	return Object.entries(COMMAND_REGISTRY);
}

/** A verb or verb alias → the canonical verb, or undefined. */
export function resolveHelpVerb(
	word: string,
	resource?: string,
): string | undefined {
	if (lookupCommandDef(word)) return word;
	// Resource-aware, like dispatch: `rm plugin` → `unload`, `rm profile` → `remove`.
	const aliased = resolveVerbAlias(word, resource);
	if (aliased !== word && lookupCommandDef(aliased)) return aliased;
	for (const [verb, def] of registryEntries()) {
		if (def.aliases?.includes(word)) return verb;
	}
	return undefined;
}

function canonicalOf(resource: string): string {
	return RESOURCE_ALIASES[resource] ?? resource;
}

/**
 * The resource token a verb declares for `word` (`pi` for `process-instance`
 * on `search`), or undefined when the verb has no such resource.
 */
export function resolveHelpResource(
	def: CommandDef,
	word: string,
): string | undefined {
	if (def.resources.includes(word)) return word;
	const canonical = canonicalOf(word);
	return def.resources.find((r) => canonicalOf(r) === canonical);
}

/** The other words that name the same resource as `resource`. */
function resourceAliases(resource: string): string[] {
	const canonical = canonicalOf(resource);
	const words = new Set<string>([canonical]);
	for (const [alias, target] of Object.entries(RESOURCE_ALIASES)) {
		if (target === canonical) words.add(alias);
	}
	words.delete(resource);
	return [...words];
}

function positionalsText(positionals: readonly PositionalDef[] | undefined) {
	return positionals?.length
		? ` ${positionals.map((p) => (p.required ? `<${p.name}>` : `[${p.name}]`)).join(" ")}`
		: "";
}

/** Examples of `verb` (or one of its aliases) on `resource`. */
function examplesFor(
	verb: string,
	def: CommandDef,
	resource: string | undefined,
): { command: string; description: string }[] {
	const verbs = new Set([verb, ...(def.aliases ?? [])]);
	return (def.helpExamples ?? []).filter((ex) => {
		const words = ex.command.split(/\s+/);
		if (words[0] !== "c8ctl" || !verbs.has(words[1] ?? "")) return false;
		if (resource === undefined) return true;
		const word = words[2];
		return (
			word !== undefined &&
			!word.startsWith("-") &&
			canonicalOf(word) === canonicalOf(resource)
		);
	});
}

/** A verb-level one-line purpose for a resource: its plainest example, or a derived phrase. */
function resourcePurpose(
	verb: string,
	def: CommandDef,
	resource: string,
): string {
	const deprecated = def.deprecatedResources?.[canonicalOf(resource)];
	const purpose = resourcePurposeOf(verb, def, resource);
	return deprecated
		? `${purpose} (deprecated: use ${deprecated.usage})`
		: purpose;
}

function resourcePurposeOf(
	verb: string,
	def: CommandDef,
	resource: string,
): string {
	// Only a flagless example describes the resource as a whole.
	const examples = examplesFor(verb, def, resource).filter(
		(ex) => !ex.command.split(/\s+/).some((w) => w.startsWith("-")),
	);
	if (examples.length > 0) {
		const plainest = [...examples].sort(
			(a, b) => a.command.split(/\s+/).length - b.command.split(/\s+/).length,
		)[0];
		return plainest.description;
	}
	const noun = canonicalOf(resource).replace(/-/g, " ");
	const plural =
		(verb === "list" || verb === "search") && !noun.endsWith("s")
			? `${noun}s`
			: noun;
	return `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${plural}`;
}

function flagJson(
	name: string,
	def: FlagDef,
	scope: HelpFlagScope,
): HelpFlagJson {
	return {
		name: `--${name}`,
		...(def.short ? { short: `-${def.short}` } : {}),
		type: def.type,
		description: def.description,
		scope,
		...(def.required ? { required: true } : {}),
		...(def.multiple ? { multiple: true } : {}),
		...(def.enum ? { values: Object.values(def.enum) } : {}),
	};
}

const PROFILE_FLAG: FlagDef = {
	type: "string",
	description: "Use specific profile",
};

function formatFlagLine(flag: HelpFlagJson): string {
	const name = flag.short ? `${flag.name}, ${flag.short}` : flag.name;
	const hint = flag.type === "string" ? ` <${flag.name.slice(2)}>` : "";
	const left = `${name}${hint}`;
	return `    ${left}${" ".repeat(Math.max(2, FLAG_COL - left.length))}${flag.description}`;
}

/** Flags of `verb` on `resource` (or of a verb without resources). */
function flagsFor(
	verb: string,
	def: CommandDef,
	resource: string | undefined,
): HelpFlagJson[] {
	const flags: HelpFlagJson[] = [];
	const seen = new Set<string>();
	const add = (name: string, fd: FlagDef, scope: HelpFlagScope) => {
		if (seen.has(name)) return;
		seen.add(name);
		flags.push(flagJson(name, fd, scope));
	};
	const isSearch = verb === "list" || verb === "search";
	const resFlags =
		resource !== undefined
			? def.resourceFlags?.[canonicalOf(resource)]
			: undefined;
	if (resFlags) {
		for (const [name, fd] of Object.entries(resFlags)) {
			if (!(isSearch && Object.hasOwn(SEARCH_FLAGS, name)))
				add(name, fd, "resource");
		}
	}
	// Verb-level flags that no resource bucket claims apply on every resource.
	const claimed = new Set<string>();
	for (const bucket of Object.values(def.resourceFlags ?? {})) {
		for (const name of Object.keys(bucket)) claimed.add(name);
	}
	for (const [name, fd] of Object.entries(def.flags)) {
		if (isSearch && Object.hasOwn(SEARCH_FLAGS, name)) continue;
		if (!claimed.has(name)) add(name, fd, "verb");
	}
	if (isSearch && resource !== undefined) {
		for (const [name, fd] of Object.entries(SEARCH_FLAGS)) {
			add(name, fd, "search");
		}
	}
	add("profile", PROFILE_FLAG, "global");
	return flags;
}

function flagsText(flags: readonly HelpFlagJson[]): string[] {
	const lines: string[] = [];
	const own = flags.filter((f) => f.scope !== "search");
	const search = flags.filter((f) => f.scope === "search");
	if (own.length > 0) {
		lines.push("", "Flags:", ...own.map(formatFlagLine));
	}
	if (search.length > 0) {
		lines.push("", "Search flags:", ...search.map(formatFlagLine));
	}
	return lines;
}

function examplesText(
	examples: readonly { command: string; description: string }[],
): string[] {
	if (examples.length === 0) return [];
	return [
		"",
		"Examples:",
		...examples.map((ex) => {
			const padding = Math.max(2, 44 - ex.command.length - 2);
			return `  ${ex.command}${" ".repeat(padding)}${ex.description}`;
		}),
	];
}

/** The resources of `verb`, one line each, as children of its help level. */
function resourceChildren(verb: string, def: CommandDef): HelpChildJson[] {
	return def.resources.map((resource) => ({
		name: resource,
		aliases: resourceAliases(resource),
		usage:
			`c8ctl ${verb} ${resource}${positionalsText(def.resourcePositionals?.[canonicalOf(resource)])}`.trim(),
		description: resourcePurpose(verb, def, resource),
		help: jsonHelpCommand([verb, resource]),
	}));
}

/**
 * The verb level: `c8ctl help <verb>` / `c8ctl <verb> --help`.
 *
 * A verb with resources lists them (one line each) and points `next` at
 * each resource's level; a verb without resources is a leaf and lists its
 * flags and examples.
 */
export function buildVerbHelp(verb: string): HelpLevel | undefined {
	const def = lookupCommandDef(verb);
	if (!def) return undefined;
	const description = def.helpDescription ?? def.description;
	const hasResources = def.resources.length > 0;
	const usage = hasResources
		? `c8ctl ${verb} <resource> [flags]`
		: `c8ctl ${verb} ${def.helpResource ?? ""} [flags]`.replace(/\s+/g, " ");
	const children = hasResources ? resourceChildren(verb, def) : undefined;
	const flags = hasResources ? undefined : flagsFor(verb, def, undefined);
	const examples = hasResources ? [] : examplesFor(verb, def, undefined);
	const notes = def.helpNotes?.length ? [...def.helpNotes] : undefined;
	const forms = textForms(verb, def);
	const json: HelpLevelJson = {
		level: "verb",
		command: `c8ctl ${verb}`,
		usage,
		description,
		...(def.aliases?.length ? { aliases: [...def.aliases] } : {}),
		...(children ? { children } : {}),
		...(flags ? { flags } : {}),
		...(examples.length ? { examples } : {}),
		...(notes ? { notes } : {}),
		...(forms.length ? { forms } : {}),
		next: children ? children.map((c) => c.help) : [],
	};

	const lines = [`c8ctl ${verb} - ${description}`, "", `Usage: ${usage}`];
	for (const form of forms) lines.push(`       ${form.usage}`);
	if (def.aliases?.length) lines.push("", `Alias: ${def.aliases.join(", ")}`);
	if (children) {
		const width = Math.max(
			24,
			...children.map((c) => displayName(c.name).length + 2),
		);
		lines.push("", "Resources:");
		for (const child of children) {
			lines.push(
				`  ${displayName(child.name).padEnd(width)}${child.description}`,
			);
		}
		lines.push(
			"",
			`Flags, aliases and examples of one resource: c8ctl ${verb} <resource> --help`,
		);
	}
	if (flags) lines.push(...flagsText(flags));
	if (forms.length > 0) {
		const textForm = forms[0];
		lines.push(
			"",
			`${textForm.description}:`,
			...forms.map((f) => `  ${f.usage}`),
			"",
			"Flags of the text search:",
			...textForm.flags.map(formatFlagLine),
		);
	}
	lines.push(...examplesText(examples));
	if (notes) lines.push("", ...notes);
	return { json, text: lines.join("\n") };
}

/** Flags the free-text form rejects (it filters no resource on dates). */
const TEXT_FORM_UNSUPPORTED_FLAGS = new Set(["between", "dateField"]);

/**
 * The free-text forms of a verb with a free-text bucket (`resourceFlags[""]`,
 * `search <text>` and `search --text=<text>`, #1674), with their flags.
 */
function textForms(verb: string, def: CommandDef): HelpFormJson[] {
	if (!Object.hasOwn(def.resourceFlags ?? {}, "")) return [];
	const flags = flagsFor(verb, def, "").filter(
		(f) => !TEXT_FORM_UNSUPPORTED_FLAGS.has(f.name.replace(/^--/, "")),
	);
	const description =
		"Search several resources at once for one text (business ID, variable value or key)";
	return [
		{ usage: `c8ctl ${verb} <text> [flags]`, description, flags },
		{ usage: `c8ctl ${verb} --text=<text> [flags]`, description, flags },
	];
}

/** "process-instance (pi)" for "pi"; the word itself when it has no alias. */
function displayName(resource: string): string {
	const canonical = canonicalOf(resource);
	if (canonical === resource) return resource;
	if (resource.length > canonical.length) return `${resource} (${canonical})`;
	return `${canonical} (${resource})`;
}

/**
 * The verb + resource level: `c8ctl <verb> <resource> --help` /
 * `c8ctl help <verb> <resource>`. Only that resource's flags, aliases and
 * examples. Undefined when the verb has no such resource.
 */
export function buildResourceHelp(
	verb: string,
	word: string,
): HelpLevel | undefined {
	const def = lookupCommandDef(verb);
	if (!def) return undefined;
	const resource = resolveHelpResource(def, word);
	if (resource === undefined) return undefined;
	const positionals = def.resourcePositionals?.[canonicalOf(resource)];
	const usage = `c8ctl ${verb} ${resource}${positionalsText(positionals)} [flags]`;
	const description = resourcePurpose(verb, def, resource);
	const aliases = resourceAliases(resource);
	const flags = flagsFor(verb, def, resource);
	const examples = examplesFor(verb, def, resource);
	const notes = def.helpNotes?.length ? [...def.helpNotes] : undefined;
	const json: HelpLevelJson = {
		level: "resource",
		command: `c8ctl ${verb} ${resource}`,
		usage,
		description,
		aliases,
		flags,
		...(examples.length ? { examples } : {}),
		...(notes ? { notes } : {}),
		next: [],
	};
	const lines = [
		`c8ctl ${verb} ${displayName(resource)} - ${description}`,
		"",
		`Usage: ${usage}`,
	];
	if (aliases.length > 0) {
		lines.push("", `Resource aliases: ${aliases.join(", ")}`);
	}
	lines.push(...flagsText(flags));
	lines.push(...examplesText(examples));
	if (notes) lines.push("", ...notes);
	lines.push(
		"",
		`Other ${verb} resources: c8ctl help ${verb}   Global flags: c8ctl help`,
	);
	return { json, text: lines.join("\n") };
}

/**
 * Resolve the first two command words to a built-in verb and, when one is
 * named, its resource — in either word order (`search pi`, `pi search`),
 * through verb aliases (`rm plugin` → `unload`), with flags already removed.
 * Help and shell completion both use this, so they agree on every form.
 * Undefined when neither word names a built-in verb.
 */
export function resolveCommandWords(
	first: string | undefined,
	second?: string,
): { verb: string; resource?: string } | undefined {
	if (first === undefined) return undefined;
	const resourceWord =
		second !== undefined && !second.startsWith("-") ? second : undefined;
	const valid = (verb: string, word: string) => {
		const def = lookupCommandDef(verb);
		return def !== undefined && resolveHelpResource(def, word) !== undefined;
	};
	const verb = resolveHelpVerb(first, resourceWord);
	if (verb) {
		if (resourceWord !== undefined) {
			if (valid(verb, resourceWord)) return { verb, resource: resourceWord };
			// `c8ctl help list extension`: `list` is also a resource-first word.
			const swapped = resolveHelpVerb(resourceWord, first);
			if (swapped && valid(swapped, first))
				return { verb: swapped, resource: first };
		}
		return { verb };
	}
	// `c8ctl help pi search`: resource first, verb second.
	if (resourceWord !== undefined) {
		const swapped = resolveHelpVerb(resourceWord, first);
		if (swapped) return { verb: swapped, resource: first };
	}
	return undefined;
}

/**
 * Resolve help words to a built-in level: `[verb]`, `[verb, resource]`, or
 * `[resource, verb]` (both word orders). Undefined when the words do not
 * name a built-in verb.
 */
export function buildBuiltinHelp(
	words: readonly string[],
): HelpLevel | undefined {
	const resolved = resolveCommandWords(words[0], words[1]);
	if (!resolved) return undefined;
	if (resolved.resource === undefined) return buildVerbHelp(resolved.verb);
	return buildResourceHelp(resolved.verb, resolved.resource);
}
