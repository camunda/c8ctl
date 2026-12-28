/**
 * Plugin loader for dynamic command loading
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CamundaClient } from "@camunda8/orchestration-cluster-api";
import {
	c8ctl,
	getLogger,
	getPluginsDir,
	type Logger,
	type OutputMode,
	redactText,
	SilentError,
} from "../../core/index.ts";
import {
	COMMAND_REGISTRY_BY_VERB,
	type FlagDef,
	VERB_ALIASES,
} from "../command-registry.ts";
import { helpTopicNames } from "../ui/help-topics.ts";
import type {
	ConfirmConfig,
	ConfirmResult,
	MultiSelectConfig,
	MultiSelectResult,
	SelectConfig,
	SelectResult,
} from "../ui/prompt.ts";
import { checkHostCompat, readHostRequirement } from "./plugin-compat.ts";
import { analyzePluginFlags } from "./plugin-flags.ts";

/**
 * A `c8ctl-plugin.ts` manifest only loads when its real path is outside
 * `node_modules`: Node.js refuses to strip types there
 * (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). A plugin loaded from a
 * directory is a symlink into the store, so its real path is the directory
 * itself; a plugin installed from a tarball or the registry is copied into
 * `node_modules` and needs a `c8ctl-plugin.js`.
 */
export function isLoadableTsManifest(manifestPath: string): boolean {
	if (!existsSync(manifestPath)) return false;
	let real: string;
	try {
		real = realpathSync(manifestPath);
	} catch {
		return false;
	}
	return !real.split(/[\\/]/).includes("node_modules");
}

/**
 * The one is-a-plugin predicate: a package in the plugin store is a
 * c8ctl plugin when it has a `c8ctl-plugin.js`/`.ts` manifest and its
 * package.json lists the `c8ctl` or `c8ctl-plugin` keyword. Startup loading
 * and `sync`/`upgrade`/`downgrade` adoption both use it, so sync never adopts
 * a package that startup would not load.
 */
export function isC8ctlPluginPackage(packagePath: string): boolean {
	if (
		!existsSync(join(packagePath, "c8ctl-plugin.js")) &&
		!isLoadableTsManifest(join(packagePath, "c8ctl-plugin.ts"))
	) {
		return false;
	}
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(packagePath, "package.json"), "utf-8"),
		);
		if (typeof pkg !== "object" || pkg === null || !("keywords" in pkg)) {
			return false;
		}
		const { keywords } = pkg;
		return (
			Array.isArray(keywords) &&
			(keywords.includes("c8ctl") || keywords.includes("c8ctl-plugin"))
		);
	} catch {
		return false;
	}
}

/**
 * Typed, documented host context passed to plugin command handlers as
 * the third argument (#377).
 *
 * Reflects every member of `GLOBAL_FLAGS` whose value is meaningful to
 * a plugin handler; `help` and `version` are intentionally absent
 * because they are intercepted by the host before dispatch. The
 * class-scoped contract test
 * (`tests/unit/plugin-host-context-contract.test.ts`) pins this
 * relationship.
 *
 * `client` is exposed as a lazy getter so plugins that never need a
 * Camunda client (e.g. local-only utilities, session inspectors) do
 * not trigger credential resolution simply by receiving the ctx.
 *
 * Plugins authored before #377 use the two-argument signature
 * `(args, flags)` — the third argument is additive and JavaScript's
 * variadic call semantics keep those handlers working unchanged.
 */
export interface PluginCtx {
	/**
	 * Active profile name (from `--profile` or session), or `undefined` when
	 * neither was set. Plugins should pass this through to `createClient()` /
	 * `resolveTenantId()` verbatim so env-var-only configurations (no
	 * profile, just `CAMUNDA_*` env vars) resolve the same way they do for
	 * built-in commands.
	 */
	profile: string | undefined;
	/** True when `--dry-run` is set. Plugins SHOULD honour this. */
	dryRun: boolean;
	/** True when `--verbose` is set. */
	verbose: boolean;
	/**
	 * True when `--quiet` is set. The host logger already hides `info` and
	 * `success` messages; check this for output written another way.
	 */
	quiet: boolean;
	/** Effective output mode (`--json` toggles to `json`). */
	outputMode: OutputMode;
	/** True when `--yes` is set. Skip confirmation prompts. */
	yes: boolean;
	/** Parsed `--fields a,b,c` list, or undefined when not set. */
	fields?: string[];
	/**
	 * Undeclared flags the user typed on this verb (for example a mistyped
	 * `--harnes`). The host warns and drops them before the handler runs, so
	 * a destructive command MUST reject when this is non-empty rather than
	 * proceed with a broader scope than the user intended.
	 */
	unrecognizedFlags?: string[];
	/**
	 * Option-like values a string flag swallowed (for example
	 * `--fields -harness=cursor`). The handler still receives them as values,
	 * and for most plugins they are legitimate input — the host does not
	 * warn. Destructive commands SHOULD reject them, because they can also
	 * be a mistyped selector hidden from `unrecognizedFlags`.
	 */
	suspiciousFlagValues?: string[];
	/** Host logger — use `logger.json(...)` for structured output. */
	logger: Logger;
	/**
	 * Render this command's host help (the same output as
	 * `c8ctl help <command>`), derived from the plugin's metadata.
	 * Use it instead of a hand-built usage block, e.g. when the command is
	 * run without a subcommand.
	 */
	showHelp?: () => Promise<void>;
	/** Interactive prompts — arrow-key menu, checkbox list and yes/no confirmation. */
	prompt: {
		select: <T>(config: SelectConfig<T>) => Promise<SelectResult<T>>;
		multiSelect: <T>(
			config: MultiSelectConfig<T>,
		) => Promise<MultiSelectResult<T>>;
		confirm: (config: ConfirmConfig) => Promise<ConfirmResult>;
		/** True when stdin is an interactive terminal and prompts can render. */
		isInteractive: () => boolean;
	};
	/** Lazily-resolved Camunda client. Reading triggers credential resolution. */
	readonly client: CamundaClient;
}

