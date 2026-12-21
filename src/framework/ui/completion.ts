/**
 * Shell completion commands — derived from COMMAND_REGISTRY + plugins.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { join } from "node:path";
import { c8ctl, getLogger, getUserDataDir } from "../../core/index.ts";
import { clusterApiCatalog, hubApiCatalog } from "../../utils/index.ts";
import {
	COMMAND_REGISTRY,
	type CommandDef,
	type FlagDef,
	GLOBAL_FLAGS,
	getCommandDef,
	RESOURCE_ALIASES,
	resolveVerbAlias,
} from "../command-registry.ts";
import {
	extensionCatalog,
	extensionCompletionFlags,
	extensionsStamp,
	installedExtensions,
	reservedExtensionNames,
} from "../extensions.ts";
import {
	getPluginCommandsInfo,
	type PluginCommandInfo,
} from "../plugins/plugin-loader.ts";
import { resolveCommandWords } from "./help-levels.ts";
import { HELP_TOPICS } from "./help-topics.ts";

// ─── Typed helpers (same pattern as help.ts) ─────────────────────────────────

/**
 * Typed entries for COMMAND_REGISTRY, plus one entry per installed runtime
 * extension (its namespace, generated like `hub`) — avoids per-loop casts.
 */
function registryEntries(): [string, CommandDef][] {
	const reserved = new Set(reservedExtensionNames());
	const extensions: [string, CommandDef][] = installedExtensions()
		.filter((e) => !reserved.has(e.manifest.name))
		.map((e) => {
			const catalog = extensionCatalog(e);
			return [
				e.manifest.name,
				{
					description: `Extension: ${e.manifest.spec}`,
					mutating: true,
					requiresResource: false,
					resources: catalog.resources(),
					resourceWords: catalog.operationWords(),
					flags: extensionCompletionFlags(e),
				},
			];
		});
	return [...Object.entries(COMMAND_REGISTRY), ...extensions];
}

/**
 * The completion version header: the CLI version, plus a hash of the
 * installed extensions and refreshed API catalogs, so adding, updating or
 * removing one refreshes installed completions.
 */
export function completionStamp(): string {
	const catalogs = [clusterApiCatalog, hubApiCatalog]
		.map((catalog) => {
			const origin = catalog.origin();
			return origin.kind === "refreshed"
				? `${catalog.namespace}@${origin.manifest.specHash}`
				: "";
		})
		.filter((s) => s !== "");
	const stamp = [extensionsStamp(), ...catalogs]
		.filter((s) => s !== "")
		.join(",");
	if (stamp === "") return c8ctl.version;
	const hash = createHash("sha256").update(stamp).digest("hex").slice(0, 12);
	return `${c8ctl.version}+ext.${hash}`;
}

/** Typed entries for a flag record — avoids per-loop casts. */
function flagEntries(flags: Record<string, FlagDef>): [string, FlagDef][] {
	return Object.entries(flags);
}

/** Flat flag list for a plugin command (name merged into each flag def). */
function pluginFlagList(
	cmd: PluginCommandInfo,
): (FlagDef & { name: string })[] {
	return flagEntries(cmd.flags ?? {}).map(([name, def]) => ({ name, ...def }));
}

/** Plugin commands that dispatch; a built-in verb or alias shadows a same-named plugin. */
function reachablePluginCmds(cmds: PluginCommandInfo[]): PluginCommandInfo[] {
	return cmds.filter((cmd) => !getCommandDef(cmd.commandName));
}

// ─── Derived completion data ─────────────────────────────────────────────────

/** Reverse map: canonical resource → all names that resolve to it (including itself). */
function buildCanonicalToAliases(): Map<string, string[]> {
	const map = new Map<string, string[]>();

	// Seed with every known canonical name from the registry
	for (const [, def] of registryEntries()) {
		for (const r of def.resources) {
			const canonical = RESOURCE_ALIASES[r] ?? r;
			if (!map.has(canonical)) {
				map.set(canonical, [canonical]);
			}
		}
	}

	// Add every alias
	for (const [alias, canonical] of Object.entries(RESOURCE_ALIASES)) {
		if (!map.has(canonical)) {
			map.set(canonical, [canonical]);
		}
		const arr = map.get(canonical) ?? [];
		if (!arr.includes(alias)) {
			arr.push(alias);
		}
	}

	return map;
}

/** All accepted forms for a verb's resources (canonical + all aliases). */
function resourceFormsForVerb(
	def: CommandDef,
	canonicalToAliases: Map<string, string[]>,
): string[] {
	const seen = new Set<string>();
	for (const r of def.resources) {
		const canonical = RESOURCE_ALIASES[r] ?? r;
		for (const form of canonicalToAliases.get(canonical) ?? [canonical]) {
			seen.add(form);
		}
	}
	return [...seen];
}

interface VerbInfo {
	verb: string;
	description: string;
	resources: string[];
	/** Verb aliases (e.g. "rm" → remove). */
	aliases: string[];
	/** File-path argument instead of resources (deploy/run/watch). */
	fileComplete: boolean;
	/**
	 * True for plugin commands that opted into the #366 passthrough
	 * contract. The completion generators use this to (a) treat the
	 * verb like a fileComplete verb at the resource position and (b)
	 * restrict flag completion to GLOBAL_FLAGS, since c8ctl cannot
	 * know what flags the wrapped external tool accepts.
	 */
	passthrough: boolean;
	/** Words offered after a resource word, by resource. */
	resourceWords: Readonly<Record<string, readonly string[]>>;
}

function deriveVerbInfos(pluginCommandsInfo: PluginCommandInfo[]): VerbInfo[] {
	const canonicalToAliases = buildCanonicalToAliases();
	const infos: VerbInfo[] = [];

	for (const [verb, def] of registryEntries()) {
		// Skip mcp-proxy — not a user-facing verb
		if (verb === "mcp-proxy") continue;

		const resources = resourceFormsForVerb(def, canonicalToAliases);
		const fileComplete =
			!def.requiresResource &&
			def.resources.length === 0 &&
			["deploy", "run", "watch"].includes(verb);

		infos.push({
			verb,
			description: def.description,
			resources,
			aliases: def.aliases ?? [],
			fileComplete,
			passthrough: false,
			resourceWords: def.resourceWords ?? {},
		});
	}

	// Plugin-provided verbs (e.g. cluster)
	for (const cmd of reachablePluginCmds(pluginCommandsInfo)) {
		infos.push({
			verb: cmd.commandName,
			description: cmd.description ?? "",
			resources: (cmd.subcommands ?? []).flatMap((s) => [
				s.name,
				...(s.aliases ?? []),
			]),
			aliases: [],
			fileComplete: false,
			passthrough: cmd.passthrough === true,
			resourceWords: {},
		});
	}

	return infos;
}

/**
 * True when the resource position of `v` completes file paths: deploy/run/
 * watch, and passthrough verbs — unless the passthrough verb declared
 * `subcommands` (e.g. the `cluster` plugin), in which case those are what
 * the user wants offered.
 */
function completesFiles(v: VerbInfo): boolean {
	return v.fileComplete || (v.passthrough && v.resources.length === 0);
}

/** Collect all unique built-in flag names. */
function deriveAllFlagNames(): string[] {
	const names = new Set<string>();

	for (const name of Object.keys(GLOBAL_FLAGS)) {
		names.add(name);
	}

	for (const [, def] of registryEntries()) {
		for (const [name] of flagEntries(def.flags)) {
			names.add(name);
		}
		if (def.resourceFlags) {
			for (const rf of Object.values(def.resourceFlags)) {
				for (const name of Object.keys(rf)) {
					names.add(name);
				}
			}
		}
	}

	return [...names].map((n) => `--${n}`);
}

/**
 * Collect only the GLOBAL_FLAGS, formatted as `--name` literals.
 * Used by passthrough-verb completion branches: c8ctl has no way to
 * know what flags the wrapped external tool accepts, but the global
 * c8ctl flags (e.g. `--profile`, `--json`, `--verbose`) DO still apply
 * because `stripGlobalFlags()` consumes and applies them before
 * forwarding the rest to the plugin handler. So globals are exactly
 * the right suggestion set for `c8ctl <passthrough-verb> --<TAB>`.
 */
function deriveGlobalFlagNames(): string[] {
	return Object.keys(GLOBAL_FLAGS).map((n) => `--${n}`);
}

/**
 * Global options that take the next word as their value before the verb, e.g.
 * `--profile p`. Like `splitGlobals`, `--version` is boolean there.
 */
function globalValueOptions(): string[] {
	return deriveGlobalFlags()
		.filter((f) => f.type === "string" && f.name !== "version")
		.flatMap((f) => [`--${f.name}`, ...(f.short ? [`-${f.short}`] : [])]);
}

