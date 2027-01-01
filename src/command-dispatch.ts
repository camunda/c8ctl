/**
 * Registry-driven command dispatch map.
 *
 * Maps "verb:resource" keys to command handlers. For resourceless verbs
 * (deploy, run, watch, etc.), the key is "verb:".
 *
 * This replaces the ~1800-line if/else dispatch chain that previously
 * lived in index.ts.
 */

import {
	type AnyCommandHandler,
	deprecatedCommandEntries,
	operationCommandEntries,
} from "./framework/index.ts";

/**
 * Loads a command handler on demand. Handlers are imported only when their
 * command runs (#1494), so a run evaluates only the command it executes
 * instead of every command module.
 */
export type CommandLoader = () => Promise<AnyCommandHandler>;

/**
 * `c8ctl complete --line|--tokens` with no resource (#1194). Not in
 * COMMAND_DISPATCH: `complete:` would also catch `complete <unknown resource>`
 * through the resource fallback, so `src/index.ts` routes it explicitly.
 */
export { completeQueryCommand } from "./commands/complete-query.ts";

/**
 * Dispatch map keyed by "verb:resource".
 * For resourceless verbs the key is "verb:" (empty resource).
 * Each value is a loader: the command module is imported on first use.
 */
export const COMMAND_DISPATCH: ReadonlyMap<string, CommandLoader> = new Map<
	string,
	CommandLoader