export type PluginCommandHandler = (
	args: string[],
	flags?: Record<string, unknown>,
	ctx?: PluginCtx,
) => Promise<void>;

export interface CommandWithFlags {
	flags: Record<string, FlagDef>;
	handler: PluginCommandHandler;
}

export type PluginCommand = PluginCommandHandler | CommandWithFlags;

export interface PluginCommands {
	[commandName: string]: PluginCommand;
}

/** One subcommand of a plugin command. */
export interface PluginSubcommandMeta {
	name: string;
	description: string;
	/** Other names for the subcommand, e.g. `log` for `logs`. */
	aliases?: string[];
	/** Positional arguments shown in the usage line, e.g. `[<version>]`. */
	positionals?: string;
}

/** A custom section of a plugin command's help. */
export interface PluginHelpSection {
	title: string;
	lines?: string[];
	render?: () => string[];
}

export interface PluginMetadata {
	name?: string;
	description?: string;
	commands?: {
		[commandName: string]: PluginCommandMeta;
	};
	/**
	 * Set to `true` when the plugin's command set depends on its context
	 * (a profile's stored settings, the working directory, ...). Help and
	 * shell completion then load this plugin on every run instead of
	 * listing it from the plugin command manifest (#1671); the other
	 * plugins stay cached.
	 */
	dynamicCommands?: boolean;
}

/**
 * Per-command plugin metadata.
 *
 * A plugin command is **either** metadata-driven (declares typed flags via
 * the `{ flags, handler }` command form) **or** a passthrough command
 * (`passthrough: true` + `passthroughHint`). Mutually exclusive — see
 * #251 / #366. Declaring both is rejected at load time.
 */
export interface PluginCommandMeta {
	description?: string;
	helpDescription?: string;
	examples?: { command: string; description: string }[];
	/**
	 * Subcommands, used by help and shell completion (e.g. cluster → start,
	 * stop, status). See {@link PluginSubcommandMeta}.
	 */
	subcommands?: PluginSubcommandMeta[];
	/**
	 * Extra help sections rendered after the flags, e.g. the accepted
	 * version formats. `lines` is static; `render` computes the lines when
	 * help is shown (dynamic content such as resolved version aliases). It
	 * must be synchronous and must not block on the network. When both are
	 * given, `lines` comes first.
	 */
	sections?: PluginHelpSection[];
	/**
	 * If true, c8ctl strips GLOBAL_FLAGS from argv and forwards everything
	 * else verbatim to the bare-function handler. Help and JSON help
	 * advertise the boundary explicitly.
	 *
	 * MUST NOT appear together with the `{ flags, handler }` command form;
	 * the load-time validator drops any command that declares both.
	 */
	passthrough?: boolean;
	/**
	 * Required when `passthrough` is true. Short text rendered in help that
	 * advertises the boundary, e.g. "Forwards args to `kubectl`".
	 */
	passthroughHint?: string;
	/**
	 * Optional documentation-only flag list rendered in help under
	 * passthrough commands. The host does not parse these declarations;
	 * the plugin or underlying tool handles the arguments.
	 */
	flagsHint?: string[];
}

interface LoadedPlugin {
	name: string;
	/** Plugin package version from its `package.json#version`. */
	version: string;
	commands: PluginCommands;
	metadata?: PluginMetadata;
	/** The plugin's declared `engines.c8ctl` range, when it declared one (#523). */
	hostRequirement?: string;
	/**
	 * True once `enforceHostRequirement` has disabled this plugin's commands
	 * because this c8ctl does not satisfy `hostRequirement` (#523). Read by
	 * `rejectDuplicateCommandNames`, which lets a disabled plugin lose a
	 * command-name collision to a working one.
	 */
	hostIncompatible?: boolean;
}

const loadedPlugins = new Map<string, LoadedPlugin>();

/**
 * How many warnings and errors loading the plugins printed (diagnostics help
 * shows), the loader's own and those a plugin prints through the logger
 * while it is imported.
 */
let loadWarnings = 0;

function warnPluginLoad(
	...args: Parameters<ReturnType<typeof getLogger>["warn"]>
): void {
	getLogger().warn(...args);
}

/** How many warnings loading the plugins has printed in this run. */
export function pluginLoadWarnings(): number {
	return loadWarnings;
}

/**
 * How many plugin loads or scans failed in this run. A failure is only
 * debug-logged, so it is not a warning, but the command list it leaves is
 * incomplete and must not be recorded in the plugin manifest (#1660).
 */
let loadFailures = 0;

export function pluginLoadFailures(): number {
	return loadFailures;
}

/**
 * Plugin commands described by the plugin manifest (#1660), used in place of
 * the loaded plugins when a run answers help or completion without
 * evaluating any plugin.
 */
let manifestCommands: readonly PluginCommandInfo[] | undefined;

/**
 * Describe the plugin commands from a manifest instead of loading the
 * plugins: help and completion list them, nothing can run them.
 */
export function usePluginManifest(
	commands: readonly PluginCommandInfo[] | undefined,
): void {
	manifestCommands = commands;
}

/** The manifest's commands, when the plugins are described, not loaded. */
function manifestOnly(): readonly PluginCommandInfo[] | undefined {
	return manifestCommands;
}

/**
 * Whether a loaded plugin opted out of the plugin command manifest
 * (`metadata.dynamicCommands: true`, #1671).
 */
function hasDynamicCommands(plugin: LoadedPlugin): boolean {
	return plugin.metadata?.dynamicCommands === true;
}

/** The loaded plugins that opted out of the plugin command manifest (#1671). */
export function getDynamicPluginNames(): string[] {
	return [...loadedPlugins.values()]
		.filter(hasDynamicCommands)
		.map((plugin) => plugin.name);
}

