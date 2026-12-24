/**
 * c8ctl - Camunda 8 CLI
 * The command line, loaded by the entry point (`src/index.ts`) once it has
 * enabled the compile cache (#1494).
 */

import { COMMAND_DISPATCH, completeQueryCommand } from "./command-dispatch.ts";
import { runExtensionCommand } from "./commands/extension.ts";
import {
	c8ctl,
	createClient,
	DataDirWriteError,
	dataDirErrorMessage,
	describeUnsupportedNode,
	getLogger,
	getModelerDataDir,
	getUserDataDir,
	loadClusterSdk,
	loadSessionState,
	printSessionNotice,
	printUpdateNotification,
	resolveTenantId,
	SilentError,
	type SortOrder,
	startUpdateCheck,
} from "./core/index.ts";
import {
	analyzePluginFlags,
	COMMAND_REGISTRY,
	type CommandContext,
	clearLoadedPlugins,
	commandRegistryEntries,
	createDryRun,
	describeMisplacedFlags,
	detectUnknownFlags,
	executePluginCommand,
	extensionFlags,
	type FlagDef,
	findInstalledExtension,
	GLOBAL_FLAGS,
	getCommandDef,
	getPluginCommands,
	getPluginVersionForCommand,
	globalOptions,
	isFlagShapedProfileValue,
	isHostIncompatiblePluginCommand,
	isKnownResource,
	isPassthroughPluginCommand,
	loadInstalledExtensions,
	loadInstalledPlugins,
	type ParsedValues,
	type PluginCtx,
	parseFlags,
	parseVerbArgs,
	pluginFingerprint,
	confirm as promptConfirm,
	isInteractive as promptIsInteractive,
	multiSelect as promptMultiSelect,
	select as promptSelect,
	readFreshPluginManifest,
	refreshCompletionsIfStale,
	rejectUnsupportedDateFilter,
	resourceFlagBucket,
	savePluginManifest,
	showCommandHelp,
	showHelp,
	showVerbResources,
	showVersion,
	splitGlobals,
	staleCompletionShells,
	stripBlockedFlagTokens,
	stripGlobalFlags,
	swallowedOptionLikeValues,
	typedReservedFlags,
	undeclaredFlags,
	usePluginManifest,
	validateFlags,
} from "./framework/index.ts";
import { npm } from "./utils/index.ts";

/**
 * Type guard: extract a string value from parseArgs values, or undefined.
 * parseArgs with strict:false returns values typed as string | boolean | (string|boolean)[] | undefined.
 * This narrows to string | undefined safely, without type assertions.
 */
function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Type guard: extract a boolean value from parseArgs values, or undefined.
 */