/**
 * Value-taking options whose value is not a positional word when the
 * scripts look for a verb's resource: the global ones and `help`'s own
 * string flags (`help --output text` names no help topic).
 */
function positionalValueOptions(): string[] {
	// After the verb `--version` / `-v` takes a value (the definition-version
	// filter), unlike before it; the bash/zsh scans start after the verb.
	return unique([...globalValueOptions(), "--version", "-v"]);
}

/**
 * Each verb's own string flags (e.g. `cluster-api --body`, `help --output`,
 * a flag-aware plugin's `feel --engine`),
 * whose value is not a positional word either. Keyed by verb and alias, for
 * every verb: an unfinished value is never a positional word.
 */
function verbValueOptions(
	verbInfos: VerbInfo[],
): { verbs: string[]; options: string[] }[] {
	return verbInfos
		.map((v) => {
			const def = registryEntries().find(([verb]) => verb === v.verb)?.[1];
			// A flag-aware plugin verb (e.g. `feel --engine`) declares its flags
			// on the plugin, not in the registry; a built-in shadows it.
			const plugin = def
				? undefined
				: getPluginCommandsInfo().find(
						(p) => p.commandName === v.verb && !p.passthrough,
					);
			const flagSets = [
				def?.flags ?? {},
				...Object.values(def?.resourceFlags ?? {}),
				plugin?.flags ?? {},
			];
			const options = flagSets.flatMap((flags) =>
				flagEntries(flags)
					.filter(([, f]) => f.type === "string")
					.flatMap(([name, f]) => [
						`--${name}`,
						...(f.short ? [`-${f.short}`] : []),
					]),
			);
			return { verbs: [v.verb, ...v.aliases], options: unique(options) };
		})
		.filter((e) => e.options.length > 0);
}

/** Words that end a value-taking global without a value: `--` and global flags. */
function globalFlagTokens(): string[] {
	return [
		"--",
		...deriveGlobalFlags().flatMap((f) => [
			`--${f.name}`,
			...(f.short ? [`-${f.short}`] : []),
		]),
	];
}

/** Same as deriveAllFlags() but restricted to GLOBAL_FLAGS only. */
function deriveGlobalFlags(): {
	name: string;
	description: string;
	type: string;
	short?: string;
}[] {
	const out: {
		name: string;
		description: string;
		type: string;
		short?: string;
	}[] = [];
	for (const [name, def] of Object.entries(GLOBAL_FLAGS)) {
		const short = "short" in def ? def.short : undefined;
		out.push({
			name,
			description: def.description,
			type: def.type,
			short,
		});
	}
	return out;
}

/** Collect all flags with descriptions and types for rich completions (zsh/fish). */
function deriveAllFlags(): {
	name: string;
	description: string;
	type: string;
	short?: string;
}[] {
	const seen = new Map<
		string,
		{ description: string; type: string; short?: string }
	>();

	function addFlags(flags: Record<string, FlagDef>) {
		for (const [name, def] of flagEntries(flags)) {
			if (!seen.has(name)) {
				seen.set(name, {
					description: def.description,
					type: def.type,
					short: def.short,
				});
			}
		}
	}

	addFlags(GLOBAL_FLAGS);

	for (const [, def] of registryEntries()) {
		addFlags(def.flags);
		if (def.resourceFlags) {
			for (const rf of Object.values(def.resourceFlags)) {
				addFlags(rf);
			}
		}
	}

	return [...seen].map(([name, info]) => ({
		name,
		...info,
	}));
}

/** Get resources for the `help` verb: verbs with hasDetailedHelp + special topics. */
function deriveHelpResources(): { name: string; description: string }[] {
	const items: { name: string; description: string }[] = [];

	for (const [verb, def] of registryEntries()) {
		if (def.hasDetailedHelp) {
			items.push({ name: verb, description: `Show ${verb} command help` });
		}
	}

	// Special topics that aren't verbs but have help pages
	for (const topic of HELP_TOPICS) {
		if (topic.name === "profiles" || topic.name === "plugins") continue;
		items.push({ name: topic.name, description: topic.description });
	}
	items.push(
		{
			name: "profiles",
			description: "Show profile management help",
		},
		{
			name: "profile",
			description: "Alias for profile management help",
		},
		{
			name: "plugin",
			description: "Show plugin management help",
		},
		{
			name: "plugins",
			description: "Alias for plugin management help",
		},
	);

	// Plugin verbs
	const pluginCmds = getPluginCommandsInfo();
	for (const cmd of pluginCmds) {
		if (
			!items.some((i) => i.name === cmd.commandName) &&
			!getCommandDef(cmd.commandName)
		) {
			items.push({
				name: cmd.commandName,
				description: cmd.description
					? `Show ${cmd.commandName} command help`
					: `No detailed help; use c8ctl help for general usage`,
			});
		}
	}

	return items;
}

// ─── Bash completion ─────────────────────────────────────────────────────────