/**
 * Structured record of a load-time collision between two plugins,
 * surfaced by `c8ctl doctor plugin` (#363). Two flavours:
 *
 * - `command-name`: two plugins exported a command under the same name.
 *   Normally the earlier-loaded plugin's command stays in dispatch and the
 *   later plugin's was dropped, so `winner`/`loser` reflect load order. The
 *   exception is a `hostIncompatible` incumbent (#523), which loses the name
 *   to a working newcomer regardless of order.
 * - `plugin-name`: two plugins shared the same `package.json#name`.
 *   The entire later plugin was rejected (its module body was never
 *   imported); `command` is undefined for this kind.
 *
 * `winner` always names the plugin that ends up owning the command. When a
 * takeover supersedes an earlier decision, `rejectDuplicateCommandNames`
 * re-points the affected records rather than dropping them — the losers are
 * still losers, and erasing their records would hide a real collision.
 *
 * The doctor command is the only external consumer. Cleared by
 * `clearLoadedPlugins()` so test fixtures stay isolated.
 */
export interface PluginCollision {
	kind: "command-name" | "plugin-name";
	winner: string;
	loser: string;
	command?: string;
}

const pluginCollisions: PluginCollision[] = [];

/**
 * Structured record of a plugin whose declared `engines.c8ctl` this c8ctl does
 * not satisfy (#523), surfaced by `c8ctl doctor plugin`.
 *
 * The plugin stays loaded and keeps its place in help — what changed is that its
 * commands now refuse to run and print `message` instead (bar any a working
 * plugin has taken over). Removing it from help would trade one confusing
 * failure ("unknown command os") for another; leaving it visible means the
 * command that a user or an agent already knows about is the one that explains
 * itself.
 *
 * The loader only appends and the doctor command only reads;
 * `clearLoadedPlugins()` resets it so test fixtures stay isolated.
 */
export interface PluginIncompatibility {
	plugin: string;
	/** The plugin's own version, for "which release did this come from". */
	pluginVersion: string;
	/** The declared range, verbatim. */
	required: string;
	/** The c8ctl the requirement was evaluated against. */
	running: string;
	message: string;
}

const pluginIncompatibilities: PluginIncompatibility[] = [];

/**
 * Validate the passthrough/flags mutual-exclusion rule (#366). Removes
 * offending commands from the registered set so they cannot be invoked,
 * and emits a `logger.warn` naming the plugin and command so the
 * misconfiguration is visible at startup.
 *
 * The contract: a command MUST NOT declare `passthrough: true` AND use the
 * `{ flags, handler }` form. Pick one. A passthrough command without a
 * `passthroughHint` is also rejected (the hint is what makes the boundary
 * legible to users and agents).
 *
 * Mutates `plugin.commands` in place. Safe to call after each plugin is
 * loaded.
 */
function validatePassthroughCommands(plugin: LoadedPlugin): void {
	const meta = plugin.metadata?.commands ?? {};
	for (const commandName of Object.keys(plugin.commands)) {
		const commandMeta = meta[commandName];
		if (commandMeta?.passthrough === undefined) continue;

		// `passthrough: false` is equivalent to "not opted in" — silently
		// skip. Any other non-`true` value (e.g. the string "true", a
		// number) is a contract violation: dispatch and help both gate on
		// `=== true`, so a truthy non-true value would silently disagree
		// with them. Reject loudly at load time.
		if (commandMeta.passthrough === false) continue;
		if (commandMeta.passthrough !== true) {
			warnPluginLoad(
				`Plugin '${plugin.name}' command '${commandName}' has metadata.passthrough set to ` +
					`${JSON.stringify(commandMeta.passthrough)} but the contract requires the boolean ` +
					"literal `true` (or `false` / omitted to opt out). Dropping this command (#366).",
			);
			delete plugin.commands[commandName];
			continue;
		}

		const cmd = plugin.commands[commandName];
		const hasFlagsForm = typeof cmd !== "function";
		if (hasFlagsForm) {
			warnPluginLoad(
				`Plugin '${plugin.name}' command '${commandName}' declares both passthrough:true AND flags. ` +
					"Pick one \u2014 a passthrough command must use the bare-function handler form. " +
					"Dropping this command (#366).",
			);
			delete plugin.commands[commandName];
			continue;
		}
		if (
			typeof commandMeta.passthroughHint !== "string" ||
			commandMeta.passthroughHint.trim() === ""
		) {
			warnPluginLoad(
				`Plugin '${plugin.name}' command '${commandName}' declares passthrough:true ` +
					"but is missing a non-empty passthroughHint. The hint is required so help and " +
					"agents can advertise the boundary. Dropping this command (#366).",
			);
			delete plugin.commands[commandName];
			continue;
		}

		// `flagsHint` is documentation-only and consumed by the help
		// renderer, which assumes `string[]`. Validate the shape here so a
		// mis-typed value can't reach the renderer. The field is optional;
		// invalid shapes are stripped (not fatal) so the command itself
		// continues to work — only the doc affordance is lost.
		const flagsHint = commandMeta.flagsHint;
		if (flagsHint !== undefined) {
			const valid =
				Array.isArray(flagsHint) &&
				flagsHint.every((entry) => typeof entry === "string");
			if (!valid) {
				warnPluginLoad(
					`Plugin '${plugin.name}' command '${commandName}' declares metadata.flagsHint ` +
						"but it is not a string[]. Ignoring flagsHint (#366).",
				);
				delete commandMeta.flagsHint;
			}
		}
	}
}

/**
 * Names a plugin command may never take: built-in verbs, verb aliases, the
 * `help`/`menu` words and help topics. Built-ins always win — a plugin command
 * under one of these names would be unreachable (or would hijack a help page),
 * so it is neither registered nor advertised in help or completion.
 */