function bool(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

/**
 * Parse --version flag value into a number, or undefined if not set.
 * Anything but a plain (optionally negative) integer, such as "1.5" or "2abc",
 * yields NaN instead of a silently truncated version. "-1" is kept because it
 * is the API's latest-version selector.
 */
function parseVersionFlag(values: Record<string, unknown>): number | undefined {
	const raw = values.version;
	if (raw === undefined || raw === false) return undefined;
	// A bare `--version` (true) or `--version=` ("") is NaN, not "not given",
	// so readers reject it instead of acting on all versions.
	return typeof raw === "string" && /^-?\d+$/.test(raw)
		? Number(raw)
		: Number.NaN;
}

/**
 * Resolve process definition ID from --id, --processDefinitionId, or --bpmnProcessId flag
 */
export function resolveProcessDefinitionId(
	values: Record<string, unknown>,
): string | undefined {
	return (
		str(values.id) ||
		str(values.processDefinitionId) ||
		str(values.bpmnProcessId)
	);
}

/**
 * Warn about flags a user typed on a plugin verb that the plugin never
 * declared. The host drops them before the handler runs, so without this they
 * would vanish silently. A warning, not an error (matching built-in verbs).
 */
function warnUndeclaredPluginFlags({
	logger,
	verb,
	names,
	declared,
}: {
	logger: ReturnType<typeof getLogger>;
	verb: string;
	names: string[];
	declared: string[];
}): void {
	if (names.length === 0) return;
	const list = names.join(", ");
	const declaredText =
		declared.length > 0
			? `declared flags: ${declared.map((f) => `--${f}`).join(", ")}`
			: "this command declares no flags";
	logger.warn(
		`Unknown flag${names.length === 1 ? "" : "s"} ${list} for '${verb}'; ${declaredText}. ` +
			`${names.length === 1 ? "It" : "They"} will be ignored.`,
	);
}

/**
 * Warn about unrecognized flags for a verb × resource combination.
 */
function warnUnknownFlags(
	logger: ReturnType<typeof getLogger>,
	unknownFlags: string[],
	verb: string,
	resource: string,
): void {
	if (unknownFlags.length === 0) return;
	const flagList = unknownFlags.map((f) => `--${f}`).join(", ");
	const command = resource ? `${verb} ${resource}` : verb;
	logger.warn(
		`Flag(s) ${flagList} not recognized for '${command}'. They will be ignored. Run "c8ctl help ${verb}" for valid options.`,
	);
}

/** Verbs that require a resource argument — derived from COMMAND_REGISTRY (includes aliases). */
const VERB_REQUIRES_RESOURCE = new Set(
	commandRegistryEntries()
		.filter(([, def]) => def.requiresResource)
		.flatMap(([verb, def]) => [verb, ...(def.aliases ?? [])]),
);

/**
 * Apply GLOBAL_FLAGS to the process-wide runtime: per-invocation output mode,
 * `--fields`, `--dry-run` and `--verbose`. Idempotent — `main()`
 * calls it once for the flags before the verb and again with the merged set
 * once the flags after the verb have been parsed.
 */
function applyGlobalFlags(values: ParsedValues): void {
	// Apply per-invocation output mode override (#356).
	// Precedence: --json flag > C8CTL_OUTPUT_MODE env var > persisted session.
	// Setting `c8ctl.outputMode` directly is in-memory only; saveSessionState
	// uses the separately-tracked persistedOutputMode from config.ts so this
	// override never leaks back to disk.
	if (values.json === true) {
		c8ctl.outputMode = "json";
	} else if (process.env.C8CTL_OUTPUT_MODE === "json") {
		c8ctl.outputMode = "json";
	} else if (process.env.C8CTL_OUTPUT_MODE === "text") {
		c8ctl.outputMode = "text";
	}
	// Any other C8CTL_OUTPUT_MODE value (including unset, empty, or
	// "yaml"/typo) falls through to the persisted mode loaded above.

	// Resolve --fields flag (agent feature: filter output keys)
	if (values.fields && typeof values.fields === "string") {
		c8ctl.fields = values.fields
			.split(",")
			.map((f) => f.trim())
			.filter(Boolean);
	}

	// Resolve --dry-run flag (agent feature: emit API request without executing)
	if (values["dry-run"]) {
		c8ctl.dryRun = true;
	}

	// Resolve --verbose flag (enable SDK trace logging and surface raw errors)
	if (values.verbose) {
		c8ctl.verbose = true;
	}

	// Resolve --quiet flag (hide informational and success messages).
	// Recomputed on every call, not only set: the early globals-only pass
	// can misread a plugin flag's attached value (`-lq` is `-l q`) as `-q`,
	// and the final, command-aware pass must be able to correct that.
	c8ctl.quiet = values.quiet === true;
}

/**
 * The context of a command handler. Config access is lazy: createClient()
 * and resolveTenantId() are deferred until first access, so commands that
 * never touch ctx.client or ctx.tenantId (e.g. session/profile management)
 * skip config resolution.
 */
function commandContext({
	values,
	logger,
	resource,
	args,
	sortOrder = "asc",
	limit,
}: {
	values: ParsedValues;
	logger: ReturnType<typeof getLogger>;
	resource: string;
	args: string[];
	sortOrder?: SortOrder;
	limit?: number;
}): CommandContext {
	const profile = str(values.profile);
	let _client: ReturnType<typeof createClient> | undefined;
	let _tenantId: string | undefined;
	let _tenantResolved = false;
	return {
		get client() {
			if (!_client) _client = createClient(profile);
			return _client;
		},
		logger,
		get tenantId() {
			if (!_tenantResolved) {
				_tenantId = resolveTenantId(profile);
				_tenantResolved = true;
			}
			return _tenantId;
		},
		resource,
		positionals: args,
		sortOrder,
		sortBy: str(values.sortBy),
		limit,
		all: bool(values.all),
		between: str(values.between),
		dateField: str(values.dateField),
		version: parseVersionFlag(values),
		isDryRun: c8ctl.dryRun ?? false,
		dryRun: createDryRun(c8ctl.dryRun ?? false),
		verbose: c8ctl.verbose ?? false,
		quiet: c8ctl.quiet ?? false,
		profile,
		yes: bool(values.yes) === true,
	};
}

/**
 * For a plugin verb, a `--profile` whose value is the next token and has a
 * flag's shape (`--x`, or a lone short `-x`) counts as given without a
 * value, whether or not the plugin declares that flag. Any long-option
 * name counts (`--_label`, `--1x`), as does a lone non-digit short (`-_`);
 * only `-<digit>` stays a value. Both the import-time
 * pass (which cannot know the plugin's flags) and the final parse apply this
 * one rule, so they always select the same profile. A profile with such a
 * name is still selectable as `--profile=<name>`.
 */
function withFlagShapedProfileAsMissing(
	parsed: ReturnType<typeof parseFlags>,
	rest: readonly string[],
): ParsedValues {
	const last = parsed.tokens.findLast(
		(t) => t.kind === "option" && t.name === "profile",
	);
	if (
		last?.kind === "option" &&
		!last.inlineValue &&
		typeof last.value === "string" &&
		last.value === rest[last.index + 1] &&
		isFlagShapedProfileValue(last.value)
	) {
		return { ...parsed.values, profile: true };
	}
	return parsed.values;
}

/**
 * The `--profile` value the final parser will select, read before any
 * plugin is loaded. Uses the same parser and merge as stage 2 (pre-verb
 * globals, overridden by post-verb values), so edge inputs agree with the
 * final parse: `--profile -5` selects the profile `-5`, and a valueless
 * `--profile` (trailing, or followed by a flag) leaves the profile unset.
 *
 * A built-in verb's flag table is known here, so its tail is parsed exactly
 * as stage 2 parses it. A plugin verb's flags are not known until the plugin
 * is loaded, and the final parse gives `--profile --label p1` the value
 * `true` once it knows the plugin's `--label`. So for a verb that is not
 * built in, a `--profile` whose value is the next token and has the shape the
 * final parse treats as a flag (`--label`, or a lone short `-l`) counts as
 * given without a value, declared or not; the final parse applies the same
 * rule (`withFlagShapedProfileAsMissing`). Other dash-prefixed values (`-5`,
 * `-dev`) stay values in both passes.
 */
function earlyProfileFlag(
	globals: Record<string, unknown>,
	verb: string | undefined,
	rest: readonly string[],
): string | undefined {
	let postVerb: ParsedValues;
	if (verb !== undefined && getCommandDef(verb)) {
		postVerb = parseVerbArgs({ rawVerb: verb, rest }).values;
	} else {
		postVerb = withFlagShapedProfileAsMissing(
			parseFlags({ args: rest, options: globalOptions() }),
			rest,
		);
	}
	const profile = Object.hasOwn(postVerb, "profile")
		? postVerb.profile
		: globals.profile;
	return typeof profile === "string" ? profile : undefined;
}

/**
 * Built-in verbs whose commands never consult plugins: a plugin cannot
 * claim a built-in verb, and these commands neither list nor manage
 * plugins. `list` is here for its cluster resources; `list plugin` is
 * caught by the resource check in `needsPlugins`. Everything else (help,
 * completion, the plugin and extension verbs, `catalog`, `which`, …) loads
 * plugins as before.
 */
const PLUGIN_FREE_VERBS = new Set([
	"list",
	"search",
	"get",
	"create",
	"delete",
	"cancel",
	"suspend",
	"resume",
	"migrate",
	"modify",
	"await",
	"fail",
	"update",
	"activate",
	"resolve",
	"publish",
	"correlate",
	"set",
	"deploy",
	"run",
	"assign",
	"unassign",
	"watch",
	"w",
	"open",
	"use",
	"output",
	"cluster-api",
	"hub",
	"console",
]);

/**
 * Whether a token asks for help: `--help`, `--help=…`, or a single-dash
 * short flag (alone or bundled, e.g. `-h`, `-vh`, `-hv`, or with a numeric
 * value such as `-h2` or `-n5h`) containing `h`. Over-matching only loads
 * plugins needlessly, which is merely slower.
 */
function isHelpShaped(token: string): boolean {
	if (token === "--help" || token.startsWith("--help=")) return true;
	return /^-[A-Za-z0-9]*h[A-Za-z0-9]*$/.test(token);
}

/**
 * Whether any token before the option terminator asks for help, wherever it
 * sits: before the verb (`c8ctl -h deploy`), after it, or bundled (`-vh`).
 * Help output carries plugin load diagnostics, so help always loads plugins.
 */
function asksForHelp(argv: string[]): boolean {
	for (const token of argv) {
		if (token === "--") return false;
		if (isHelpShaped(token)) return true;
	}
	return false;
}

/**
 * Whether this invocation needs the installed plugins loaded (#1627).
 * Plugins are skipped only for a plugin-free built-in verb that is not asked
 * for help, does not name the plugin resource, and when no installed
 * completion script is about to be regenerated (it lists plugin commands).
 */
function needsPlugins(
	verb: string | undefined,
	rest: string[],
	isDryRun: boolean,
): boolean {
	if (verb === undefined || !PLUGIN_FREE_VERBS.has(verb)) return true;
	let afterTerminator = false;
	for (const token of rest) {
		if (token === "--") {
			afterTerminator = true;
			continue;
		}
		if (!afterTerminator && isHelpShaped(token)) return true;
		// The resource may follow the option terminator
		// (`list -- plugin`); loading plugins needlessly is only slower.
		if (token === "plugin" || token === "plugins") return true;
	}
	if (isDryRun) return false;
	// `cluster-api refresh` / `hub refresh` regenerate installed completion
	// scripts after changing the catalog, so the scripts must list plugins.
	if ((verb === "cluster-api" || verb === "hub") && rest.includes("refresh"))
		return true;
	return staleCompletionShells().length > 0;
}

/** The options `c8ctl help` parses: the globals and `--output`. */
function rootHelpOptions() {
	return {
		...globalOptions(),
		output: {
			type: COMMAND_REGISTRY.help.flags.output.type,
			multiple: true,
		},
	};
}

const HELP_VERBS: ReadonlySet<string> = new Set([
	"help",
	"menu",
	"--help",
	"-h",
]);
const COMPLETION_SHELLS: ReadonlySet<string> = new Set(["bash", "zsh", "fish"]);

/**
 * Whether the invocation only lists commands: the root help (`c8ctl`,
 * `c8ctl help`, with its output flags but no topic) or a shell's completion
 * script (`c8ctl completion bash|zsh|fish`). These read the plugins'
 * commands but run none, so the plugin manifest can stand in for loading
 * the plugins (#1660).
 */
function listsCommandsOnly(stage1: ReturnType<typeof splitGlobals>): boolean {
	const { verb, rest } = stage1;
	if (verb === undefined) return true;
	if (HELP_VERBS.has(verb)) {
		if (rest.includes("--")) return false;
		const parsed = parseFlags({ args: rest, options: rootHelpOptions() });
		return parsed.positionals.length === 0;
	}
	if (verb === "completion") {
		return rest.length === 1 && COMPLETION_SHELLS.has(rest[0].toLowerCase());
	}
	return false;
}

/**
 * Main CLI handler
 */
async function main() {
	// Load session state from disk at startup
	loadSessionState();

	// Fire-and-forget: check for CLI updates in the background
	startUpdateCheck(c8ctl.version);

	// Stage 1: parse GLOBAL_FLAGS from the front of argv and stop at
	// the verb. Everything after the verb stays raw for stage 2, which parses
	// it against that command's own flag table.
	const argv = process.argv.slice(2);
	const stage1 = splitGlobals(argv);

	// Global flags given before the verb take effect now so plugin loading
	// (which logs) sees the right output mode; flags after the verb are
	// applied again below once stage 2 has parsed them.
	applyGlobalFlags(stage1.globals);

	// The boolean output globals may also follow the verb
	// (`c8ctl list pi --json`), and plugin loading renders diagnostics in the
	// output mode, so honour them now too. Only booleans: a global flag is
	// never a plugin flag, and they cannot be mistaken for a flag's value.
	// String globals (`--fields`, `--profile`) wait for the command's own
	// flag table, below. Merge over the pre-verb globals so an absent
	// post-verb flag cannot let C8CTL_OUTPUT_MODE undo a pre-verb `--json`.
	{
		const {
			json,
			verbose,
			quiet,
			"dry-run": dryRun,
		} = parseFlags({
			args: stage1.rest,
			options: globalOptions(),
		}).values;
		applyGlobalFlags({
			...stage1.globals,
			...(json !== undefined && { json }),
			...(verbose !== undefined && { verbose }),
			...(quiet !== undefined && { quiet }),
			...(dryRun !== undefined && { "dry-run": dryRun }),
		});
	}

	// Inject dependencies into the runtime (breaks circular imports)
	// `npm` is the cross-platform runner from utils/. Assigning it here is also
	// the compile-time check that it still satisfies the `NpmRunner` contract
	// core/ declares structurally (core/ may not import utils/).
	c8ctl.init({
		createClient,
		resolveTenantId,
		getLogger,
		getUserDataDir,
		getModelerDataDir,
		npm,
	});

	const unsupportedNode = describeUnsupportedNode();
	if (unsupportedNode) getLogger().warn(unsupportedNode);
	printSessionNotice();

	// Bind this invocation's --profile before plugin modules are evaluated,
	// so runtime createClient()/resolveTenantId() calls made at import time
	// already follow it. Re-bound below from the command's parsed flags.
	c8ctl.invocationProfile = earlyProfileFlag(
		stage1.globals,
		stage1.verb,
		stage1.rest,
	);

	// A global --version before the verb is the CLI version. After the verb
	// it is command-scoped (definition-version filter on built-ins, plugin
	// version on plugin verbs) and is parsed by stage 2 below.
	// Any value counts: lenient parsing yields a string for `--version=3`.
	// Answered before plugins and extensions load: it needs neither, and
	// loading them is a large share of start-up. Misplaced flags
	// still go through the plugin-aware error below.
	if (stage1.globals.version !== undefined && stage1.misplaced.length === 0) {
		showVersion();
		return;
	}

	// `c8ctl help` and `c8ctl completion <shell>` only list the plugin
	// commands: answer them from the plugin manifest when it matches the
	// installed plugins, without evaluating any plugin or the SDK (#1660).
	const describedPlugins =
		stage1.misplaced.length === 0 && listsCommandsOnly(stage1)
			? readFreshPluginManifest()
			: undefined;

	// Every path below may create a client (plugins at import time too):
	// load the SDK's client factory now so `createClient` stays synchronous.
	// A plugin that opted out of the manifest (#1671) still loads, and may
	// create a client while it does.
	if (!describedPlugins || describedPlugins.dynamicPlugins.length > 0)
		await loadClusterSdk();

	// Load installed plugins, then the runtime extensions (from their cache;
	// a built-in or plugin command always wins over an extension name).
	// Plugins are loaded on demand: a built-in command that never consults
	// them skips loading them, a large share of start-up (#1627).
	// Extensions load first: the completion stamp the staleness check in
	// `needsPlugins` compares includes the installed extensions, and loading
	// them only reads their cache (name collisions are checked lazily).
	loadInstalledExtensions({
		onProgress: (event) => {
			if (event.type === "warning")
				getLogger(c8ctl.outputMode).warn(event.message);
		},
	});
	if (describedPlugins) {
		usePluginManifest(describedPlugins.commands);
		if (describedPlugins.dynamicPlugins.length > 0) {
			await loadInstalledPlugins({
				only: new Set(describedPlugins.dynamicPlugins),
			});
			// A dynamic plugin now exporting a command the manifest records
			// would bypass the collision policy, which needs every plugin in
			// load order: fall back to a full load (#1671).
			const cached = new Set(
				describedPlugins.commands.map((c) => c.commandName),
			);
			if (Object.keys(getPluginCommands()).some((n) => cached.has(n))) {
				clearLoadedPlugins();
				await loadInstalledPlugins();
			}
		}
	} else if (
		asksForHelp(argv) ||
		needsPlugins(stage1.verb, stage1.rest, c8ctl.dryRun ?? false)
	) {
		const fingerprint = pluginFingerprint();
		await loadInstalledPlugins();
		savePluginManifest(fingerprint);
	}

	// Only global flags may precede the command. A command-specific flag
	// there would also make stage 1 mistake the flag's value for the verb
	// ("Unknown command: 5"), so name the real problem instead.
	if (stage1.misplaced.length > 0) {
		const pluginFlags: Record<string, Record<string, FlagDef>> = {};
		for (const [name, cmd] of Object.entries(getPluginCommands())) {
			if (typeof cmd !== "function") pluginFlags[name] = cmd.flags;
		}
		getLogger(c8ctl.outputMode).error(
			describeMisplacedFlags({
				argv: process.argv.slice(2),
				misplaced: stage1.misplaced,
				pluginFlags,
			}),
		);
		process.exit(1);
	}

	const rawVerb = stage1.verb;

	if (!rawVerb) {
		showHelp();
		return;
	}

	// `c8ctl <extension> <resource> <verb> …`: an installed runtime extension.
	// Its flags are `--body` and its query parameters, beside the globals.
	const extension = findInstalledExtension(rawVerb);
	if (extension) {
		// Same flag-shaped --profile rule as the import-time pass, so both
		// select the same profile.
		const extParsed = parseFlags({
			args: stage1.rest,
			options: analyzePluginFlags(extensionFlags(extension)).options,
		});
		const { positionals } = extParsed;
		const extValues = withFlagShapedProfileAsMissing(extParsed, stage1.rest);
		// Null-prototype, so a flag named like an inherited property
		// (`toString`, `constructor`) is read only when given.
		const values: ParsedValues = Object.assign(
			Object.create(null),
			stage1.globals,
			extValues,
		);
		values.version = extValues.version;
		// A value-less --body or query flag fails here, before any request.
		validateFlags(values, extensionFlags(extension));
		applyGlobalFlags(values);
		const logger = getLogger(c8ctl.outputMode);
		// Lenient parsing keeps undeclared flags; the request ignores them, so
		// say so instead of silently sending e.g. an unfiltered search.
		const declared = extensionFlags(extension);
		warnUnknownFlags(
			logger,
			Object.keys(extValues).filter(
				(f) => !Object.hasOwn(declared, f) && !Object.hasOwn(GLOBAL_FLAGS, f),
			),
			rawVerb,
			positionals.slice(0, 2).join(" "),
		);
		refreshCompletionsIfStale(c8ctl.dryRun ?? false);
		await runExtensionCommand(
			extension,
			commandContext({ values, logger, resource: "", args: positionals }),
			positionals,
			values,
		);
		return;
	}

	// Stage 2: parse everything after the verb against
	// GLOBAL_FLAGS ∪ effectiveFlags(verb, resource). Globals stay accepted
	// after the verb (lenient variant).
	const parsed = parseVerbArgs({ rawVerb, rest: stage1.rest });
	const { resource, args } = parsed;
	// A plugin verb that declares flags owns its own flag table: parse the
	// tail against it so a string global (`--profile`) cannot swallow the
	// plugin's flag that follows it (`--profile --flag1 x`).
	let postVerbValues = parsed.values;
	const declaringPlugin = Object.hasOwn(getPluginCommands(), parsed.verb)
		? getPluginCommands()[parsed.verb]
		: undefined;
	if (
		!getCommandDef(parsed.verb) &&
		declaringPlugin !== undefined &&
		typeof declaringPlugin !== "function" &&
		!isPassthroughPluginCommand(parsed.verb)
	) {
		postVerbValues = withFlagShapedProfileAsMissing(
			parseFlags({
				args: stage1.rest,
				options: analyzePluginFlags(declaringPlugin.flags).options,
			}),
			stage1.rest,
		);
	} else if (!getCommandDef(parsed.verb)) {
		postVerbValues = withFlagShapedProfileAsMissing(
			parseFlags({ args: stage1.rest, options: globalOptions() }),
			stage1.rest,
		);
	}
	const values: ParsedValues = Object.assign(
		Object.create(null),
		stage1.globals,
		postVerbValues,
	);
	// `--version` before the verb was handled above; only the post-verb
	// (string) meaning reaches handlers.
	values.version = postVerbValues.version;
	applyGlobalFlags(values);

	// Initialize logger with current output mode from c8ctl runtime
	const logger = getLogger(c8ctl.outputMode);

	// Auto-refresh installed completions if CLI version changed
	refreshCompletionsIfStale(c8ctl.dryRun ?? false);

	// Handle help command
	if (
		rawVerb === "help" ||
		rawVerb === "menu" ||
		rawVerb === "--help" ||
		rawVerb === "-h"
	) {
		// `c8ctl help --output json|text`: honour `--output` as a
		// per-invocation output-mode override for help, like `--json`, instead
		// of treating its value as the command to describe. Reparse with the
		// global options so values of global string flags (`--profile demo`)
		// stay attached to their flag and never become the help topic.
		const helpOptions = rootHelpOptions();
		let helpParsed = parseFlags({ args: stage1.rest, options: helpOptions });
		// `c8ctl help <extension> …` parses like `c8ctl <extension> … --help`:
		// with the extension's own options, so `--operator` (and its value
		// flags) mean the same in both help forms.
		const helpExtension =
			helpParsed.positionals[0] !== undefined
				? findInstalledExtension(helpParsed.positionals[0])
				: undefined;
		if (helpExtension) {
			helpParsed = parseFlags({
				args: stage1.rest,
				options: {
					...analyzePluginFlags(extensionFlags(helpExtension)).options,
					...helpOptions,
				},
			});
			// Re-apply the post-verb globals from the extension-aware parse:
			// the generic parse can take an extension switch as a string
			// global's value (`--fields --operator`).
			// Restore the pre-verb globals first, so a valid `--fields` given
			// before `help` survives a valueless post-verb `--fields`, as in
			// `<extension> --help`.
			c8ctl.fields = undefined;
			applyGlobalFlags(Object.assign(Object.create(null), stage1.globals));
			applyGlobalFlags(
				Object.assign(Object.create(null), stage1.globals, helpParsed.values),
			);
		}
		const rawOutput = helpParsed.values.output;
		const outputs = Array.isArray(rawOutput) ? rawOutput : [];
		if (outputs.length > 1) {
			logger.error("--output may only be given once.");
			process.exit(1);
		}
		if (outputs.length === 1) {
			const mode = outputs[0];
			if (mode !== "json" && mode !== "text") {
				logger.error(
					`Invalid --output value: ${typeof mode === "string" ? mode : "(none)"}. Use "json" or "text".`,
				);
				process.exit(1);
			}
			if (values.json !== true) c8ctl.outputMode = mode;
		}
		const [helpResource, ...helpWords] = helpParsed.positionals;
		// Check if user wants help for a specific command (and resource:
		// `c8ctl help search pi`, or `c8ctl help pi search`)
		if (helpResource) {
			await showCommandHelp(helpResource, helpWords, {
				topic: true,
				...(helpExtension &&
					helpParsed.values.operator === true && { operator: true }),
			});
		} else {
			showHelp();
		}
		return;
	}

	// Resolve verb aliases to canonical verb name (e.g. "w" → "watch",
	// "rm" → "remove" or "unload" depending on the resource argument).
	// Stage 2 already resolved it so the dispatch key uses the canonical verb
	// (not the raw alias) and `c8ctl rm plugin --help` shows unload help
	// (not remove help).
	const verb = parsed.verb;

	// Sort order and --limit only apply to built-in commands; a plugin verb
	// owns its own flag namespace.
	const isPluginVerb =
		Object.hasOwn(getPluginCommands(), verb) && !getCommandDef(verb);

	// Resolve sort order from --asc / --desc flags (default: asc)
	const sortOrder: SortOrder = values.desc ? "desc" : "asc";
	if (!isPluginVerb && values.asc && values.desc) {
		logger.error("Cannot specify both --asc and --desc. Use one or the other.");
		process.exit(1);
	}

	// Resolve --limit flag (max items to fetch)
	const limitStr = isPluginVerb ? undefined : str(values.limit);
	const limit = limitStr ? parseInt(limitStr, 10) : undefined;
	if (limit !== undefined && (Number.isNaN(limit) || limit < 1)) {
		logger.error("--limit must be a positive integer.");
		process.exit(1);
	}

	// `c8ctl <verb> [<resource>] [args] --help` — uniformly route to the help
	// renderer. Placed AFTER the `help`/`menu` reserved-verb handler and
	// BEFORE plugin pre-parse so that every verb (built-in or plugin,
	// resourceless or resource-required) honours --help. Closes the
	// class-scoped contract gap pinned by tests/unit/two-stage-parser-contract.test.ts
	// (#373) where verbs whose missing-resource guard never fired (deploy,
	// run, doctor, output, version, …) silently dispatched to the handler.
	if (values.help) {
		await showCommandHelp(verb, resource ? [resource, ...args] : []);
		return;
	}

	// Check if this is a plugin command — only for verbs not claimed by a built-in.
	// Placed after help/menu handling so those reserved verbs can never be shadowed.
	if (isPluginVerb) {
		const cmd = getPluginCommands()[verb];
		const cmdFlagDefs = typeof cmd !== "function" ? cmd.flags : undefined;

		// Plugin --version (#377): when a plugin verb is invoked with
		// --version, print the plugin's package version and identifying
		// name, not c8ctl's. Routed before any other plugin dispatch so
		// the handler is never called.
		if (values.version) {
			const info = getPluginVersionForCommand(verb);
			if (info) {
				if (logger.mode === "json") {
					logger.json({
						kind: "plugin-version",
						verb,
						pluginName: info.pluginName,
						version: info.version,
					});
				} else {
					logger.info(`${info.pluginName} ${info.version}`, {
						essential: true,
					});
				}
				return;
			}
		}

		// Construct the plugin host context (#377). Lazy `client` getter
		// mirrors the built-in CommandContext pattern so plugins that
		// never touch a Camunda client (e.g. local-only utilities) do
		// not trigger credential resolution by virtue of receiving ctx.
		// Leave undefined when no flag/session profile is set so
		// resolveClusterConfig() can fall through to CAMUNDA_* env vars,
		// matching the behaviour of built-in commands.
		const pluginProfile = str(values.profile) ?? c8ctl.activeProfile;
		// The runtime's argument-less createClient()/resolveTenantId() must
		// honour this invocation's --profile like ctx.client does.
		c8ctl.invocationProfile = str(values.profile);
		let _pluginClient: ReturnType<typeof createClient> | undefined;
		const pluginCtx: PluginCtx = {
			profile: pluginProfile,
			dryRun: c8ctl.dryRun === true,
			verbose: c8ctl.verbose === true,
			quiet: c8ctl.quiet === true,
			outputMode: c8ctl.outputMode,
			yes: bool(values.yes) === true,
			fields: c8ctl.fields,
			logger,
			showHelp: () => showCommandHelp(verb),
			prompt: {
				select: promptSelect,
				multiSelect: promptMultiSelect,
				confirm: promptConfirm,
				isInteractive: promptIsInteractive,
			},
			get client() {
				if (!_pluginClient) _pluginClient = createClient(pluginProfile);
				return _pluginClient;
			},
		};

		// Passthrough plugin contract (#366): strip GLOBAL_FLAGS from the
		// raw argv following the verb token and forward the rest verbatim.
		// GLOBAL_FLAGS already affect the c8ctl runtime via their regular
		// handling earlier in main(); the plugin must not see them again.
		// Validation at load time guarantees passthrough commands are the
		// bare-function form and never carry a `flags` declaration.
		if (isPassthroughPluginCommand(verb)) {
			// Stage 1 already located the verb token (skipping leading
			// GLOBAL_FLAGS, so a verb name that is also the value of a string
			// global like `--profile <verb>` is never mistaken for the verb);
			// `rest` is everything after it, verbatim.
			const forwarded = stripGlobalFlags(stage1.rest);
			await executePluginCommand(verb, forwarded, undefined, pluginCtx);
			return;
		}

		if (cmdFlagDefs) {
			// Plugin flag scoping (#373): a plugin verb's effective flag
			// namespace is `GLOBAL_FLAGS ∪ plugin.flags`. Use ONLY the
			// global flags as the conflict source — never the union of
			// every built-in verb's flags. Otherwise a plugin can't declare
			// a flag like `--limit` (which lives in SEARCH_FLAGS, valid
			// only on `search`/`get`) without being silently blocked, even
			// though `--limit` is irrelevant to the plugin's verb.
			//
			// Globals are still treated as a hard conflict because the
			// host strips them from argv before the plugin parser sees
			// them, so a plugin's same-named flag would never receive a
			// value (#364).
			const analysis = analyzePluginFlags(cmdFlagDefs);
			const blockedFlags = new Set(analysis.reservedNames);
			for (const name of analysis.reservedNames) {
				// A required plugin flag whose name collides with a global
				// flag is unsatisfiable: the token is always consumed as the
				// global before the plugin parser sees it, so the required
				// check downstream would always fire with the misleading
				// "--<name> is required" message even when the user did pass
				// a value. The command can never succeed, so fail fast
				// with a single actionable error on every invocation.
				if (cmdFlagDefs[name].required === true) {
					logger.error(
						`Plugin flag --${name} is declared required but conflicts with a global c8ctl flag of the same name; ` +
							`it can never be satisfied. The plugin must rename this flag.`,
					);
					process.exit(1);
				}
			}
			// A collision only matters to a user who typed the flag, so warn
			// then — not on every invocation. The plugin author sees every
			// collision up front in `c8ctl doctor plugin`.
			for (const flag of typedReservedFlags({
				argv: stage1.rest,
				analysis,
			})) {
				logger.warn(
					`${flag} is reserved by c8ctl and is not passed to '${verb}' as a plugin flag. ` +
						`Its value is available to the plugin through the context argument (ctx) where c8ctl exposes it.`,
				);
			}
			const builtinOptions = globalOptions();
			const mergedOptions = analysis.options;
			// Strip blocked-flag tokens from argv before re-parse. Blocked
			// names exclusively collide with GLOBAL_FLAGS (post-#373), but
			// `mergedOptions` carries the global type for those names, so
			// parseArgs alone would consume only the value of *string*
			// globals — leaving the value of a *boolean* global behind to
			// drift into positionals when the plugin typed the same name
			// as string. The helper consults both type tables and strips
			// the following non-flag token when either side is string.
			// Stage 2 for a plugin verb: re-parse the raw tokens after the verb
			// against `GLOBAL_FLAGS ∪ plugin.flags`.
			const filteredArgv = stripBlockedFlagTokens({
				argv: stage1.rest,
				blocked: blockedFlags,
				reservedShorts: analysis.reservedShorts,
				pluginFlagDefs: cmdFlagDefs,
				globalFlagDefs: builtinOptions,
			});
			const pluginParsed = parseFlags({
				args: filteredArgv,
				options: mergedOptions,
			});
			// A mistyped flag can hide as the value of a string global
			// (`--fields --harnes=cursor`); repeated or pre-verb occurrences
			// overwrite each other in the parsed values, so detect them from
			// the raw tokens instead. The global-options scan must stop at the
			// verb — post-verb tokens belong to the plugin-aware parse, which
			// knows the plugin's own flags. These stay out of
			// unrecognizedFlags: the handler still receives them as values,
			// and for most plugins dash-prefixed values are legitimate.
			const preVerbArgv = argv.slice(0, argv.length - stage1.rest.length - 1);
			pluginCtx.suspiciousFlagValues = [
				...new Set([
					...swallowedOptionLikeValues({
						args: filteredArgv,
						options: mergedOptions,
						tokens: pluginParsed.tokens,
					}),
					...swallowedOptionLikeValues({
						args: preVerbArgv,
						options: builtinOptions,
						tokens: parseFlags({ args: preVerbArgv, options: builtinOptions })
							.tokens,
					}),
				]),
			];
			const unrecognizedPluginFlags = undeclaredFlags({
				tokens: pluginParsed.tokens,
				options: mergedOptions,
			});
			warnUndeclaredPluginFlags({
				logger,
				verb,
				names: unrecognizedPluginFlags,
				declared: Object.keys(analysis.usable),
			});
			pluginCtx.unrecognizedFlags = unrecognizedPluginFlags;
			const extractedFlags: Record<string, unknown> = {};
			for (const [flagName, def] of Object.entries(cmdFlagDefs)) {
				if (blockedFlags.has(flagName)) continue;
				const raw = pluginParsed.values[flagName];
				// multiple:true flags collect all values into an array — preserve
				// the array so the plugin handler receives every supplied value.
				// Non-multiple string flags may still arrive as an array when
				// parseArgs sees the same flag name declared as multiple elsewhere;
				// take the last value (last-write-wins) in that case.
				const value =
					def.type === "string" && Array.isArray(raw) && !def.multiple
						? (raw.findLast((v) => typeof v === "string") ?? undefined)
						: raw;
				if (value !== undefined) {
					extractedFlags[flagName] = value;
				}
				// A disabled plugin (#523) is exempt: its handler exists only to
				// explain which c8ctl it needs, and "--label is required" would
				// send the user off to satisfy a flag for a command that cannot
				// run whatever they pass.
				if (
					def.required === true &&
					value === undefined &&
					!isHostIncompatiblePluginCommand(verb)
				) {
					logger.error(`--${flagName} is required`);
					process.exit(1);
				}
			}
			await executePluginCommand(
				verb,
				pluginParsed.positionals,
				extractedFlags,
				pluginCtx,
			);
		} else {
			const bareGlobalOptions = globalOptions();
			const preVerbArgv = argv.slice(0, argv.length - stage1.rest.length - 1);
			pluginCtx.suspiciousFlagValues = [
				...new Set([
					...swallowedOptionLikeValues({
						args: stage1.rest,
						options: bareGlobalOptions,
						tokens: parsed.tokens,
					}),
					...swallowedOptionLikeValues({
						args: preVerbArgv,
						options: bareGlobalOptions,
						tokens: parseFlags({
							args: preVerbArgv,
							options: bareGlobalOptions,
						}).tokens,
					}),
				]),
			];
			const unrecognizedPluginFlags = undeclaredFlags({
				tokens: parsed.tokens,
				options: bareGlobalOptions,
			});
			warnUndeclaredPluginFlags({
				logger,
				verb,
				names: unrecognizedPluginFlags,
				declared: [],
			});
			pluginCtx.unrecognizedFlags = unrecognizedPluginFlags;
			await executePluginCommand(
				verb,
				resource ? [resource, ...args] : args,
				undefined,
				pluginCtx,
			);
		}
		return;
	}

	// Normalize resource
	const normalizedResource = parsed.normalizedResource;

	// Resource validation guard — single chokepoint for all verbs that require a resource.
	// Derived from COMMAND_REGISTRY.requiresResource.
	// help/completion are dispatched before this point.
	// If --help is passed, show verb help instead of the resource error.
	// `c8ctl complete --line '…'` / `--tokens …` with no resource is the
	// completion query (#1194), not `complete ut|job <key>`.
	const isCompletionQuery =
		verb === "complete" &&
		!resource &&
		(values.line !== undefined || values.tokens !== undefined);
	// `search --text=<text>` is the cross-resource search (#1674): its text
	// takes the resource's place.
	const isTextSearch =
		verb === "search" && !resource && typeof values.text === "string";
	if (
		!resource &&
		VERB_REQUIRES_RESOURCE.has(verb) &&
		!isCompletionQuery &&
		!isTextSearch
	) {
		if (values.help) {
			showVerbResources(verb);
			return;
		}
		// JSON mode: stdout carries only JSON, so the failure is a
		// `{"status":"error",…}` line on stderr instead of the text usage.
		if (logger.mode === "json") {
			const def =
				getCommandDef(verb) ??
				commandRegistryEntries().find(([, d]) =>
					d.aliases?.includes(verb),
				)?.[1];
			const available = (def?.resources ?? []).join(", ");
			logger.error(
				available
					? `Missing resource for '${verb}'. Available resources: ${available}`
					: `Missing argument for '${verb}'. Run 'c8ctl help ${verb}' for usage.`,
				undefined,
				{ code: "invalid-input" },
			);
			process.exit(1);
		}
		showVerbResources(verb);
		process.exit(1);
	}
	if (isCompletionQuery) {
		await completeQueryCommand.execute(
			commandContext({ values, logger, resource: "", args, sortOrder, limit }),
			values,
			args,
		);
		return;
	}

	// Flag validation — run all registered validators before dispatch.
	// Validators throw on invalid input; validateFlags catches and exits.
	// Also enforces `required: true` on the effective flag set (#308).
	const commandDef = getCommandDef(verb);
	if (commandDef) {
		const effectiveFlags =
			commandDef.resourceFlags?.[normalizedResource] ??
			(isKnownResource(commandDef, normalizedResource)
				? undefined
				: resourceFlagBucket(commandDef, normalizedResource)) ??
			commandDef.flags;
		validateFlags(values, effectiveFlags);
		rejectUnsupportedDateFilter(verb, normalizedResource, values);
	}

	// Unknown flag detection — warn about flags not recognised for this verb × resource.
	// Derived from COMMAND_REGISTRY; resource-scoped for search/list.
	const unknownFlags = detectUnknownFlags(verb, normalizedResource, values);
	warnUnknownFlags(logger, unknownFlags, verb, resource);

	// ── Registry-driven dispatch ───────────────────────────────────────────
	// For verbs with enumerated resources (e.g. `list process-instance`),
	// the dispatch key includes the normalised resource.
	// For verbs without enumerated resources (e.g. `deploy`, `run`, `watch`),
	// the resource slot holds the first positional argument (a file path, etc.)
	// and the dispatch key uses an empty resource suffix.
	const hasEnumeratedResources =
		commandDef !== undefined &&
		commandDef.resources !== undefined &&
		commandDef.resources.length > 0;
	const useResourceKey =
		VERB_REQUIRES_RESOURCE.has(verb) && hasEnumeratedResources;
	const dispatchKey = useResourceKey
		? `${verb}:${normalizedResource}`
		: `${verb}:`;
	// For verbs with enumerated resources, fall back to "verb:" when the
	// specific resource key isn't found (lets the handler validate/reject).
	const specificHandler = COMMAND_DISPATCH.get(dispatchKey);
	const loadHandler =
		specificHandler ??
		(useResourceKey ? COMMAND_DISPATCH.get(`${verb}:`) : undefined);
	// The free-text fallback (`search <text>`, #1674) gets the positional
	// as typed: a global alias (`msg` → `message`) is not a search resource,
	// so it must not rewrite the user's text.
	const freeTextFallback =
		specificHandler === undefined &&
		useResourceKey &&
		commandDef !== undefined &&
		Object.hasOwn(commandDef.resourceFlags ?? {}, "") &&
		!isKnownResource(commandDef, normalizedResource);
	if (loadHandler) {
		const handler = await loadHandler();
		const ctx = commandContext({
			values,
			logger,
			resource:
				useResourceKey && !freeTextFallback
					? normalizedResource
					: resource || "",
			args,
			sortOrder,
			limit,
		});
		await handler.execute(ctx, values, args);
		return;
	}

	// Unknown command (plugin check was already done above)
	logger.error(`Unknown command: ${verb}${resource ? ` ${resource}` : ""}`);
	logger.info('Run "c8 help" for usage information', {
		essential: true,
		stream: "stderr",
	});
	process.exit(1);
}

/** Run the CLI: parse `process.argv`, dispatch, and render any failure. */
export function runCli(): void {
	main()
		.then(() => printUpdateNotification())
		.catch((error) => {
			if (c8ctl.verbose) {
				throw error;
			}
			// A SilentError carries a message that is already the complete,
			// user-facing diagnosis (see core/errors.ts). Render it as one
			// error line — "Unexpected error" plus a stack would bury it.
			if (error instanceof DataDirWriteError) {
				getLogger(c8ctl.outputMode).error(
					dataDirErrorMessage(error),
					undefined,
					{
						code: error.code,
					},
				);
				process.exit(1);
			}
			if (error instanceof SilentError) {
				getLogger(c8ctl.outputMode).error(error.message);
				process.exit(1);
			}
			console.error("Unexpected error:", error);
			process.exit(1);
		});
}