function generateBashCompletion(): string {
	const pluginCmds = getPluginCommandsInfo();
	const verbInfos = deriveVerbInfos(pluginCmds);
	const allFlags = deriveAllFlagNames();
	const globalFlags = deriveGlobalFlagNames();
	const helpResources = deriveHelpResources();

	// All verb names (including aliases)
	const allVerbs = new Set<string>();
	for (const v of verbInfos) {
		allVerbs.add(v.verb);
		for (const a of v.aliases) allVerbs.add(a);
	}

	const bashResourceWordCases = resourceWordEntries(verbInfos)
		.map(
			({ verbs, resource, words }) =>
				`          ${casePattern(verbs.map((v) => `${v}:${resource}`))})\n            COMPREPLY=( $(compgen -W "${words.join(" ")}" -- "\${cur}") )\n            return ;;`,
		)
		.join("\n");

	const verbsStr = [...allVerbs].join(" ");
	const flagsStr = allFlags.join(" ");
	const globalFlagsStr = globalFlags.join(" ");

	// Passthrough verbs (#366) get file-completion at the resource
	// position and global-flag-only completion at later positions.
	const passthroughVerbs = verbInfos.filter((v) => v.passthrough);
	const passthroughVerbsStr = passthroughVerbs.map((v) => v.verb).join(" ");

	// Build per-verb resource variables
	const resourceVars: string[] = [];
	const caseBranches: string[] = [];

	for (const [alias, targets] of sharedAliases(verbInfos)) {
		const varName = `alias_${alias.replace(/-/g, "_")}_resources`;
		resourceVars.push(
			`  local ${varName}="${[...new Set(targets.flatMap((t) => t.resources))].join(" ")}"`,
		);
		caseBranches.push(
			`        ${casePattern([alias])})\n          COMPREPLY=( $(compgen -W "\${${varName}}" -- "\${cur}") )\n          ;;`,
		);
	}

	for (const v of verbInfos) {
		if (v.verb === "help") {
			// Help completes to verbs/topics, not resources
			resourceVars.push(
				`  local help_resources="${helpResources.map((r) => r.name).join(" ")}"`,
			);
			caseBranches.push(
				`        ${casePattern([v.verb, ...v.aliases])})\n          COMPREPLY=( $(compgen -W "\${help_resources}" -- "\${cur}") )\n          ;;`,
			);
			continue;
		}

		if (completesFiles(v)) {
			// deploy/run/watch and #366 passthrough verbs complete with
			// files. Include aliases in the case pattern so e.g. `c8ctl
			// w <TAB>` (alias for `watch`) gets file completion too.
			const filePattern = casePattern([v.verb, ...v.aliases]);
			caseBranches.push(
				`        ${filePattern})\n          COMPREPLY=( $(compgen -f -- "\${cur}") )\n          ;;`,
			);
			continue;
		}

		if (v.resources.length === 0) continue;

		const varName = `${v.verb.replace(/-/g, "_")}_resources`;
		resourceVars.push(`  local ${varName}="${v.resources.join(" ")}"`);

		// Include aliases in the case pattern
		caseBranches.push(
			`        ${casePattern([v.verb, ...v.aliases])})\n          COMPREPLY=( $(compgen -W "\${${varName}}" -- "\${cur}") )\n          ;;`,
		);
	}

	return `# c8ctl-completion-version: ${completionStamp()}
# c8ctl bash completion
_c8ctl_completions() {
  local cur prev words cword
  
  # Initialize completion variables (standalone, no bash-completion dependency)
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  words=("\${COMP_WORDS[@]}")
  cword=\${COMP_CWORD}

  # Bash splits words at COMP_WORDBREAKS, so \`--profile=modeler:demo\`
  # arrives as \`--profile\`, \`=\`, \`modeler\`, \`:\`, \`demo\`. Rejoin
  # the pieces so each option and its value are one word, as in zsh.
  local -a joined=()
  # Glue only words that touch in COMP_LINE: \`--profile= help\` keeps
  # \`help\` a word of its own. COMP_LINE may hold a preceding command
  # (\`echo foo; c8ctl ...\`), so find where COMP_WORDS starts by peeling
  # the words off the end of COMP_LINE (one pass, no per-character scan);
  # if they do not line up, glue every piece.
  local j k glue=0 jcword=0 pos=0 start=-1 rest trimmed adjacent track=0 n
  if [[ -n \${COMP_LINE+x} ]]; then
    # Peel from the cursor's word back, so a following command
    # (\`c8ctl ... li<TAB>; echo done\`) does not break the alignment.
    rest="\${COMP_LINE}"
    k=$(( \${#COMP_WORDS[@]} - 1 ))
    if [[ -n \${COMP_POINT+x} ]] && (( COMP_POINT <= \${#COMP_LINE} )); then
      trimmed="\${COMP_LINE:COMP_POINT}"
      trimmed="\${trimmed%%[[:space:];&|<>()]*}"
      rest="\${COMP_LINE:0:COMP_POINT}\${trimmed}"
      k=\${COMP_CWORD}
    fi
    for (( j = k; j >= 0; j-- )); do
      rest="\${rest%"\${rest##*[![:space:]]}"}"
      n=\${#COMP_WORDS[j]}
      (( n <= \${#rest} )) || break
      [[ "\${rest:\${#rest}-n}" == "\${COMP_WORDS[j]}" ]] || break
      rest="\${rest:0:\${#rest}-n}"
    done
    (( j < 0 )) && start=\${#rest}
  fi
  (( start >= 0 )) && track=1 && pos=$start
  for (( j = 0; j < \${#COMP_WORDS[@]}; j++ )); do
    adjacent=1
    if (( track )); then
      rest="\${COMP_LINE:pos}"
      trimmed="\${rest#"\${rest%%[![:space:]]*}"}"
      (( j > 0 && \${#trimmed} != \${#rest} )) && adjacent=0
      pos=$(( pos + \${#rest} - \${#trimmed} + \${#COMP_WORDS[j]} ))
    fi
    if (( j > 0 && adjacent )) && { (( glue )) || [[ \${COMP_WORDS[j]} == [=:]* ]]; }; then
      joined[\${#joined[@]}-1]+="\${COMP_WORDS[j]}"
    else
      joined+=("\${COMP_WORDS[j]}")
    fi
    [[ \${COMP_WORDS[j]} == *[=:] ]] && glue=1 || glue=0
    (( j == COMP_CWORD )) && jcword=$(( \${#joined[@]} - 1 ))
  done
  words=("\${joined[@]}")
  cword=\${jcword}

  # The current word is an option's value (\`--output=te<TAB>\`): offer
  # files for it, never verbs, topics or resources.
  if [[ \${words[cword]} == -*=* ]]; then
    COMPREPLY=( $(compgen -f -- "\${cur}") )
    return
  fi

  # Commands (verbs)
  local verbs="${verbsStr}"
  
  # Resources by verb
${resourceVars.join("\n")}

  # All flags (global + per-command)
  local flags="${flagsStr}"

  # GLOBAL_FLAGS only — used after a passthrough verb (#366), where
  # c8ctl cannot know what flags the wrapped external tool accepts.
  local global_flags="${globalFlagsStr}"

  # Passthrough verbs (#366): only c8ctl globals are meaningful flags;
  # everything else is forwarded verbatim to the external tool.
  local passthrough_verbs="${passthroughVerbsStr}"

  # The verb follows any leading global options and their values.
  local verb_index=1
  while (( verb_index < cword )); do
    case "\${words[verb_index]}" in
      ${globalValueOptions().join("|")})
        case "\${words[verb_index+1]%%=*}" in
          ${globalFlagTokens().join("|")}) (( verb_index += 1 )) ;;
          *) (( verb_index += 2 )) ;;
        esac ;;
      -*) (( verb_index += 1 )) ;;
      *) break ;;
    esac
  done

  if [[ \${cur} == -* ]] && (( verb_index < cword )); then
    case "\${words[verb_index]}" in
${reachablePluginCmds(pluginCmds)
	.map(
		(cmd) =>
			`      ${casePattern([cmd.commandName])})\n        COMPREPLY=( $(compgen -W "${[...globalFlags, ...Object.keys(cmd.flags ?? {}).map((name) => `--${name}`)].join(" ")}" -- "\${cur}") )\n        return ;;`,
	)
	.join("\n")}
    esac
  fi

  # Positional words after the verb, skipping flags and option
  # values, so \`help --json list <TAB>\` and \`help list --json <TAB>\`
  # find the resource as the completion query does.
  local -a positionals=()
  local in_value=0
  # The verb's own value-taking options (e.g. \`cluster-api --body\`).
  local verb_value_opts=""
  case "\${words[verb_index]}" in
${verbValueOptions(verbInfos)
	.map(
		({ verbs, options }) =>
			`        ${casePattern(verbs)}) verb_value_opts="${options.join(" ")}" ;;`,
	)
	.join("\n")}
  esac
  # \`--output=te<TAB>\`: the current word is an option's value.
  [[ \${words[cword]} == -*=* ]] && in_value=1
  local i=$(( verb_index + 1 ))
  while (( i < cword )); do
    local takes_value=0
    case "\${words[i]}" in
      ${positionalValueOptions().join("|")}) takes_value=1 ;;
    esac
    [[ " \${verb_value_opts} " == *" \${words[i]} "* ]] && takes_value=1
    if (( takes_value )); then
      case "\${words[i+1]%%=*}" in
        ${globalFlagTokens().join("|")}) (( i += 1 )) ;;
        *) (( i + 1 == cword )) && in_value=1; (( i += 2 )) ;;
      esac
    elif [[ \${words[i]} == -* ]]; then
      (( i += 1 ))
    else
      positionals+=("\${words[i]}"); (( i += 1 ))
    fi
  done
  # Which word the cursor completes, counted from the verb rather than
  # from \`c8ctl\`: global options before the verb (\`--version\` / \`-v\`
  # take no value there) and options after it (\`get --version 3\`) do
  # not move the verb or resource slot, as in the completion query (#1576).
  local slot=3
  if (( verb_index > cword )); then
    # The current word is a leading global option's value.
    return
  elif (( verb_index == cword )); then
    slot=1
  elif (( ! in_value )) && (( \${#positionals[@]} == 0 )) && [[ \${cur} != -* ]]; then
    slot=2
  fi
  local verb="\${words[verb_index]}"

  case \${slot} in
    1)
      # Complete verbs
      COMPREPLY=( $(compgen -W "\${verbs}" -- "\${cur}") )
      ;;
    2)
      # Complete resources based on verb
      case "\${verb}" in
${caseBranches.join("\n")}
      esac
      ;;
    *)
      # Complete resource words, flags or files.
      # The current word is an unfinished option value: offer no
      # topics or resources, as the completion query does.
      if (( verb_index < cword )) && (( ! in_value )) && [[ \${cur} != -* ]]; then
        if (( \${#positionals[@]} == 1 )); then
          case "\${words[verb_index]}:\${positionals[0]}" in
${bashResourceWordCases}
          esac
        fi
      fi
      local flag_set="\${flags}"
      # If the current verb is a passthrough plugin command, restrict
      # flag completion to GLOBAL_FLAGS only.
      for pt in \${passthrough_verbs}; do
        if [[ "\${verb}" == "\${pt}" ]]; then
          flag_set="\${global_flags}"
          break
        fi
      done
      if [[ \${cur} == -* ]]; then
        COMPREPLY=( $(compgen -W "\${flag_set}" -- "\${cur}") )
      else
        COMPREPLY=( $(compgen -f -- "\${cur}") )
      fi
      ;;
  esac
}

complete -F _c8ctl_completions c8ctl
complete -F _c8ctl_completions c8
`;
}

// ─── Zsh completion ──────────────────────────────────────────────────────────