export function builtinCommandNames(): Set<string> {
	return new Set([
		...Object.keys(COMMAND_REGISTRY_BY_VERB),
		...Object.keys(VERB_ALIASES),
		"help",
		"menu",
		...helpTopicNames(),
	]);
}

/**
 * Drop plugin commands that collide with a built-in verb, alias or help topic,
 * warning once per dropped command (naming the plugin and the shadowed name).
 * Mutates `plugin.commands` in place.
 */
function rejectBuiltinShadowing(plugin: LoadedPlugin): void {
	const builtins = builtinCommandNames();
	for (const commandName of Object.keys(plugin.commands)) {
		if (!builtins.has(commandName)) continue;
		warnPluginLoad(
			`Plugin '${plugin.name}' command '${commandName}' collides with the built-in ` +
				`'${commandName}' command or help topic. Built-ins take precedence; ` +
				"the plugin command is not registered.",
		);
		delete plugin.commands[commandName];
	}
}

/**
 * Reject duplicate plugin command names at load time. If `plugin` declares
 * a command name that is already registered by an earlier-loaded plugin,
 * drop it from `plugin.commands` and emit `logger.warn` naming both
 * plugins so the conflict is visible at startup.
 *
 * **Conflict policy: first registration wins.** This is an explicit
 * choice (#366) and replaces the previous implicit "last-loaded wins"
 * behaviour produced by `Object.assign` over `loadedPlugins` in
 * insertion order. Plugins cannot override one another by registering
 * the same command name; if you want a different command, give it a
 * different name. Default plugins always load first, so user-installed
 * plugins cannot override default commands by name.
 *
 * **One exception (#523):** an incumbent whose declared `engines.c8ctl` this
 * c8ctl does not satisfy loses the name to a working newcomer — its command
 * could only ever throw. A default plugin can never be on the losing side of
 * this, since `enforceHostRequirement` runs for installed plugins only.
 *
 * This guarantees that the merged map returned by `getPluginCommands()`
 * has a single owning plugin per command name, which keeps dispatch and
 * `isPassthroughPluginCommand()` consistent: the help renderer and the
 * runtime always agree on which plugin handles a given verb.
 *
 * Mutates `plugin.commands` in place. Safe to call after each plugin is
 * loaded; relies on `loadedPlugins` already containing previously-loaded
 * plugins.
 */
function rejectDuplicateCommandNames(plugin: LoadedPlugin): void {
	const logger = getLogger();
	for (const commandName of Object.keys(plugin.commands)) {
		for (const existing of loadedPlugins.values()) {
			if (!Object.hasOwn(existing.commands, commandName)) continue;

			// One exception to first-registration-wins: an incumbent that cannot
			// run on this c8ctl (#523) yields to a newcomer that can. Otherwise
			// load order — lexicographic by package path — would decide that a
			// disabled `aaa-plugin` keeps the command name and a working
			// `zzz-plugin` loses it, leaving the user with a command that only
			// ever throws while a functioning implementation sits unreachable.
			// The incumbent keeps its plugin entry in help, but loses this command.
			if (existing.hostIncompatible && !plugin.hostIncompatible) {
				logger.debug(
					`Plugin '${plugin.name}' takes over command '${commandName}' from ` +
						`'${existing.name}', which is disabled on this c8ctl.`,
				);
				// Re-point, don't delete. Earlier records for this name are still
				// true about who *lost* it — a third plugin that lost to the
				// incumbent has genuinely lost the command — but their `winner` is
				// now stale. Dropping them would erase that plugin's collision from
				// `doctor plugin` entirely; leaving them unedited would credit a win
				// to a plugin that no longer owns the name.
				for (const record of pluginCollisions) {
					if (
						record.kind === "command-name" &&
						record.command === commandName &&
						record.winner === existing.name
					) {
						record.winner = plugin.name;
					}
				}
				pluginCollisions.push({
					kind: "command-name",
					winner: plugin.name,
					loser: existing.name,
					command: commandName,
				});
				// `continue`, not `break`: this function is what maintains "at most
				// one loaded plugin owns a given command name", so there is nothing
				// further to find for this name.
				delete existing.commands[commandName];
				continue;
			}

			warnPluginLoad(
				`Plugin '${plugin.name}' tried to register command '${commandName}' but it is ` +
					`already provided by plugin '${existing.name}'. The first registration wins; ` +
					`dropping the duplicate from '${plugin.name}'.`,
			);
			pluginCollisions.push({
				kind: "command-name",
				winner: existing.name,
				loser: plugin.name,
				command: commandName,
			});
			delete plugin.commands[commandName];
			break;
		}
	}
}

/**
 * Reject a plugin whose name collides with an already-loaded plugin.
 * This is a separate concern from the command-name collision policy
 * tracked under #363: that policy rejects two plugins exporting the
 * same command name, while this one rejects two plugins sharing the
 * same `package.json#name`. Both follow first-registration-wins.
 * Without this guard a user-installed package sharing a name with a
 * default plugin (or with another already-loaded plugin) would
 * silently overwrite the prior `loadedPlugins.set()` entry, bypassing
 * the command-name policy entirely.
 *
 * Returns `true` when the caller should skip the load; `false` when
 * the name is free.
 */
function isDuplicatePluginName(pluginName: string): boolean {
	if (loadedPlugins.has(pluginName)) {
		warnPluginLoad(
			`Plugin name '${pluginName}' is already loaded; refusing to load a second plugin ` +
				`with the same name. The first registration wins.`,
		);
		pluginCollisions.push({
			kind: "plugin-name",
			winner: pluginName,
			loser: pluginName,
		});
		return true;
	}
	return false;
}

