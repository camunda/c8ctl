/**
 * Help and version commands.
 *
 * The entry point: the help surfaces live in `./help/` —
 * `top-level.ts` (root help, full help, topic pages), `command.ts`
 * (per-verb and per-command help), `api.ts` (cluster-api, hub and
 * extension vocabulary help), `version.ts` (version and compatibility
 * labels) and `shared.ts` (shared formatting).
 */

export {
	apiDetailJson,
	apiEntryJson,
	reachableExtensions,
	showApiHelp,
	showClusterApiHelp,
	showConsoleHelp,
	showExtensionHelp,
	showHubHelp,
} from "./help/api.ts";
export {
	resolvePluginSections,
	showCommandHelp,
	showVerbResources,
} from "./help/command.ts";
export type { RootHelpJson } from "./help/shared.ts";
export {
	buildRootHelpJson,
	HELP_COMMAND_GROUPS,
	HELP_TOPICS,
	ROOT_HELP_BUDGET_BYTES,
	renderExamplesTopic,
	renderHelpTopic,
	renderRootHelp,
	showFullHelp,
	showHelp,
} from "./help/top-level.ts";
export {
	addedInLine,
	getVersion,
	showVersion,
	sinceText,
} from "./help/version.ts";