function generateZshCompletion(): string {
	const pluginCmds = getPluginCommandsInfo();
	const verbInfos = deriveVerbInfos(pluginCmds);
	const allFlags = deriveAllFlags();
	const globalFlagsOnly = deriveGlobalFlags();
	const helpResources = deriveHelpResources();

	// Verb entries: 'verb:description'
	const verbEntries = verbInfos.map((v) => {
		const items = [`    '${v.verb}:${escZsh(v.description)}'`];
		for (const a of v.aliases) {
			items.push(`    '${a}:${escZsh(v.description)}'`);
		}
		return items.join("\n");
	});

	// Flag entries: '--flag[description]:hint:' or '--flag[description]'
	const toZshFlagEntry = (f: {
		name: string;
		description: string;
		type: string;
		short?: string;
	}) => {
		const desc = escZsh(f.description);
		if (f.short) {
			return `    '-${f.short}[${desc}]'\n    '--${f.name}[${desc}]${f.type === "string" ? `:${f.name}:` : ""}'`;
		}
		return `    '--${f.name}[${desc}]${f.type === "string" ? `:${f.name}:` : ""}'`;
	};
	const flagEntryLines = allFlags.map(toZshFlagEntry);
	const globalFlagEntryLines = globalFlagsOnly.map(toZshFlagEntry);
	const pluginCaseLines = reachablePluginCmds(pluginCmds).map(
		(cmd) =>
			`      ${casePattern([cmd.commandName])})\n        flags=(\n${pluginFlagList(
				cmd,
			)
				.map(toZshFlagEntry)
				.join(
					"\n",
				)}\n        )\n        _arguments \${global_flags[@]} \${flags[@]}; return ;;`,
	);

	// Passthrough verbs (#366) for the case branch in the default arm.
	const passthroughVerbs = verbInfos.filter((v) => v.passthrough);

	// Per-verb resource case branches
	const resourceCases: string[] = [];
	for (const [alias, targets] of sharedAliases(verbInfos)) {
		const entries = targets.flatMap((t) =>
			t.resources.map(
				(r) =>
					`            '${r}:${escZsh(capitalize(t.verb))} ${resourceDisplayName(r)}'`,
			),
		);
		resourceCases.push(
			`        ${casePattern([alias])})\n          resources=(\n${entries.join("\n")}\n          )\n          _describe 'resource' resources\n          ;;`,
		);
	}
	for (const v of verbInfos) {
		if (v.verb === "help") {
			const entries = helpResources.map(
				(r) => `            '${r.name}:${escZsh(r.description)}'`,
			);
			resourceCases.push(
				`        ${casePattern([v.verb, ...v.aliases])})\n          resources=(\n${entries.join("\n")}\n          )\n          _describe 'resource' resources\n          ;;`,
			);
			continue;
		}

		if (completesFiles(v)) {
			resourceCases.push(
				`        ${casePattern([v.verb, ...v.aliases])})\n          _files\n          ;;`,
			);
			continue;
		}

		if (v.resources.length === 0) continue;

		const entries = v.resources.map(
			(r) =>
				`            '${r}:${escZsh(capitalize(v.verb))} ${resourceDisplayName(r)}'`,
		);
		resourceCases.push(
			`        ${casePattern([v.verb, ...v.aliases])})\n          resources=(\n${entries.join("\n")}\n          )\n          _describe 'resource' resources\n          ;;`,
		);
	}

	const zshResourceWordCases = resourceWordEntries(verbInfos)
		.map(
			({ verbs, resource, words }) =>
				`          ${casePattern(verbs.map((v) => `${v}:${resource}`))}) compadd -- ${words.join(" ")}; return ;;`,
		)
		.join("\n");

	return `#compdef c8ctl c8
# c8ctl-completion-version: ${completionStamp()}

_c8ctl() {
  local -a verbs resources flags global_flags

  verbs=(
${verbEntries.join("\n")}
  )

  flags=(
${flagEntryLines.join("\n")}
  )

  # GLOBAL_FLAGS only — used after a passthrough verb (#366), where
  # c8ctl cannot know what flags the wrapped external tool accepts.
  global_flags=(
${globalFlagEntryLines.join("\n")}
  )

  # The verb follows any leading global options and their values.
  local verb_index=2
  while (( verb_index < CURRENT )); do
    case "\${words[verb_index]}" in
      ${globalValueOptions().join("|")})
        case "\${words[verb_index+1]%%=*}" in
          ${globalFlagTokens().join("|")}) (( verb_index += 1 )) ;;
          *) (( verb_index += 2 )) ;;
        esac ;;
      -*) (( verb_index += 1 )) ;;
      *) break ;;
    esac
  done

  if (( verb_index < CURRENT )) && { (( CURRENT > verb_index + 1 )) || [[ \${words[CURRENT]} == -* ]]; }; then
    case "\${words[verb_index]}" in
${pluginCaseLines.join("\n")}
    esac
  fi

  # Positional words after the verb, skipping flags and option
  # values, so \`help --json list <TAB>\` and \`help list --json <TAB>\`
  # find the resource as the completion query does.
  local -a positionals
  positionals=()
  local in_value=0
  # The verb's own value-taking options (e.g. \`cluster-api --body\`).
  local verb_value_opts=""
  case "\${words[verb_index]}" in
${verbValueOptions(verbInfos)
	.map(
		({ verbs, options }) =>
			`        ${casePattern(verbs)}) verb_value_opts="${options.join(" ")}" ;;`,
	)
	.join("\n")}
  esac
  [[ \${words[CURRENT]} == -*=* ]] && in_value=1
  local i=$(( verb_index + 1 ))
  while (( i < CURRENT )); do
    local takes_value=0
    case "\${words[i]}" in
      ${positionalValueOptions().join("|")}) takes_value=1 ;;
    esac
    [[ " \${verb_value_opts} " == *" \${words[i]} "* ]] && takes_value=1
    if (( takes_value )); then
      case "\${words[i+1]%%=*}" in
        ${globalFlagTokens().join("|")}) (( i += 1 )) ;;
        *) (( i + 1 == CURRENT )) && in_value=1; (( i += 2 )) ;;
      esac
    elif [[ \${words[i]} == -* ]]; then
      (( i += 1 ))
    else
      positionals+=("\${words[i]}"); (( i += 1 ))
    fi
  done
  # Which word the cursor completes, counted from the verb rather than
  # from \`c8ctl\`: global options before the verb (\`--version\` / \`-v\`
  # take no value there) and options after it (\`get --version 3\`) do
  # not move the verb or resource slot, as in the completion query (#1576).
  local slot=3
  if (( verb_index > CURRENT )); then
    # The current word is a leading global option's value.
    return
  elif (( verb_index == CURRENT )); then
    slot=1
  elif (( ! in_value )) && (( \${#positionals} == 0 )) && [[ \${words[CURRENT]} != -* ]]; then
    slot=2
  fi

  case $slot in
    1)
      _describe 'command' verbs
      ;;
    2)
      case "\${words[verb_index]}" in
${resourceCases.join("\n")}
      esac
      ;;
    *)
      # The current word is an unfinished option value: offer no
      # topics or resources, as the completion query does.
      if (( verb_index < CURRENT )) && (( ! in_value )) && [[ \${words[CURRENT]} != -* ]]; then
        if (( \${#positionals} == 1 )); then
          case "\${words[verb_index]}:\${positionals[1]}" in
${zshResourceWordCases}
          esac
        fi
      fi
      # Passthrough verbs (#366): only c8ctl globals are meaningful;
      # everything else is forwarded verbatim to the wrapped tool.
      case "\${words[verb_index]}" in
${passthroughVerbs.map((v) => `        ${casePattern([v.verb])}) _arguments \${global_flags[@]}; return ;;`).join("\n") || "        # (no passthrough verbs registered)"}
      esac
      _arguments \${flags[@]}
      ;;
  esac
}

if (( $+functions[compdef] )); then
  compdef _c8ctl c8ctl c8
fi
`;
}

// ─── Fish completion ─────────────────────────────────────────────────────────