/**
 * Enforce a plugin's declared `engines.c8ctl` (#523).
 *
 * On an unmet requirement, every command the plugin registered is replaced with
 * a handler that throws the explanation. The plugin stays in `loadedPlugins` and
 * therefore in help — see {@link PluginIncompatibility} for why disabling is
 * done this way round.
 *
 * Runs *before* the collision passes, which read `hostIncompatible` to let a
 * disabled incumbent lose a command name to a working newcomer. Takes the host
 * version as an argument so the behaviour is testable against versions other
 * than whatever this build happens to report.
 *
 * Mutates `plugin.commands` in place.
 */
function enforceHostRequirement(
	plugin: LoadedPlugin,
	hostVersion: string,
): void {
	const logger = getLogger();
	const verdict = checkHostCompat({
		pluginName: plugin.name,
		declaredRange: plugin.hostRequirement ?? null,
		hostVersion,
	});

	if (verdict.status === "unverifiable") {
		// Only an unreadable *range* warns: that is an authoring mistake, and the
		// plugin is silently not getting the guarantee it asked for. The other two
		// reasons are properties of the host — a source checkout, or a version
		// string this check cannot parse — and would name a blameless plugin on
		// every single invocation.
		const message = verdict.message ?? "";
		if (verdict.reason === "unreadable-range") warnPluginLoad(message);
		else logger.debug(message);
		return;
	}

	if (verdict.status !== "incompatible") return;

	const message = verdict.message ?? "";
	plugin.hostIncompatible = true;
	// Debug, not warn: unlike a dropped colliding command — which has no other
	// channel to announce itself — a disabled plugin explains itself the moment
	// one of its commands is used, and `doctor plugin` lists it on demand.
	// Warning on every unrelated invocation would be noise with no new signal.
	logger.debug(message);
	pluginIncompatibilities.push({
		plugin: plugin.name,
		pluginVersion: plugin.version,
		required: verdict.range ?? "",
		running: hostVersion,
		message,
	});

	// SilentError: the message is the whole diagnosis and is rendered as one
	// error line by the top-level handler. A plain Error would come back out as
	// "Unexpected error" plus a stack trace — the shape of failure this check
	// exists to replace.
	const refuse: PluginCommandHandler = async () => {
		throw new SilentError(message);
	};
	for (const commandName of Object.keys(plugin.commands)) {
		const command = plugin.commands[commandName];
		// Keep the `{ flags, handler }` shape intact: help rendering and flag
		// parsing both branch on it, and a command that loses its flags would
		// fail with a parse error instead of the explanation.
		plugin.commands[commandName] =
			typeof command === "function" ? refuse : { ...command, handler: refuse };
	}
}

/**
 * Compute the candidate `default-plugins` directories, relative to the
 * directory containing this loader module.
 *
 * The loader sits one directory below the project/dist root:
 *   - Development: `src/framework/plugins/plugin-loader.ts`
 *       → `../../default-plugins`  = `<repo>/default-plugins`
 *   - Production:  `dist/framework/plugin-loader.js`
 *       → `../default-plugins`     = `<repo>/dist/default-plugins`
 *
 * Both candidates are returned (production first); the first one that
 * exists on disk wins. Keeping this pure and exported lets the unit
 * suite — which always runs from the TS sources (dev layout) — still
 * guard the production-layout resolution that real `dist/` runs depend
 * on.
 */
export function defaultPluginsCandidateDirs(loaderDir: string): string[] {
	return [
		// Production: dist/framework/plugins -> dist/default-plugins
		join(loaderDir, "..", "..", "default-plugins"),
		// Development: src/framework/plugins -> <repo>/default-plugins
		join(loaderDir, "..", "..", "..", "default-plugins"),
	];
}

/** The `default-plugins` directory c8ctl loads its built-in plugins from. */
export function findDefaultPluginsDir(): string | null {
	const loaderDir = dirname(fileURLToPath(import.meta.url));
	for (const path of defaultPluginsCandidateDirs(loaderDir)) {
		if (existsSync(path)) return path;
	}
	return null;
}

/**
 * Load default plugins bundled with c8ctl
 */
async function loadDefaultPlugins(only?: ReadonlySet<string>): Promise<void> {
	const logger = getLogger();

	try {
		const defaultPluginsDir = findDefaultPluginsDir();

		if (!defaultPluginsDir) {
			logger.debug("No default-plugins directory found");
			return;
		}

		// Sort to make load order deterministic across filesystems/OSes.
		// The first-registration-wins duplicate-name policy in
		// `rejectDuplicateCommandNames` relies on this — without a stable
		// sort, "who wins" would depend on `readdirSync()` order, which
		// varies across platforms and filesystems.
		const pluginDirs = readdirSync(defaultPluginsDir).sort();
		logger.debug(`Found ${pluginDirs.length} default plugin(s)`);

		for (const pluginDir of pluginDirs) {
			const pluginPath = join(defaultPluginsDir, pluginDir);
			const packageJsonPath = join(pluginPath, "package.json");

			if (!existsSync(packageJsonPath)) {
				logger.debug(`No package.json in default plugin: ${pluginDir}`);
				continue;
			}

			try {
				// Check for c8ctl-plugin file
				const pluginFileJs = join(pluginPath, "c8ctl-plugin.js");
				const pluginFileTs = join(pluginPath, "c8ctl-plugin.ts");

				if (!existsSync(pluginFileJs) && !existsSync(pluginFileTs)) {
					logger.debug(`No c8ctl-plugin.js/ts in default plugin: ${pluginDir}`);
					continue;
				}

				// Read package.json
				const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
				const pluginName = packageJson.name || `default-${pluginDir}`;
				const pluginVersion =
					typeof packageJson.version === "string" &&
					packageJson.version.length > 0
						? packageJson.version
						: "0.0.0";

				// Check for duplicate plugin name BEFORE the dynamic import
				// so a duplicate-name plugin's module code never runs (the
				// import has top-level side effects we don't want to execute
				// only to throw the result away).
				if (only && !only.has(pluginName)) continue;
				if (isDuplicatePluginName(pluginName)) {
					continue;
				}

				const pluginFile = existsSync(pluginFileJs)
					? pluginFileJs
					: pluginFileTs;

				// Use file:// protocol and add timestamp to bust cache
				const pluginUrl = `file://${pluginFile}?t=${Date.now()}`;
				logger.debug(`Loading default plugin from: ${pluginUrl}`);
				const plugin = await import(pluginUrl);

				if (plugin.commands && typeof plugin.commands === "object") {
					const loaded: LoadedPlugin = {
						name: pluginName,
						version: pluginVersion,
						commands: { ...plugin.commands },
						metadata: plugin.metadata || {},
					};
					validatePassthroughCommands(loaded);
					rejectBuiltinShadowing(loaded);
					rejectDuplicateCommandNames(loaded);
					loadedPlugins.set(pluginName, loaded);
					const commandNames = Object.keys(loaded.commands);
					logger.debug(
						`Successfully loaded default plugin: ${pluginName} with ${commandNames.length} commands:`,
						commandNames,
					);
				}
			} catch (error) {
				loadFailures++;
				logger.debug(`Failed to load default plugin ${pluginDir}:`, error);
			}
		}
	} catch (error) {
		loadFailures++;
		logger.debug("Error loading default plugins:", error);
	}
}

