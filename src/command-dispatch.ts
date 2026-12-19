/**
 * Registry-driven command dispatch map.
 *
 * Maps "verb:resource" keys to command handlers. For resourceless verbs
 * (deploy, run, watch, etc.), the key is "verb:".
 *
 * This replaces the ~1800-line if/else dispatch chain that previously
 * lived in index.ts.
 */

import { catalogCommand } from "./commands/catalog.ts";
import { clusterApiCommand } from "./commands/cluster-api.ts";
import {
	createClusterVariableCommand,
	deleteClusterVariableCommand,
	getClusterVariableCommand,
	listClusterVariablesCommand,
	searchClusterVariablesCommand,
	updateClusterVariableCommand,
} from "./commands/cluster-variables.ts";
import { completionCommand } from "./commands/completion.ts";
import { deployCommand } from "./commands/deploy.ts";
import {
	extensionAddCommand,
	extensionListCommand,
	extensionRemoveCommand,
	extensionSetEndpointCommand,
	extensionUnsetEndpointCommand,
	extensionUpdateCommand,
} from "./commands/extension.ts";
import { getFormCommand } from "./commands/forms.ts";
import { hubCommand } from "./commands/hub.ts";
import {
	assignFallbackCommand,
	assignGroupCommand,
	assignMappingRuleCommand,
	assignRoleCommand,
	assignUserCommand,
	createIdentityAuthorizationCommand,
	createIdentityGroupCommand,
	createIdentityMappingRuleCommand,
	createIdentityRoleCommand,
	createIdentityTenantCommand,
	createIdentityUserCommand,
	deleteIdentityAuthorizationCommand,
	deleteIdentityGroupCommand,
	deleteIdentityMappingRuleCommand,
	deleteIdentityRoleCommand,
	deleteIdentityTenantCommand,
	deleteIdentityUserCommand,
	getIdentityAuthorizationCommand,
	getIdentityGroupCommand,
	getIdentityMappingRuleCommand,
	getIdentityRoleCommand,
	getIdentityTenantCommand,
	getIdentityUserCommand,
	listAuthorizationsCommand,
	listGroupsCommand,
	listMappingRulesCommand,
	listRolesCommand,
	listTenantsCommand,
	listUsersCommand,
	searchIdentityAuthorizationsCommand,
	searchIdentityGroupsCommand,
	searchIdentityMappingRulesCommand,
	searchIdentityRolesCommand,
	searchIdentityTenantsCommand,
	searchIdentityUsersCommand,
	unassignFallbackCommand,
	unassignGroupCommand,
	unassignMappingRuleCommand,
	unassignRoleCommand,
	unassignUserCommand,
} from "./commands/identity.ts";
import { listIncidentsCommand } from "./commands/incidents.ts";
import {
	activateJobsCommand,
	completeJobCommand,
	failJobCommand,
	listJobsCommand,
	updateJobCommand,
} from "./commands/jobs.ts";
import { mcpProxyCommand } from "./commands/mcp-proxy.ts";
import {
	correlateMessageCommand,
	publishMessageCommand,
} from "./commands/messages.ts";
import { feedbackCommand, openAppCommand } from "./commands/open.ts";
import { doctorPluginCommand } from "./commands/plugins/doctor.ts";
import { downgradePluginCommand } from "./commands/plugins/downgrade.ts";
import { initPluginCommand } from "./commands/plugins/init.ts";
import { listPluginsCommand } from "./commands/plugins/list.ts";
import { loadPluginCommand } from "./commands/plugins/load.ts";
import { syncPluginsCommand } from "./commands/plugins/sync.ts";
import { unloadPluginCommand } from "./commands/plugins/unload.ts";
import { upgradePluginCommand } from "./commands/plugins/upgrade.ts";
import {
	deleteProcessDefinitionCommand,
	deleteResourceCommand,
	getProcessDefinitionCommand,
	listProcessDefinitionsCommand,
	resumeProcessDefinitionCommand,
	suspendProcessDefinitionCommand,
} from "./commands/process-definitions.ts";
import {
	awaitProcessInstanceCommand,
	cancelProcessInstanceCommand,
	createProcessInstanceCommand,
	getProcessInstanceCommand,
	listProcessInstancesCommand,
	migrateProcessInstanceCommand,
	modifyProcessInstanceCommand,
	resumeProcessInstanceCommand,
	suspendProcessInstanceCommand,
} from "./commands/process-instances.ts";
import {
	addProfileCommand,
	listProfileCommand,
	removeProfileCommand,
	whichProfileCommand,
} from "./commands/profiles.ts";
import { runCommand } from "./commands/run.ts";
import {
	searchElementInstancesCommand,
	searchIncidentsCommand,
	searchJobsCommand,
	searchMessageSubscriptionsCommand,
	searchProcessDefinitionsCommand,
	searchProcessInstancesCommand,
	searchUserTasksCommand,
	searchVariablesCommand,
	searchWaitStatesCommand,
} from "./commands/search.ts";
import { listSecretsCommand } from "./commands/secrets.ts";
import {
	outputCommand,
	useProfileCommand,
	useTenantCommand,
	whichOutputCommand,
} from "./commands/session.ts";
import { getTopologyCommand } from "./commands/topology.ts";
import {
	completeUserTaskCommand,
	listUserTasksCommand,
} from "./commands/user-tasks.ts";
import { setVariableCommand } from "./commands/variables.ts";
import { watchCommand } from "./commands/watch.ts";
import {
	type AnyCommandHandler,
	operationCommandEntries,
} from "./framework/index.ts";