>([
	// ── Session / profile ──────────────────────────────────────────────
	[
		"use:profile",
		() => import("./commands/session.ts").then((m) => m.useProfileCommand),
	],
	[
		"use:tenant",
		() => import("./commands/session.ts").then((m) => m.useTenantCommand),
	],
	[
		"output:",
		() => import("./commands/session.ts").then((m) => m.outputCommand),
	],
	[
		"list:profile",
		() => import("./commands/profiles.ts").then((m) => m.listProfileCommand),
	],
	[
		"add:profile",
		() => import("./commands/profiles.ts").then((m) => m.addProfileCommand),
	],
	[
		"remove:profile",
		() => import("./commands/profiles.ts").then((m) => m.removeProfileCommand),
	],
	[
		"which:profile",
		() => import("./commands/profiles.ts").then((m) => m.whichProfileCommand),
	],
	[
		"which:output",
		() => import("./commands/session.ts").then((m) => m.whichOutputCommand),
	],

	// ── Plugins ────────────────────────────────────────────────────────
	[
		"list:plugin",
		() =>
			import("./commands/plugins/list.ts").then((m) => m.listPluginsCommand),
	],
	[
		"load:plugin",
		() => import("./commands/plugins/load.ts").then((m) => m.loadPluginCommand),
	],
	[
		"unload:plugin",
		() =>
			import("./commands/plugins/unload.ts").then((m) => m.unloadPluginCommand),
	],
	[
		"sync:plugin",
		() =>
			import("./commands/plugins/sync.ts").then((m) => m.syncPluginsCommand),
	],
	[
		"upgrade:plugin",
		() =>
			import("./commands/plugins/upgrade.ts").then(
				(m) => m.upgradePluginCommand,
			),
	],
	[
		"downgrade:plugin",
		() =>
			import("./commands/plugins/downgrade.ts").then(
				(m) => m.downgradePluginCommand,
			),
	],
	[
		"doctor:plugin",
		() =>
			import("./commands/plugins/doctor.ts").then((m) => m.doctorPluginCommand),
	],
	[
		"init:plugin",
		() => import("./commands/plugins/init.ts").then((m) => m.initPluginCommand),
	],

	// ── Process instances ──────────────────────────────────────────────
	[
		"list:process-instance",
		() =>
			import("./commands/process-instances.ts").then(
				(m) => m.listProcessInstancesCommand,
			),
	],
	[
		"get:process-instance",
		() =>
			import("./commands/process-instances.ts").then(
				(m) => m.getProcessInstanceCommand,
			),
	],
	[
		"create:process-instance",
		() =>
			import("./commands/process-instances.ts").then(
				(m) => m.createProcessInstanceCommand,
			),
	],
	[
		"suspend:process-definition",
		() =>
			import("./commands/process-definitions.ts").then(
				(m) => m.suspendProcessDefinitionCommand,
			),
	],
	[
		"resume:process-definition",
		() =>
			import("./commands/process-definitions.ts").then(
				(m) => m.resumeProcessDefinitionCommand,
			),
	],
	[
		"migrate:process-instance",
		() =>
			import("./commands/process-instances.ts").then(
				(m) => m.migrateProcessInstanceCommand,
			),
	],
	[
		"modify:process-instance",
		() =>
			import("./commands/process-instances.ts").then(
				(m) => m.modifyProcessInstanceCommand,
			),
	],
	[
		"await:process-instance",
		() =>
			import("./commands/process-instances.ts").then(
				(m) => m.awaitProcessInstanceCommand,
			),
	],

	// ── Process definitions ────────────────────────────────────────────
	[
		"list:process-definition",
		() =>
			import("./commands/process-definitions.ts").then(
				(m) => m.listProcessDefinitionsCommand,
			),
	],
	[
		"get:process-definition",
		() =>
			import("./commands/process-definitions.ts").then(
				(m) => m.getProcessDefinitionCommand,
			),
	],

	// ── User tasks ─────────────────────────────────────────────────────
	[
		"list:user-task",
		() =>
			import("./commands/user-tasks.ts").then((m) => m.listUserTasksCommand),
	],

	// ── Incidents ──────────────────────────────────────────────────────
	[
		"list:incident",
		() => import("./commands/incidents.ts").then((m) => m.listIncidentsCommand),
	],
	// get / resolve incident: generated operations declared in the
	// registry (`resourceOperations`), added by operationCommandEntries().

	// ── Jobs ────────────────────────────────────────────────────────────
	[
		"list:jobs",
		() => import("./commands/jobs.ts").then((m) => m.listJobsCommand),
	],
	[
		"activate:jobs",
		() => import("./commands/jobs.ts").then((m) => m.activateJobsCommand),
	],
	[
		"update:job",
		() => import("./commands/jobs.ts").then((m) => m.updateJobCommand),
	],

	// ── Cluster variables ──────────────────────────────────────────────
	[
		"list:cluster-variable",
		() =>
			import("./commands/cluster-variables.ts").then(
				(m) => m.listClusterVariablesCommand,
			),
	],
	[
		"search:cluster-variable",
		() =>
			import("./commands/cluster-variables.ts").then(
				(m) => m.searchClusterVariablesCommand,
			),
	],
	[
		"get:cluster-variable",
		() =>
			import("./commands/cluster-variables.ts").then(
				(m) => m.getClusterVariableCommand,
			),
	],
	[
		"create:cluster-variable",
		() =>
			import("./commands/cluster-variables.ts").then(
				(m) => m.createClusterVariableCommand,
			),
	],
	[
		"update:cluster-variable",
		() =>
			import("./commands/cluster-variables.ts").then(
				(m) => m.updateClusterVariableCommand,
			),
	],
	[
		"delete:cluster-variable",
		() =>
			import("./commands/cluster-variables.ts").then(
				(m) => m.deleteClusterVariableCommand,
			),
	],
	[
		"delete:process-definition",
		() =>
			import("./commands/process-definitions.ts").then(
				(m) => m.deleteProcessDefinitionCommand,
			),
	],
	[
		"delete:resource",
		() =>
			import("./commands/process-definitions.ts").then(
				(m) => m.deleteResourceCommand,
			),
	],

	// ── Messages ───────────────────────────────────────────────────────
	[
		"publish:message",
		() => import("./commands/messages.ts").then((m) => m.publishMessageCommand),
	],
	[
		"correlate:message",
		() =>
			import("./commands/messages.ts").then((m) => m.correlateMessageCommand),
	],

	// ── Secrets ────────────────────────────────────────────────────────
	[
		"list:secret",
		() => import("./commands/secrets.ts").then((m) => m.listSecretsCommand),
	],

	// ── Topology / forms ───────────────────────────────────────────────
	[
		"get:form",
		() => import("./commands/forms.ts").then((m) => m.getFormCommand),
	],

	// ── Search ─────────────────────────────────────────────────────────
	[
		// The cross-resource search, `search <text>` (#1674): the fallback
		// for a positional that is not a search resource.
		"search:",
		() => import("./commands/search-text.ts").then((m) => m.searchTextCommand),
	],
	[
		"search:variable",
		() => import("./commands/search.ts").then((m) => m.searchVariablesCommand),
	],
	[
		"search:role",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.searchIdentityRolesCommand,
			),
	],
	[
		"search:group",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.searchIdentityGroupsCommand,
			),
	],
	[
		"search:tenant",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.searchIdentityTenantsCommand,
			),
	],
	[
		"search:authorization",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.searchIdentityAuthorizationsCommand,
			),
	],
	[
		"search:mapping-rule",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.searchIdentityMappingRulesCommand,
			),
	],
	[
		"search:wait-state",
		() => import("./commands/search.ts").then((m) => m.searchWaitStatesCommand),
	],
	[
		"search:element-instance",
		() =>
			import("./commands/search.ts").then(
				(m) => m.searchElementInstancesCommand,
			),
	],
	[
		"search:message-subscription",
		() =>
			import("./commands/search.ts").then(
				(m) => m.searchMessageSubscriptionsCommand,
			),
	],

	// ── Identity: list ─────────────────────────────────────────────────
	[
		"list:user",
		() => import("./commands/identity.ts").then((m) => m.listUsersCommand),
	],
	[
		"list:role",
		() => import("./commands/identity.ts").then((m) => m.listRolesCommand),
	],
	[
		"list:group",
		() => import("./commands/identity.ts").then((m) => m.listGroupsCommand),
	],
	[
		"list:tenant",
		() => import("./commands/identity.ts").then((m) => m.listTenantsCommand),
	],
	[
		"list:authorization",
		() =>
			import("./commands/identity.ts").then((m) => m.listAuthorizationsCommand),
	],
	[
		"list:mapping-rule",
		() =>
			import("./commands/identity.ts").then((m) => m.listMappingRulesCommand),
	],

	// ── Identity: get ──────────────────────────────────────────────────

	// ── Identity: create ───────────────────────────────────────────────
	[
		"create:user",
		() =>
			import("./commands/identity.ts").then((m) => m.createIdentityUserCommand),
	],
	[
		"create:role",
		() =>
			import("./commands/identity.ts").then((m) => m.createIdentityRoleCommand),
	],
	[
		"create:group",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.createIdentityGroupCommand,
			),
	],
	[
		"create:tenant",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.createIdentityTenantCommand,
			),
	],
	[
		"create:authorization",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.createIdentityAuthorizationCommand,
			),
	],
	[
		"create:mapping-rule",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.createIdentityMappingRuleCommand,
			),
	],

	// ── Identity: delete ───────────────────────────────────────────────

	// ── Identity: assign / unassign ────────────────────────────────────
	[
		"assign:role",
		() => import("./commands/identity.ts").then((m) => m.assignRoleCommand),
	],
	[
		"assign:user",
		() => import("./commands/identity.ts").then((m) => m.assignUserCommand),
	],
	[
		"assign:group",
		() => import("./commands/identity.ts").then((m) => m.assignGroupCommand),
	],
	[
		"assign:mapping-rule",
		() =>
			import("./commands/identity.ts").then((m) => m.assignMappingRuleCommand),
	],
	[
		"unassign:role",
		() => import("./commands/identity.ts").then((m) => m.unassignRoleCommand),
	],
	[
		"unassign:user",
		() => import("./commands/identity.ts").then((m) => m.unassignUserCommand),
	],
	[
		"unassign:group",
		() => import("./commands/identity.ts").then((m) => m.unassignGroupCommand),
	],
	[
		"unassign:mapping-rule",
		() =>
			import("./commands/identity.ts").then(
				(m) => m.unassignMappingRuleCommand,
			),
	],
	// Fallbacks for unknown resource names — preserve the canonical
	// "Cannot (un)assign resource type: <name>" error from handleAssign.
	[
		"assign:",
		() => import("./commands/identity.ts").then((m) => m.assignFallbackCommand),
	],
	[
		"unassign:",
		() =>
			import("./commands/identity.ts").then((m) => m.unassignFallbackCommand),
	],

	// ── Completion ─────────────────────────────────────────────────────
	// `completion` is resourceless in the registry; the handler branches
	// on ctx.resource (bash / zsh / fish / install).
	[
		"completion:",
		() => import("./commands/completion.ts").then((m) => m.completionCommand),
	],

	// ── Variables ───────────────────────────────────────────────────────
	[
		"set:variable",
		() => import("./commands/variables.ts").then((m) => m.setVariableCommand),
	],

	// ── Resourceless verbs ─────────────────────────────────────────────
	[
		"deploy:",
		() => import("./commands/deploy.ts").then((m) => m.deployCommand),
	],
	["run:", () => import("./commands/run.ts").then((m) => m.runCommand)],
	["watch:", () => import("./commands/watch.ts").then((m) => m.watchCommand)],
	["open:", () => import("./commands/open.ts").then((m) => m.openAppCommand)],
	[
		"open:operate",
		() => import("./commands/open.ts").then((m) => m.openAppCommand),
	],
	[
		"open:tasklist",
		() => import("./commands/open.ts").then((m) => m.openAppCommand),
	],
	[
		"open:modeler",
		() => import("./commands/open.ts").then((m) => m.openAppCommand),
	],
	[
		"open:optimize",
		() => import("./commands/open.ts").then((m) => m.openAppCommand),
	],
	[
		"feedback:",
		() => import("./commands/open.ts").then((m) => m.feedbackCommand),
	],
	[
		"catalog:",
		() => import("./commands/catalog.ts").then((m) => m.catalogCommand),
	],
	[
		"mcp-proxy:",
		() => import("./commands/mcp-proxy.ts").then((m) => m.mcpProxyCommand),
	],
	[
		"cluster-api:",
		() => import("./commands/cluster-api.ts").then((m) => m.clusterApiCommand),
	],
	["hub:", () => import("./commands/hub.ts").then((m) => m.hubCommand)],
	[
		"console:",
		() => import("./commands/console.ts").then((m) => m.consoleCommand),
	],
	[
		"auth:login",
		() => import("./commands/auth.ts").then((m) => m.authLoginCommand),
	],
	[
		"auth:logout",
		() => import("./commands/auth.ts").then((m) => m.authLogoutCommand),
	],
	[
		"extension:add",
		() => import("./commands/extension.ts").then((m) => m.extensionAddCommand),
	],
	[
		"extension:list",
		() => import("./commands/extension.ts").then((m) => m.extensionListCommand),
	],
	[
		"extension:update",
		() =>
			import("./commands/extension.ts").then((m) => m.extensionUpdateCommand),
	],
	[
		"extension:remove",
		() =>
			import("./commands/extension.ts").then((m) => m.extensionRemoveCommand),
	],
	[
		"extension:set-endpoint",
		() =>
			import("./commands/extension.ts").then(
				(m) => m.extensionSetEndpointCommand,
			),
	],
	[
		"extension:unset-endpoint",
		() =>
			import("./commands/extension.ts").then(
				(m) => m.extensionUnsetEndpointCommand,
			),
	],

	// ── Generated operations declared in the registry ──────────────────
	...operationCommandEntries().map(
		([key, handler]): [string, CommandLoader] => [key, async () => handler],
	),

	// ── Deprecated forms declared in the registry ──────────────────────
	// Each runs its replacement's handler (e.g. `search pi` runs
	// `list pi --state=any`) after a deprecation notice on stderr.
	...deprecatedCommandEntries().map(
		({ key, replacementKey, wrap }): [string, CommandLoader] => [
			key,
			async () => {
				const load = COMMAND_DISPATCH.get(replacementKey);
				if (!load) {
					throw new Error(`No handler for ${replacementKey}`);
				}
				return wrap(await load());
			},
		],
	),
]);