/**
 * Load all installed plugins from global plugins directory
 *
 * `hostVersion` defaults to the running c8ctl and exists so the `engines.c8ctl`
 * enforcement (#523) can be exercised against other versions: a source checkout
 * reports the unpublished development version, which by design skips the check.
 */
export async function loadInstalledPlugins(
	options: {
		hostVersion?: string;
		/**
		 * Load only the plugins with these names (the ones that opted out of
		 * the manifest, #1671); the others stay described by the manifest.
		 * Without it every plugin loads and the manifest is no longer used.
		 */
		only?: ReadonlySet<string>;
	} = {},
): Promise<void> {
	if (!options.only) manifestCommands = undefined;
	const before = getLogger().diagnostics;
	try {
		await loadAllPlugins(options);
	} finally {
		loadWarnings += getLogger().diagnostics - before;
	}
}

async function loadAllPlugins({
	hostVersion = c8ctl.version,
	only,
}: {
	hostVersion?: string;
	only?: ReadonlySet<string>;
}): Promise<void> {
	const logger = getLogger();

	// Expose the runtime to plugins via globalThis.
	// C8ctl implements C8ctlPluginRuntime directly — no monkey-patching needed.
	globalThis.c8ctl = c8ctl;

	// Load default plugins first
	await loadDefaultPlugins(only);

	// Then load user-installed plugins
	// Read-only: do not create the plugins directory just to look into it, so
	// startup works when the data directory cannot be created.
	const pluginsDir = getPluginsDir();
	const nodeModulesPath = join(pluginsDir, "node_modules");

	if (!existsSync(nodeModulesPath)) {
		logger.debug("Global plugins node_modules directory not found");
		return;
	}

	try {
		// Sort to make load order deterministic across filesystems/OSes.
		// The first-registration-wins duplicate-name policy in
		// `rejectDuplicateCommandNames` relies on this — without a stable
		// sort, "who wins" would depend on `readdirSync()` order, which
		// varies across platforms and filesystems.
		const entries = readdirSync(nodeModulesPath).sort();
		logger.debug(`Scanning ${entries.length} entries in node_modules`);

		const packagesToScan: string[] = [];

		// Collect regular packages and scoped packages
		for (const entry of entries) {
			if (entry.startsWith(".")) {
				continue;
			}

			if (entry.startsWith("@")) {
				// Scoped package - scan subdirectories (sorted for determinism).
				const scopePath = join(nodeModulesPath, entry);
				try {
					const scopedPackages = readdirSync(scopePath).sort();
					for (const scopedPkg of scopedPackages) {
						if (!scopedPkg.startsWith(".")) {
							packagesToScan.push(join(entry, scopedPkg));
						}
					}
				} catch (error) {
					loadFailures++;
					logger.debug(
						`Failed to scan scoped package directory ${entry}:`,
						error,
					);
				}
			} else {
				// Regular package
				packagesToScan.push(entry);
			}
		}

		// Final defensive sort: `@scope/pkg` paths interleave with bare
		// `pkg` paths in the order we appended them, but for
		// duplicate-name resolution we want a single, stable lexicographic
		// order over the full set.
		packagesToScan.sort();

		logger.debug(
			`Found ${packagesToScan.length} packages to scan:`,
			packagesToScan,
		);

		for (const packageName of packagesToScan) {
			const packagePath = join(nodeModulesPath, packageName);
			const packageJsonPath = join(packagePath, "package.json");

			if (!existsSync(packageJsonPath)) {
				logger.debug(`No package.json for ${packageName}`);
				continue;
			}

			try {
				if (!isC8ctlPluginPackage(packagePath)) {
					logger.debug(
						`Package ${packageName} is not a c8ctl plugin (needs a c8ctl-plugin.js manifest, or a c8ctl-plugin.ts outside node_modules, and the c8ctl or c8ctl-plugin keyword)`,
					);
					continue;
				}

				const pluginFileJs = join(packagePath, "c8ctl-plugin.js");
				const pluginFileTs = join(packagePath, "c8ctl-plugin.ts");
				const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));

				logger.debug(`Found c8ctl plugin candidate: ${packageName}`);

				const pluginFile = existsSync(pluginFileJs)
					? pluginFileJs
					: pluginFileTs;

				// Use the package.json#name (not the filesystem directory
				// entry) as the canonical plugin name / loadedPlugins key.
				// Under npm aliases (e.g. `npm i my-alias@npm:real-plugin`),
				// the install directory is `my-alias` but the package name is
				// `real-plugin`. Keying by directory would miss real
				// duplicate-name collisions and surface the wrong name in
				// duplicate warnings. `packageName` is kept for filesystem /
				// logging purposes only.
				const pluginName =
					typeof packageJson.name === "string" && packageJson.name.length > 0
						? packageJson.name
						: packageName;
				const pluginVersion =
					typeof packageJson.version === "string" &&
					packageJson.version.length > 0
						? packageJson.version
						: "0.0.0";

				// Check for duplicate plugin name BEFORE the dynamic import
				// so a duplicate-name plugin's module code never runs (the
				// import has top-level side effects we don't want to execute
				// only to throw the result away).
				if (only && !only.has(pluginName)) continue;
				if (isDuplicatePluginName(pluginName)) {
					continue;
				}

				// Use file:// protocol and add timestamp to bust cache
				const pluginUrl = `file://${pluginFile}?t=${Date.now()}`;
				logger.debug(`Loading plugin from: ${redactText(pluginUrl)}`);
				const plugin = await import(pluginUrl);

				if (plugin.commands && typeof plugin.commands === "object") {
					const hostRequirement = readHostRequirement(packageJson);
					const loaded: LoadedPlugin = {
						name: pluginName,
						version: pluginVersion,
						commands: { ...plugin.commands },
						metadata: plugin.metadata || {},
						...(hostRequirement === null ? {} : { hostRequirement }),
					};
					validatePassthroughCommands(loaded);
					rejectBuiltinShadowing(loaded);
					// Before the collision pass, which needs to know whether either
					// side of a command-name clash is disabled. Installed plugins
					// only: a default plugin ships inside the c8ctl package, so its
					// host is itself and there is no version skew for
					// `engines.c8ctl` (#523) to catch.
					enforceHostRequirement(loaded, hostVersion);
					rejectDuplicateCommandNames(loaded);
					loadedPlugins.set(pluginName, loaded);
					const commandNames = Object.keys(loaded.commands);
					logger.debug(
						`Successfully loaded plugin: ${pluginName} (dir: ${packageName}) with ${commandNames.length} commands:`,
						commandNames,
					);
				}
			} catch (error) {
				loadFailures++;
				logger.debug(`Failed to load plugin ${packageName}:`, error);
			}
		}
		logger.debug(`Total plugins loaded: ${loadedPlugins.size}`);
	} catch (error) {
		loadFailures++;
		logger.debug("Error scanning for plugins:", error);
	}
}