/**
 * Dispatch map keyed by "verb:resource".
 * For resourceless verbs the key is "verb:" (empty resource).
 */
/**
 * `c8ctl complete --line|--tokens` with no resource (#1194). Not in
 * COMMAND_DISPATCH: `complete:` would also catch `complete <unknown resource>`
 * through the resource fallback, so `src/index.ts` routes it explicitly.
 */
export { completeQueryCommand } from "./commands/complete-query.ts";

export const COMMAND_DISPATCH: ReadonlyMap<string, AnyCommandHandler> = new Map<
	string,
	AnyCommandHandler
>([
	// ── Session / profile ──────────────────────────────────────────────
	["use:profile", useProfileCommand],
	["use:tenant", useTenantCommand],
	["output:", outputCommand],
	["list:profile", listProfileCommand],
	["add:profile", addProfileCommand],
	["remove:profile", removeProfileCommand],
	["which:profile", whichProfileCommand],
	["which:output", whichOutputCommand],

	// ── Plugins ────────────────────────────────────────────────────────
	["list:plugin", listPluginsCommand],
	["load:plugin", loadPluginCommand],
	["unload:plugin", unloadPluginCommand],
	["sync:plugin", syncPluginsCommand],
	["upgrade:plugin", upgradePluginCommand],
	["downgrade:plugin", downgradePluginCommand],
	["doctor:plugin", doctorPluginCommand],
	["init:plugin", initPluginCommand],

	// ── Process instances ──────────────────────────────────────────────
	["list:process-instance", listProcessInstancesCommand],
	["get:process-instance", getProcessInstanceCommand],
	["create:process-instance", createProcessInstanceCommand],
	["cancel:process-instance", cancelProcessInstanceCommand],
	["suspend:process-instance", suspendProcessInstanceCommand],
	["resume:process-instance", resumeProcessInstanceCommand],
	["suspend:process-definition", suspendProcessDefinitionCommand],
	["resume:process-definition", resumeProcessDefinitionCommand],
	["migrate:process-instance", migrateProcessInstanceCommand],
	["modify:process-instance", modifyProcessInstanceCommand],
	["await:process-instance", awaitProcessInstanceCommand],

	// ── Process definitions ────────────────────────────────────────────
	["list:process-definition", listProcessDefinitionsCommand],
	["get:process-definition", getProcessDefinitionCommand],

	// ── User tasks ─────────────────────────────────────────────────────
	["list:user-task", listUserTasksCommand],
	["complete:user-task", completeUserTaskCommand],

	// ── Incidents ──────────────────────────────────────────────────────
	["list:incident", listIncidentsCommand],
	// get / resolve incident: generated operations declared in the
	// registry (`resourceOperations`), added by operationCommandEntries().

	// ── Jobs ────────────────────────────────────────────────────────────
	["list:jobs", listJobsCommand],
	["activate:jobs", activateJobsCommand],
	["complete:job", completeJobCommand],
	["fail:job", failJobCommand],
	["update:job", updateJobCommand],

	// ── Cluster variables ──────────────────────────────────────────────
	["list:cluster-variable", listClusterVariablesCommand],
	["search:cluster-variable", searchClusterVariablesCommand],
	["get:cluster-variable", getClusterVariableCommand],
	["create:cluster-variable", createClusterVariableCommand],
	["update:cluster-variable", updateClusterVariableCommand],
	["delete:cluster-variable", deleteClusterVariableCommand],
	["delete:process-definition", deleteProcessDefinitionCommand],
	["delete:resource", deleteResourceCommand],

	// ── Messages ───────────────────────────────────────────────────────
	["publish:message", publishMessageCommand],
	["correlate:message", correlateMessageCommand],

	// ── Secrets ────────────────────────────────────────────────────────
	["list:secret", listSecretsCommand],

	// ── Topology / forms ───────────────────────────────────────────────
	["get:topology", getTopologyCommand],
	["get:form", getFormCommand],

	// ── Search ─────────────────────────────────────────────────────────
	["search:process-definition", searchProcessDefinitionsCommand],
	["search:process-instance", searchProcessInstancesCommand],
	["search:user-task", searchUserTasksCommand],
	["search:incident", searchIncidentsCommand],
	["search:jobs", searchJobsCommand],
	["search:variable", searchVariablesCommand],
	["search:user", searchIdentityUsersCommand],
	["search:role", searchIdentityRolesCommand],
	["search:group", searchIdentityGroupsCommand],
	["search:tenant", searchIdentityTenantsCommand],
	["search:authorization", searchIdentityAuthorizationsCommand],
	["search:mapping-rule", searchIdentityMappingRulesCommand],
	["search:wait-state", searchWaitStatesCommand],
	["search:element-instance", searchElementInstancesCommand],
	["search:message-subscription", searchMessageSubscriptionsCommand],

	// ── Identity: list ─────────────────────────────────────────────────
	["list:user", listUsersCommand],
	["list:role", listRolesCommand],
	["list:group", listGroupsCommand],
	["list:tenant", listTenantsCommand],
	["list:authorization", listAuthorizationsCommand],
	["list:mapping-rule", listMappingRulesCommand],

	// ── Identity: get ──────────────────────────────────────────────────
	["get:user", getIdentityUserCommand],
	["get:role", getIdentityRoleCommand],
	["get:group", getIdentityGroupCommand],
	["get:tenant", getIdentityTenantCommand],
	["get:authorization", getIdentityAuthorizationCommand],
	["get:mapping-rule", getIdentityMappingRuleCommand],

	// ── Identity: create ───────────────────────────────────────────────
	["create:user", createIdentityUserCommand],
	["create:role", createIdentityRoleCommand],
	["create:group", createIdentityGroupCommand],
	["create:tenant", createIdentityTenantCommand],
	["create:authorization", createIdentityAuthorizationCommand],
	["create:mapping-rule", createIdentityMappingRuleCommand],

	// ── Identity: delete ───────────────────────────────────────────────
	["delete:user", deleteIdentityUserCommand],
	["delete:role", deleteIdentityRoleCommand],
	["delete:group", deleteIdentityGroupCommand],
	["delete:tenant", deleteIdentityTenantCommand],
	["delete:authorization", deleteIdentityAuthorizationCommand],
	["delete:mapping-rule", deleteIdentityMappingRuleCommand],

	// ── Identity: assign / unassign ────────────────────────────────────
	["assign:role", assignRoleCommand],
	["assign:user", assignUserCommand],
	["assign:group", assignGroupCommand],
	["assign:mapping-rule", assignMappingRuleCommand],
	["unassign:role", unassignRoleCommand],
	["unassign:user", unassignUserCommand],
	["unassign:group", unassignGroupCommand],
	["unassign:mapping-rule", unassignMappingRuleCommand],
	// Fallbacks for unknown resource names — preserve the canonical
	// "Cannot (un)assign resource type: <name>" error from handleAssign.
	["assign:", assignFallbackCommand],
	["unassign:", unassignFallbackCommand],

	// ── Completion ─────────────────────────────────────────────────────
	// `completion` is resourceless in the registry; the handler branches
	// on ctx.resource (bash / zsh / fish / install).
	["completion:", completionCommand],

	// ── Variables ───────────────────────────────────────────────────────
	["set:variable", setVariableCommand],

	// ── Resourceless verbs ─────────────────────────────────────────────
	["deploy:", deployCommand],
	["run:", runCommand],
	["watch:", watchCommand],
	["open:", openAppCommand],
	["open:operate", openAppCommand],
	["open:tasklist", openAppCommand],
	["open:modeler", openAppCommand],
	["open:optimize", openAppCommand],
	["feedback:", feedbackCommand],
	["catalog:", catalogCommand],
	["mcp-proxy:", mcpProxyCommand],
	["cluster-api:", clusterApiCommand],
	["hub:", hubCommand],
	["extension:add", extensionAddCommand],
	["extension:list", extensionListCommand],
	["extension:update", extensionUpdateCommand],
	["extension:remove", extensionRemoveCommand],
	["extension:set-endpoint", extensionSetEndpointCommand],
	["extension:unset-endpoint", extensionUnsetEndpointCommand],

	// ── Generated operations declared in the registry ──────────────────
	...operationCommandEntries(),
]);