function generateFishCompletion(): string {
	const pluginCmds = getPluginCommandsInfo();
	const verbInfos = deriveVerbInfos(pluginCmds);
	const allFlags = deriveAllFlags();
	const globalFlags = deriveGlobalFlags();
	const helpResources = deriveHelpResources();

	// Passthrough contract (#366): once the user has typed a passthrough
	// verb, only c8ctl GLOBAL_FLAGS are meaningful (everything else is
	// forwarded to the wrapped tool, whose flag surface c8ctl can't
	// know). bash and zsh handle this by switching to a globals-only
	// flag set; fish handles it via a `not __fish_seen_subcommand_from`
	// predicate on every non-global flag so they disappear when a
	// passthrough verb is the current subcommand.
	const passthroughTokens: string[] = [];
	for (const v of verbInfos) {
		if (!v.passthrough) continue;
		passthroughTokens.push(v.verb, ...v.aliases);
	}
	const nonGlobalGuard =
		passthroughTokens.length > 0
			? ` -n 'not __fish_seen_subcommand_from ${passthroughTokens.join(" ")}'`
			: "";
	const flagAwarePluginCmds = reachablePluginCmds(pluginCmds).filter(
		(cmd) => !cmd.passthrough,
	);
	const flagAwareTokens = flagAwarePluginCmds.map((cmd) => cmd.commandName);
	const builtinGuard =
		nonGlobalGuard +
		(flagAwareTokens.length > 0
			? ` -n 'not __c8ctl_verb_in ${flagAwareTokens.join(" ")}'`
			: "");
	const globalNames = new Set(globalFlags.map((f) => f.name));

	const lines: string[] = [
		"# c8ctl fish completion",
		"",
		"# Remove all existing completions for c8ctl and c8",
		"complete -c c8ctl -e",
		"complete -c c8 -e",
		"",
		"# Plugin flags match the verb, which follows any leading global options",
		"function __c8ctl_verb_in",
		"    set -l tokens (commandline -opc)",
		"    set -l i 2",
		"    while test $i -le (count $tokens)",
		"        switch $tokens[$i]",
		`            case ${globalValueOptions().join(" ")}`,
		"                set -l next (string replace -r '=.*' '' -- $tokens[(math $i + 1)])",
		`                if contains -- "$next" ${globalFlagTokens()
			.map((t) => `'${t}'`)
			.join(" ")}`,
		"                    set i (math $i + 1)",
		"                else",
		"                    set i (math $i + 2)",
		"                end",
		"            case '-*'",
		"                set i (math $i + 1)",
		"            case '*'",
		"                contains -- $tokens[$i] $argv",
		"                return",
		"        end",
		"    end",
		"    return 1",
		"end",
		"",
	];

	// Global flags — always offered, regardless of which verb is active.
	lines.push("# Global flags (always offered)");
	for (const f of globalFlags) {
		const desc = escFish(f.description);
		const req = f.type === "string" ? " -r" : "";
		if (f.short) {
			lines.push(
				`complete -c c8ctl -s ${f.short} -l ${f.name} -d '${desc}'${req}`,
			);
			lines.push(
				`complete -c c8 -s ${f.short} -l ${f.name} -d '${desc}'${req}`,
			);
		} else {
			lines.push(`complete -c c8ctl -l ${f.name} -d '${desc}'${req}`);
			lines.push(`complete -c c8 -l ${f.name} -d '${desc}'${req}`);
		}
	}
	lines.push("");

	// Non-global flags — suppressed under passthrough verbs (#366).
	lines.push(
		passthroughTokens.length > 0
			? `# Non-global flags (suppressed under passthrough verbs: ${passthroughTokens.join(", ")})`
			: "# Non-global flags",
	);
	for (const { flags, guard } of [
		{ flags: allFlags, guard: builtinGuard },
		...flagAwarePluginCmds.map((cmd) => ({
			flags: pluginFlagList(cmd),
			guard: ` -n '__c8ctl_verb_in ${cmd.commandName}'`,
		})),
	]) {
		for (const f of flags) {
			if (globalNames.has(f.name)) continue;
			const desc = escFish(f.description);
			const req = f.type === "string" ? " -r" : "";
			if (f.short) {
				lines.push(
					`complete -c c8ctl${guard} -s ${f.short} -l ${f.name} -d '${desc}'${req}`,
				);
				lines.push(
					`complete -c c8${guard} -s ${f.short} -l ${f.name} -d '${desc}'${req}`,
				);
			} else {
				lines.push(`complete -c c8ctl${guard} -l ${f.name} -d '${desc}'${req}`);
				lines.push(`complete -c c8${guard} -l ${f.name} -d '${desc}'${req}`);
			}
		}
	}
	lines.push("");

	// Verb completions
	lines.push("# Commands (verbs) - only suggest when no command is given yet");
	for (const v of verbInfos) {
		const desc = escFish(v.description);
		lines.push(
			`complete -c c8ctl -n '__fish_use_subcommand' -a '${v.verb}' -d '${desc}'`,
		);
		lines.push(
			`complete -c c8 -n '__fish_use_subcommand' -a '${v.verb}' -d '${desc}'`,
		);
		for (const a of v.aliases) {
			lines.push(
				`complete -c c8ctl -n '__fish_use_subcommand' -a '${a}' -d '${desc}'`,
			);
			lines.push(
				`complete -c c8 -n '__fish_use_subcommand' -a '${a}' -d '${desc}'`,
			);
		}
	}
	lines.push("");

	// Per-verb resource completions
	for (const v of verbInfos) {
		if (v.verb === "help") {
			lines.push(`# Resources for 'help' command`);
			const helpSeen = [v.verb, ...v.aliases].join(" ");
			for (const r of helpResources) {
				const desc = escFish(r.description);
				lines.push(
					`complete -c c8ctl -n '__fish_seen_subcommand_from ${helpSeen}; and test (count (__c8ctl_positionals)) -eq 1' -a '${r.name}' -d '${desc}'`,
				);
				lines.push(
					`complete -c c8 -n '__fish_seen_subcommand_from ${helpSeen}; and test (count (__c8ctl_positionals)) -eq 1' -a '${r.name}' -d '${desc}'`,
				);
			}
			lines.push("");
			continue;
		}

		if (completesFiles(v)) {
			// Both `fileComplete` verbs (deploy/run/watch — they take file
			// paths as their resource argument) and `passthrough` verbs
			// (#366 — c8ctl can't know what the wrapped tool accepts, so
			// offering file paths is the only sensible default) want file
			// completion at the resource position. Emit explicit
			// `complete -F` so fish offers files instead of falling back
			// to the generic verb suggestion list. bash/zsh already handle
			// this in their own branches above.
			const seenFrom = [v.verb, ...v.aliases].join(" ");
			const label = v.passthrough
				? `Files for passthrough verb '${v.verb}' (#366)`
				: `Files for '${v.verb}' command`;
			lines.push(`# ${label}`);
			lines.push(
				`complete -c c8ctl -n '__fish_seen_subcommand_from ${seenFrom}' -F`,
			);
			lines.push(
				`complete -c c8 -n '__fish_seen_subcommand_from ${seenFrom}' -F`,
			);
			lines.push("");
			continue;
		}

		if (v.resources.length === 0) continue;

		const seenFrom = [v.verb, ...v.aliases].join(" ");
		// Only at the resource slot: options after the verb (`get --version
		// 3`) do not move it, and a later word is not a resource (#1576).
		const resourceSlot = `__fish_seen_subcommand_from ${seenFrom}; and test (count (__c8ctl_positionals)) -eq 1`;
		lines.push(`# Resources for '${v.verb}' command`);
		for (const r of v.resources) {
			const desc = escFish(`${capitalize(v.verb)} ${resourceDisplayName(r)}`);
			lines.push(
				`complete -c c8ctl -n '${resourceSlot}' -a '${r}' -d '${desc}'`,
			);
			lines.push(`complete -c c8 -n '${resourceSlot}' -a '${r}' -d '${desc}'`);
		}
		lines.push("");
	}

	const wordEntries = resourceWordEntries(verbInfos);
	if (wordEntries.length > 0) {
		// Prints the positional words before the cursor, skipping global
		// flags and their values, so `--profile demo` before the verb does
		// not shift the verb and resource positions.
		lines.push(
			"function __c8ctl_positionals",
			"  set -l toks (commandline -opc)",
			"  set -e toks[1]",
			"  set -l skip 0",
			"  set -l seen 0",
			// The verb's own value-taking options (e.g. `cluster-api --body`).
			"  set -l verb_opts",
			"  for t in $toks",
			"    if test $skip -eq 1",
			"      set skip 0",
			`      if contains -- (string replace -r '=.*' '' -- $t) ${globalFlagTokens().join(" ")}`,
			"      else",
			"        continue",
			"      end",
			"    end",
			"    if test $seen -eq 1; and contains -- $t $verb_opts",
			"      set skip 1",
			"      continue",
			"    end",
			"    switch $t",
			// Before the verb `--version` / `-v` is boolean.
			"      case --version -v",
			"        if test $seen -eq 1",
			"          set skip 1",
			"        end",
			`      case ${positionalValueOptions()
				.filter((o) => o !== "--version" && o !== "-v")
				.join(" ")}`,
			"        set skip 1",
			"      case '-*'",
			"      case '*'",
			"        if test $seen -eq 0",
			"          switch $t",
			...verbValueOptions(verbInfos).flatMap(({ verbs, options }) => [
				`            case ${verbs.join(" ")}`,
				`              set verb_opts ${options.join(" ")}`,
			]),
			"          end",
			"        end",
			"        set seen 1",
			"        echo $t",
			"    end",
			"  end",
			"end",
			"",
		);
	}
	for (const { verbs, resource, words } of wordEntries) {
		const condition = `set -l p (__c8ctl_positionals); test (count $p) -eq 2; and contains -- $p[1] ${verbs.join(" ")}; and test $p[2] = ${resource}`;
		for (const cmd of ["c8ctl", "c8"]) {
			lines.push(
				`complete -c ${cmd} -n '${condition}' -a '${words.join(" ")}'`,
			);
		}
	}

	lines.unshift(`# c8ctl-completion-version: ${completionStamp()}`);

	return `${lines.join("\n")}\n`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Aliases that name more than one verb (`rm` → remove and unload), with
 * those verbs. Shell `case` takes the first matching branch, so these get a
 * branch of their own, emitted first, offering every target's resources.
 */
function sharedAliases(verbInfos: VerbInfo[]): [string, VerbInfo[]][] {
	const byAlias = new Map<string, VerbInfo[]>();
	for (const v of verbInfos) {
		if (completesFiles(v) || v.resources.length === 0) continue;
		for (const a of v.aliases) byAlias.set(a, [...(byAlias.get(a) ?? []), v]);
	}
	return [...byAlias].filter(
		([alias, targets]) =>
			targets.length > 1 && !verbInfos.some((v) => v.verb === alias),
	);
}

/** Every (verb form, resource, words) triple of the verbs' resource words. */
function resourceWordEntries(verbInfos: VerbInfo[]) {
	return [
		...verbInfos.flatMap((v) =>
			Object.entries(v.resourceWords)
				.filter(([, words]) => words.length > 0)
				.map(([resource, words]) => ({
					verbs: [v.verb, ...v.aliases],
					resource,
					words,
				})),
		),
		...helpTopicWordEntries(verbInfos),
	];
}

/**
 * `help <topic> ` words for the generated scripts: what
 * `c8ctl complete --line "c8ctl help <topic> "` offers — a verb's
 * resources, or the verbs that take a resource — so the shells complete
 * the help context the same way the completion query does.
 */
function helpTopicWordEntries(verbInfos: VerbInfo[]) {
	const helpInfo = verbInfos.find((v) => v.verb === "help");
	if (!helpInfo) return [];
	const topics = unique([
		...verbInfos.flatMap((v) => [v.verb, ...v.aliases]),
		...deriveHelpResources().map((r) => r.name),
		...verbInfos.flatMap((v) => v.resources),
	]);
	return topics.flatMap((topic) => {
		const words = completeTokens(["help", topic], "")
			.candidates.filter((c) => c.kind !== "flag")
			.map((c) => c.value);
		return words.length > 0
			? [{ verbs: ["help", ...helpInfo.aliases], resource: topic, words }]
			: [];
	});
}

function capitalize(s: string): string {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Human-readable name from resource alias. */
function resourceDisplayName(resource: string): string {
	const canonical = RESOURCE_ALIASES[resource] ?? resource;
	return canonical.replace(/-/g, " ") + (resource !== canonical ? "s" : "");
}

/**
 * A bash/zsh `case` pattern matching exactly these literal words. Each word is
 * single-quoted, so a name that is a shell keyword (`esac`) or holds pattern
 * characters cannot break or widen the generated script.
 */
function casePattern(words: string[]): string {
	return words.map((w) => `'${w.replace(/'/g, "'\\''")}'`).join("|");
}

function escZsh(s: string): string {
	return s.replace(/'/g, "'\\''");
}

function escFish(s: string): string {
	return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Show completion command
 *
 * Throws on missing/unknown shell; framework wrapper adds the
 * `Failed to completion ...` prefix. Do NOT reintroduce `process.exit` —
 * `tests/unit/no-process-exit-in-handlers.test.ts` enforces this.
 */
export function showCompletion(shell?: string): void {
	if (!shell) {
		throw new Error(
			"Shell type required. Usage: c8 completion <bash|zsh|fish>",
		);
	}

	const normalizedShell = shell.toLowerCase();

	switch (normalizedShell) {
		case "bash":
			console.log(generateBashCompletion());
			break;
		case "zsh":
			console.log(generateZshCompletion());
			break;
		case "fish":
			console.log(generateFishCompletion());
			break;
		default:
			throw new Error(
				`Unknown shell: ${shell}. Supported shells: bash, zsh, fish. Usage: c8 completion <bash|zsh|fish>`,
			);
	}
}

// ─── Completion install ──────────────────────────────────────────────────────

/** Version header prefix used to tag generated completion files. */
const VERSION_HEADER_PREFIX = "# c8ctl-completion-version: ";

/** Completions subdirectory under the user data dir. */
const COMPLETIONS_DIR = "completions";

/** Shell file extensions. */
const SHELL_EXTENSIONS: Record<string, string> = {
	bash: "bash",
	zsh: "zsh",
	fish: "fish",
};

/** Detect the user's shell from $SHELL. Returns lowercase shell name or undefined. */
export function detectShell(): string | undefined {
	const shellPath = process.env.SHELL;
	if (!shellPath) return undefined;
	const base = shellPath.split("/").pop();
	if (!base) return undefined;
	const name = base.toLowerCase();
	if (name === "bash" || name === "zsh" || name === "fish") return name;
	return undefined;
}

/** Get the appropriate RC file path for a given shell. */
export function getShellRcFile(shell: string): string | undefined {
	// os.homedir() checks HOME on POSIX and USERPROFILE on Windows, then
	// falls back to the native home. userInfo().homedir provides an additional
	// fallback for environments where os.homedir() returns an empty string
	// (e.g. HOME="" used for test isolation on POSIX). Return undefined rather
	// than a broken relative path when neither source can resolve a home dir.
	let home: string | undefined;
	try {
		home = homedir() || userInfo().homedir || undefined;
	} catch {
		return undefined;
	}
	if (!home) return undefined;
	switch (shell) {
		case "bash":
			// macOS uses .bash_profile by default; Linux uses .bashrc
			return platform() === "darwin"
				? join(home, ".bash_profile")
				: join(home, ".bashrc");
		case "zsh":
			return join(home, ".zshrc");
		case "fish":
			// fish auto-loads from completions dir — no rc edit needed
			return undefined;
		default:
			return undefined;
	}
}

/** Get the path where the completion file will be written. */
export function getCompletionFilePath(shell: string): string {
	const ext = SHELL_EXTENSIONS[shell] ?? shell;
	return join(getUserDataDir(), COMPLETIONS_DIR, `c8ctl.${ext}`);
}

/** Get the fish completions dir (fish auto-loads from here). Respects XDG_CONFIG_HOME. */
function getFishCompletionsDir(): string {
	const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	return join(configHome, "fish", "completions");
}

/** Generate the source line that goes into the shell RC file.
 *  Uses single quotes to prevent shell expansion of the path. */
function buildSourceLine(completionFilePath: string): string {
	// Reject control characters (newlines, null, etc.) that could inject
	// additional commands into the shell RC file.
	for (const ch of completionFilePath) {
		const code = ch.charCodeAt(0);
		if (code <= 0x1f || code === 0x7f) {
			throw new Error("Completion file path contains control characters.");
		}
	}
	const escaped = completionFilePath.replaceAll("'", "'\\''");
	return `source '${escaped}'`;
}

/** Generate the comment+source block for the RC file. */
function buildRcBlock(completionFilePath: string): string {
	return `\n# c8ctl shell completion\n${buildSourceLine(completionFilePath)}\n`;
}

/** Check if the RC file already contains the source line.
 *  Checks for both the current single-quoted source line and the legacy
 *  double-quoted form, so upgrades are detected without false-positiving
 *  on the raw path appearing in unrelated lines. */
function rcAlreadyConfigured(
	rcFile: string,
	completionFilePath: string,
): boolean {
	if (!existsSync(rcFile)) return false;
	try {
		const content = readFileSync(rcFile, "utf-8");
		// Check for current single-quoted source line
		if (content.includes(buildSourceLine(completionFilePath))) return true;
		// Check for legacy double-quoted source line
		const escaped = completionFilePath.replaceAll('"', '\\"');
		if (content.includes(`source "${escaped}"`)) return true;
		return false;
	} catch {
		return false;
	}
}

/** Generate the completion script content for a given shell. */
function generateForShell(shell: string): string {
	switch (shell) {
		case "bash":
			return generateBashCompletion();
		case "zsh":
			return generateZshCompletion();
		case "fish":
			return generateFishCompletion();
		default:
			throw new Error(`Unknown shell: ${shell}`);
	}
}

/** Extract the version from a completion file's header lines.
 *  Scans the first few lines so the header can appear after
 *  shell-required directives like zsh's #compdef. */
export function extractCompletionVersion(filePath: string): string | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const content = readFileSync(filePath, "utf-8");
		const lines = content.split("\n").slice(0, 5);
		for (const line of lines) {
			if (line.startsWith(VERSION_HEADER_PREFIX)) {
				return line.slice(VERSION_HEADER_PREFIX.length).trim();
			}
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Install shell completions: write script to data dir, wire into RC file.
 *
 * Supports --dry-run via the c8ctl runtime flag.
 */
export function installCompletion(
	shellOverride?: string,
	isDryRun = false,
): void {
	const logger = getLogger();
	const shell = shellOverride?.toLowerCase() ?? detectShell();

	if (!shell) {
		throw new Error(
			"Could not detect shell. Specify with: c8ctl completion install --shell <bash|zsh|fish>",
		);
	}

	if (!["bash", "zsh", "fish"].includes(shell)) {
		throw new Error(
			`Unsupported shell: ${shell}. Supported shells: bash, zsh, fish`,
		);
	}

	const completionFile = getCompletionFilePath(shell);
	const rcFile = getShellRcFile(shell);
	const rcConfigured = rcFile
		? rcAlreadyConfigured(rcFile, completionFile)
		: true;

	// Dry-run support
	if (isDryRun) {
		const result: Record<string, unknown> = {
			dryRun: true,
			detectedShell: shell,
			completionFile,
		};
		if (rcFile) {
			result.rcFile = rcFile;
			result.sourceLine = buildSourceLine(completionFile);
			result.rcAlreadyConfigured = rcConfigured;
		}
		if (shell === "fish") {
			result.fishCompletionsDir = getFishCompletionsDir();
		}
		logger.json(result);
		return;
	}

	// Write the completion file
	try {
		const completionDir = join(getUserDataDir(), COMPLETIONS_DIR);
		mkdirSync(completionDir, { recursive: true });
		const script = generateForShell(shell);
		writeFileSync(completionFile, script, "utf-8");
		logger.info(`Completion script written to ${completionFile}`);

		// Fish: also copy to fish auto-load directory
		if (shell === "fish") {
			const fishDir = getFishCompletionsDir();
			mkdirSync(fishDir, { recursive: true });
			writeFileSync(join(fishDir, "c8ctl.fish"), script, "utf-8");
			logger.info(`Fish completion installed to ${fishDir}/c8ctl.fish`);
			logger.info(
				"Completions will be loaded automatically on next shell start.",
			);
			return;
		}

		// Wire into RC file (bash/zsh)
		if (rcFile) {
			if (rcConfigured) {
				logger.info(`RC file already configured: ${rcFile}`);
			} else {
				const block = buildRcBlock(completionFile);
				writeFileSync(rcFile, block, { encoding: "utf-8", flag: "a" });
				logger.info(`Added source line to ${rcFile}`);
			}
		}

		logger.info("Restart your shell or run:");
		logger.info(`  ${buildSourceLine(completionFile)}`);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.info(`Target path: ${completionFile}`, { essential: true });
		if (rcFile) {
			logger.info(
				`Add this line manually to your shell config:\n  ${buildSourceLine(completionFile)}`,
				{ essential: true },
			);
		}
		throw new Error(`Failed to install completions: ${msg}`);
	}
}

/**
 * Refresh the installed completion file if the CLI version has changed.
 *
 * Called on every CLI invocation — no-op if completions are not installed
 * or if the embedded version matches the running CLI version.
 * Synchronous write (~1ms for a few KB).
 */
/**
 * The shells whose installed completion script is out of date (written by
 * another version, or without a version header). Empty when none is
 * installed or all are current.
 */
export function staleCompletionShells(): string[] {
	// Use the same source of truth as generateForShell() for version headers
	const currentVersion = completionStamp();
	const stale: string[] = [];
	// Check each shell — user may have installed for multiple shells
	for (const shell of ["bash", "zsh", "fish"]) {
		const filePath = getCompletionFilePath(shell);
		const installed = extractCompletionVersion(filePath);
		if (installed === undefined) {
			// No version header — treat existing file as stale, regenerate
			if (!existsSync(filePath)) continue; // not installed for this shell
		} else if (installed === currentVersion) {
			continue; // up to date
		}
		stale.push(shell);
	}
	return stale;
}

export function refreshCompletionsIfStale(isDryRun = false): void {
	// Skip in dry-run mode — refresh is a side effect
	if (isDryRun) return;

	for (const shell of staleCompletionShells()) {
		const filePath = getCompletionFilePath(shell);
		// Stale — regenerate
		try {
			const script = generateForShell(shell);
			writeFileSync(filePath, script, "utf-8");

			// Fish: also update the auto-load copy
			if (shell === "fish") {
				const fishTarget = join(getFishCompletionsDir(), "c8ctl.fish");
				if (existsSync(fishTarget)) {
					writeFileSync(fishTarget, script, "utf-8");
				}
			}
		} catch {
			// Best-effort — don't crash if the write fails
		}
	}
}

// ─── Completion query (`c8ctl complete --json --line '…'`, #1194) ─────────────

/** What can be typed at one position of a command line. */
export interface CompletionCandidate {
	value: string;
	kind: "verb" | "resource" | "word" | "flag" | "value";
	description?: string;
}

export interface CompletionQueryResult {
	/** The completed words before the cursor (without `c8ctl`). */
	tokens: string[];
	/** The partial word at the cursor ("" after a space). */
	current: string;
	/** What the cursor position expects. */
	position: "verb" | "resource" | "argument" | "flag" | "value";
	/** True when the position takes a file path (deploy, run, watch, passthrough verbs). */
	files?: boolean;
	candidates: CompletionCandidate[];
}

/**
 * Split a command line into completed tokens and the partial word at the
 * end (the cursor is at the end of the line). Quotes group words.
 */
export function splitCompletionLine(line: string): {
	tokens: string[];
	current: string;
} {
	const words: string[] = [];
	let word = "";
	let quote: string | undefined;
	let inWord = false;
	for (const ch of line) {
		if (quote) {
			if (ch === quote) quote = undefined;
			else word += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			inWord = true;
		} else if (/\s/.test(ch)) {
			if (inWord) words.push(word);
			word = "";
			inWord = false;
		} else {
			word += ch;
			inWord = true;
		}
	}
	const current = inWord ? word : "";
	return { tokens: words, current };
}

function flagCandidates(flags: Record<string, FlagDef>): CompletionCandidate[] {
	return Object.entries(flags).map(([name, def]) => ({
		value: `--${name}`,
		kind: "flag" as const,
		description: def.description,
	}));
}

/** Flag table at a position: globals plus the verb's (and resource's) flags. */
function flagTableFor(
	verb: string | undefined,
	resource: string | undefined,
): Record<string, FlagDef> {
	const table: Record<string, FlagDef> = { ...GLOBAL_FLAGS };
	if (verb === undefined) return table;
	const def = getCommandDef(verb);
	if (def) {
		Object.assign(table, def.flags);
		const canonical =
			resource !== undefined
				? (RESOURCE_ALIASES[resource] ?? resource)
				: undefined;
		const bucket =
			canonical !== undefined ? def.resourceFlags?.[canonical] : undefined;
		if (bucket) Object.assign(table, bucket);
		return table;
	}
	// Installed extension namespaces (reachable ones, as shell completion has).
	const extension = registryEntries().find(([name]) => name === verb);
	if (extension) {
		Object.assign(table, extension[1].flags);
		return table;
	}
	const plugin = getPluginCommandsInfo().find((p) => p.commandName === verb);
	if (plugin?.flags && !plugin.passthrough) Object.assign(table, plugin.flags);
	return table;
}

/** Flags valid before the resource: the verb's flags plus every resource bucket. */
function scanFlagTableFor(verb: string | undefined): Record<string, FlagDef> {
	const table = flagTableFor(verb, undefined);
	const def = verb !== undefined ? getCommandDef(verb) : undefined;
	for (const bucket of Object.values(def?.resourceFlags ?? {})) {
		for (const [name, flag] of Object.entries(bucket)) {
			const prior = table[name];
			// Resources may share a flag name with different values
			// (`--state`): offer the union, since the resource is not known yet.
			table[name] =
				prior?.enum && flag.enum
					? { ...flag, enum: { ...prior.enum, ...flag.enum } }
					: flag;
		}
	}
	return table;
}

/** Whether `word` names a reachable plugin or extension namespace (not a built-in verb). */
function isPluginNamespace(word: string): boolean {
	if (getCommandDef(word)) return false;
	return (
		registryEntries().some(([name]) => name === word) ||
		getPluginCommandsInfo().some((p) => p.commandName === word)
	);
}

function unique(values: readonly string[]): string[] {
	return [...new Set(values)];
}

/**
 * The verb and resource the first two words name, as help resolves them
 * (`resolveCommandWords`): aliases are resource-aware and the resource may
 * come first (`pi search`). Words that name no built-in verb (plugins,
 * extensions, passthrough verbs) are taken as `verb resource`.
 */
function commandPair(
	infos: readonly VerbInfo[],
	first: string | undefined,
	second: string | undefined,
): { verb: string | undefined; resource: string | undefined } {
	if (first === undefined) return { verb: undefined, resource: undefined };
	const isVerb = infos.some(
		(v) => v.verb === first || v.aliases.includes(first),
	);
	// A plugin or extension namespace keeps its own subcommands, even ones
	// named like a built-in verb (`cluster list`).
	if (isPluginNamespace(first)) return { verb: first, resource: second };
	const resolved = resolveCommandWords(first, second);
	if (resolved?.resource === first && second !== undefined) {
		// Resource first. When `first` is a verb itself (`list extension`),
		// help already validated the swap; otherwise the verb must take it
		// (else `pi search` is not a command help would describe).
		const info = infos.find((v) => v.verb === resolved.verb);
		if (info !== undefined && (isVerb || info.resources.includes(first)))
			return { verb: resolved.verb, resource: first };
	}
	const swapped = resolved?.resource === first && second !== undefined;
	return {
		verb:
			resolved !== undefined && !swapped
				? resolved.verb
				: resolveVerbAlias(first, second),
		resource: second,
	};
}

/**
 * Flags valid before the resource for the word at the verb position: the
 * verb's, or every target's for a multi-target alias (`rm`). A resource in
 * the verb position (`pi search`) has only the global flags before the
 * verb, as dispatch and `--help` parse it.
 */
function scanFlagTableForWord(
	infos: readonly VerbInfo[],
	word: string | undefined,
): Record<string, FlagDef> {
	const sources =
		word === undefined || infos.some((v) => v.verb === word)
			? []
			: infos.filter((v) => v.aliases.includes(word)).map((v) => v.verb);
	if (sources.length < 2) return scanFlagTableFor(word);
	const table: Record<string, FlagDef> = {};
	for (const v of sources) {
		for (const [name, flag] of Object.entries(scanFlagTableFor(v))) {
			const prior = table[name];
			table[name] =
				prior?.enum && flag.enum
					? { ...flag, enum: { ...prior.enum, ...flag.enum } }
					: prior?.enum
						? prior
						: flag;
		}
	}
	return table;
}

function enumValues(def: FlagDef | undefined): string[] {
	return def?.enum ? Object.values(def.enum) : [];
}

/**
 * What can come next at the end of `tokens` + `current`: verbs, resources,
 * resource words, flags or flag values. Reuses the data behind the shell
 * completion scripts. `tokens` may start with `c8ctl` (it is dropped).
 */
export function completeTokens(
	inputTokens: readonly string[],
	current: string,
): CompletionQueryResult {
	const tokens = [...inputTokens];
	if (tokens[0] === "c8ctl" || tokens[0] === "c8") tokens.shift();
	const infos = deriveVerbInfos(getPluginCommandsInfo());

	// Positional words (skipping flags and the values of string flags).
	const positionals: string[] = [];
	let pendingFlag: string | undefined;
	for (const token of tokens) {
		if (pendingFlag !== undefined) {
			pendingFlag = undefined;
			continue;
		}
		if (token.startsWith("-")) {
			if (token.includes("=")) continue;
			const name = token.replace(/^-+/, "");
			// Before the resource is seen, any of the verb's resource flags may
			// appear (`search --state ACTIVE pi`), like parseVerbArgs.
			const pair = commandPair(infos, positionals[0], positionals[1]);
			const table =
				positionals.length < 2
					? scanFlagTableForWord(infos, positionals[0])
					: flagTableFor(pair.verb, pair.resource);
			const def =
				table[name] ??
				Object.values(table).find(
					(d) => d.short !== undefined && d.short === name,
				);
			// Before the verb `--version` / `-v` is boolean (show the CLI
			// version), as `splitGlobals` parses it; after the verb it takes
			// the definition version (#1576).
			const preVerbVersion =
				positionals.length === 0 && def === GLOBAL_FLAGS.version;
			if (def?.type === "string" && !preVerbVersion) pendingFlag = name;
			continue;
		}
		positionals.push(token);
	}
	const rawVerb = positionals[0];
	// Resolve the verb and resource like help does: aliases
	// (`rm plugin` → `unload`) and either word order (`pi search`).
	const pair = commandPair(infos, rawVerb, positionals[1]);
	const verbInfo =
		pair.verb !== undefined
			? infos.find((v) => v.verb === pair.verb)
			: undefined;
	const verb = verbInfo?.verb ?? pair.verb;
	const resource = pair.resource;
	const table = flagTableFor(verb, resource);
	// A flag's value may come before the resource (`search --state AC`).
	const valueTable =
		resource === undefined
			? { ...scanFlagTableForWord(infos, rawVerb), ...table }
			: table;
	const result = (
		position: CompletionQueryResult["position"],
		candidates: CompletionCandidate[],
		files?: boolean,
	): CompletionQueryResult => ({
		tokens: [...inputTokens],
		current,
		position,
		...(files ? { files: true } : {}),
		candidates: candidates.filter((c) => c.value.startsWith(current)),
	});

	// The value of a string flag: `--state ` or `--state=AC`.
	if (pendingFlag !== undefined) {
		return result(
			"value",
			enumValues(valueTable[pendingFlag]).map((value) => ({
				value,
				kind: "value",
			})),
		);
	}
	const eq = current.match(/^--([^=]+)=(.*)$/);
	if (eq) {
		const [, name] = eq;
		const candidates: CompletionCandidate[] = enumValues(valueTable[name]).map(
			(value) => ({ value: `--${name}=${value}`, kind: "value" }),
		);
		return result("value", candidates);
	}
	if (current.startsWith("-")) {
		return result("flag", flagCandidates(valueTable));
	}

	// At an empty cursor every applicable flag is valid too (#1194).
	const flagsAtEmpty = current === "" ? flagCandidates(valueTable) : [];
	if (positionals.length === 0) {
		return result("verb", [
			...infos.map((v) => ({
				value: v.verb,
				kind: "verb" as const,
				description: v.description,
			})),
			...flagsAtEmpty,
		]);
	}
	if (positionals.length === 1) {
		if (verb === "help") {
			return result(
				"resource",
				deriveHelpResources().map((r) => ({
					value: r.name,
					kind: "resource",
					description: r.description,
				})),
			);
		}
		// A multi-target alias (`rm`): the resources of every verb it names.
		const aliasTargets = infos.filter(
			(v) => rawVerb !== undefined && v.aliases.includes(rawVerb),
		);
		if (!infos.some((v) => v.verb === rawVerb) && aliasTargets.length > 1) {
			return result("resource", [
				...unique(aliasTargets.flatMap((v) => v.resources)).map((value) => ({
					value,
					kind: "resource" as const,
				})),
				...flagsAtEmpty,
			]);
		}
		// `run` takes a required file path as its first argument.
		if (verbInfo && (completesFiles(verbInfo) || verbInfo.verb === "run")) {
			return result("resource", flagsAtEmpty, true);
		}
		return result("resource", [
			...(verbInfo?.resources ?? []).map((value) => ({
				value,
				kind: "resource" as const,
			})),
			...flagsAtEmpty,
		]);
	}
	// `help <verb> ` offers its resources, `help <resource> ` the verbs that
	// take it — the forms `c8ctl help` resolves.
	if (verb === "help") {
		const topic = positionals[1] ?? "";
		const candidates: CompletionCandidate[] = [];
		if (positionals.length === 2) {
			// Every verb the word names (`rm` → remove and unload).
			const topicInfos = infos.filter(
				(v) =>
					v.verb === topic ||
					v.verb === resolveCommandWords(topic)?.verb ||
					v.aliases.includes(topic),
			);
			for (const value of unique(topicInfos.flatMap((v) => v.resources)))
				candidates.push({ value, kind: "resource" });
			const topicVerb = topicInfos[0]?.verb;
			// A plugin/extension topic is that namespace's help, not resource help.
			const ownedByNamespace = isPluginNamespace(topic);
			for (const v of infos) {
				if (
					!ownedByNamespace &&
					v.verb !== topicVerb &&
					v.resources.includes(topic) &&
					resolveCommandWords(topic, v.verb)?.verb === v.verb
				)
					candidates.push({
						value: v.verb,
						kind: "verb",
						description: v.description,
					});
			}
		}
		return result("argument", [...candidates, ...flagsAtEmpty]);
	}
	const canonical =
		resource !== undefined ? (RESOURCE_ALIASES[resource] ?? resource) : "";
	const words =
		positionals.length === 2
			? (verbInfo?.resourceWords[resource ?? ""] ??
				verbInfo?.resourceWords[canonical] ??
				[])
			: [];
	return result(
		"argument",
		[
			...words.map((value) => ({ value, kind: "word" as const })),
			...flagsAtEmpty,
		],
		verbInfo !== undefined && completesFiles(verbInfo),
	);
}

/** `completeTokens` for a whole command line (`--line`). */
export function completeLine(line: string): CompletionQueryResult {
	const { tokens, current } = splitCompletionLine(line);
	return completeTokens(tokens, current);
}