/**
 * Get all loaded plugin commands
 */
export function getPluginCommands(): PluginCommands {
	const allCommands: PluginCommands = Object.create(null);

	for (const plugin of loadedPlugins.values()) {
		Object.assign(allCommands, plugin.commands);
	}

	return allCommands;
}

/**
 * Execute a plugin command if it exists.
 *
 * `ctx` is the typed host context introduced in #377. When provided it
 * is passed as the third handler argument; legacy two-argument
 * handlers ignore it. When omitted the call site is treating the
 * plugin as a fire-and-forget passthrough/help-render shim and
 * intentionally does not construct a client.
 */
export async function executePluginCommand(
	commandName: string,
	args: string[],
	flags?: Record<string, unknown>,
	ctx?: PluginCtx,
): Promise<boolean> {
	const commands = getPluginCommands();
	const cmd = Object.hasOwn(commands, commandName)
		? commands[commandName]
		: undefined;

	if (cmd) {
		if (typeof cmd === "function") {
			if (ctx !== undefined) {
				await cmd(args, flags, ctx);
			} else if (flags !== undefined) {
				await cmd(args, flags);
			} else {
				await cmd(args);
			}
		} else {
			await cmd.handler(args, flags, ctx);
		}
		return true;
	}

	return false;
}

/**
 * Look up the loaded version of a plugin by command name. Returns
 * `undefined` if no plugin owns the command. Used by `--version` on a
 * plugin verb to print the plugin's package version (#377).
 */
export function getPluginVersionForCommand(
	commandName: string,
): { pluginName: string; version: string } | undefined {
	for (const plugin of loadedPlugins.values()) {
		if (Object.hasOwn(plugin.commands, commandName)) {
			return { pluginName: plugin.name, version: plugin.version };
		}
	}
	return undefined;
}

/**
 * Check if a command is provided by a plugin
 */
export function isPluginCommand(commandName: string): boolean {
	const described = manifestOnly();
	if (described?.some((c) => c.commandName === commandName)) return true;
	const commands = getPluginCommands();
	return Object.hasOwn(commands, commandName);
}

/**
 * Get list of all plugin command names
 */
export function getPluginCommandNames(): string[] {
	const described = manifestOnly();
	const loaded = Object.keys(getPluginCommands());
	if (!described) return loaded;
	const names = described.map((c) => c.commandName);
	return [...names, ...loaded.filter((name) => !names.includes(name))];
}

/**
 * Get plugin information for help display
 */
export interface PluginCommandInfo {
	commandName: string;
	pluginName: string;
	/** Plugin package version (`package.json#version`). */
	pluginVersion: string;
	description?: string;
	helpDescription?: string;
	examples?: { command: string; description: string }[];
	/** Subcommands for help and shell completion (e.g. cluster → start, stop, status). */
	subcommands?: PluginSubcommandMeta[];
	/** Custom help sections. */
	sections?: PluginHelpSection[];
	/** True when the command opted into the #366 passthrough contract. */
	passthrough?: boolean;
	/** Required when passthrough is true — short text that names the boundary. */
	passthroughHint?: string;
	/** Optional documentation-only flag list rendered under passthrough help. */
	flagsHint?: string[];
	/** Typed flag declarations for flag-aware (non-passthrough) commands. */
	flags?: Record<string, FlagDef>;
}

/** A plugin flag declaration that collides with a c8ctl global flag. */
export interface PluginFlagCollision {
	plugin: string;
	command: string;
	/** The declared flag name. */
	flag: string;
	/** `name`: the long flag is reserved and never delivered. `short`: only the `-x` alias is dropped. */
	kind: "name" | "short";
	/** The colliding short alias, for `kind: "short"`. */
	short?: string;
}

/**
 * Plugin flag declarations that collide with a global flag, across every
 * loaded `{ flags, handler }` command. Author-facing: surfaced by
 * `c8ctl doctor plugin`, not on every invocation.
 */
export function getPluginFlagCollisions(): PluginFlagCollision[] {
	const out: PluginFlagCollision[] = [];
	for (const plugin of loadedPlugins.values()) {
		for (const [command, cmd] of Object.entries(plugin.commands)) {
			if (typeof cmd === "function") continue;
			const analysis = analyzePluginFlags(cmd.flags);
			for (const flag of analysis.reservedNames) {
				out.push({ plugin: plugin.name, command, flag, kind: "name" });
			}
			for (const { name, short } of analysis.reservedShorts) {
				out.push({
					plugin: plugin.name,
					command,
					flag: name,
					kind: "short",
					short,
				});
			}
		}
	}
	return out;
}

export function getPluginCommandsInfo(
	options: { cacheableOnly?: boolean } = {},
): PluginCommandInfo[] {
	const described = manifestOnly();
	const infos: PluginCommandInfo[] = described
		? described.map((c) => ({ ...c }))
		: [];
	const seen = new Set(infos.map((c) => c.commandName));

	for (const plugin of loadedPlugins.values()) {
		// A plugin that opted out of the manifest is never recorded in it.
		if (options.cacheableOnly && hasDynamicCommands(plugin)) continue;
		for (const commandName of Object.keys(plugin.commands)) {
			if (seen.has(commandName)) continue;
			const meta = plugin.metadata?.commands?.[commandName];
			const cmd = plugin.commands[commandName];
			const flags = typeof cmd !== "function" ? cmd.flags : undefined;
			infos.push({
				commandName,
				pluginName: plugin.name,
				pluginVersion: plugin.version,
				description: meta?.description,
				helpDescription: meta?.helpDescription,
				examples: meta?.examples,
				subcommands: meta?.subcommands,
				sections: meta?.sections,
				passthrough: meta?.passthrough === true ? true : undefined,
				passthroughHint: meta?.passthroughHint,
				flagsHint: meta?.flagsHint,
				// Only the flags a user can actually pass: a flag named like a
				// global is consumed by the host and must not be advertised.
				flags: flags ? analyzePluginFlags(flags).usable : undefined,
			});
		}
	}

	return infos;
}

/**
 * True if the named command is a registered passthrough plugin command
 * (#366). Used by the dispatcher to gate the strip-and-forward path.
 */
export function isPassthroughPluginCommand(commandName: string): boolean {
	for (const plugin of loadedPlugins.values()) {
		if (!Object.hasOwn(plugin.commands, commandName)) continue;
		const meta = plugin.metadata?.commands?.[commandName];
		if (meta?.passthrough === true) return true;
	}
	return false;
}

/**
 * True if the named command belongs to a plugin disabled by its declared
 * `engines.c8ctl` (#523).
 *
 * The dispatcher uses this to skip flag validation for such a command: its
 * handler exists only to report which c8ctl the plugin needs, and rejecting the
 * invocation for a missing required flag first would replace that explanation
 * with an instruction the user cannot usefully follow.
 */
export function isHostIncompatiblePluginCommand(commandName: string): boolean {
	for (const plugin of loadedPlugins.values()) {
		if (!Object.hasOwn(plugin.commands, commandName)) continue;
		if (plugin.hostIncompatible === true) return true;
	}
	return false;
}

/**
 * Clear all loaded plugins (useful for testing and after uninstall)
 */
export function clearLoadedPlugins(): void {
	loadedPlugins.clear();
	manifestCommands = undefined;
	pluginCollisions.length = 0;
	pluginIncompatibilities.length = 0;
}

/**
 * Snapshot of plugin collisions detected at load time (#363). Returns
 * a deep defensive copy of frozen records so callers cannot mutate
 * the loader's bookkeeping (neither the array nor the entries).
 * Order reflects the order in which the loader observed the
 * collisions.
 */
export function getPluginCollisions(): readonly Readonly<PluginCollision>[] {
	return Object.freeze(pluginCollisions.map((c) => Object.freeze({ ...c })));
}

/**
 * Snapshot of plugins whose declared `engines.c8ctl` this c8ctl does not
 * satisfy (#523). Same defensive-copy contract as
 * {@link getPluginCollisions}; order reflects load order.
 */
export function getPluginIncompatibilities(): readonly Readonly<PluginIncompatibility>[] {
	return Object.freeze(
		pluginIncompatibilities.map((i) => Object.freeze({ ...i })),
	);
}

/**
 * Snapshot of currently loaded plugins (#363). Returns the canonical
 * `package.json#name` of each plugin together with the command names
 * it actually registered (after duplicate-name rejection). Used by
 * `c8ctl doctor plugin` to render an authoritative view of what was
 * loaded vs. what was dropped.
 */
export interface LoadedPluginSummary {
	name: string;
	commands: string[];
	/** Declared `engines.c8ctl` range, when the plugin declared one (#523). */
	requires?: string;
}

export function getLoadedPluginSummaries(): LoadedPluginSummary[] {
	const summaries: LoadedPluginSummary[] = [];
	for (const plugin of loadedPlugins.values()) {
		summaries.push({
			name: plugin.name,
			commands: Object.keys(plugin.commands),
			...(plugin.hostRequirement === undefined
				? {}
				: { requires: plugin.hostRequirement }),
		});
	}
	return summaries;
}
