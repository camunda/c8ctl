/**
 * Identity role commands — CLI bindings of the role services.
 */

import { defineServiceCommand } from "../framework/index.ts";
import {
	createRole,
	createRoleRequest,
	searchRoles,
	searchRolesRequest,
} from "../services/index.ts";

/** Table row of a role. */
function row(r: {
	roleId?: string | null;
	name?: string | null;
	description?: string | null;
}) {
	return {
		"Role ID": r.roleId ?? "",
		Name: r.name ?? "",
		Description: r.description ?? "",
	};
}

/**
 * List all roles
 */
export const listRolesCommand = defineServiceCommand("list", "role", {
	toInput: (flags, _args, scope) => ({
		roleId: flags.roleId,
		name: flags.name,
		limit: scope.limit,
	}),
	dryRun: { command: "list roles", request: searchRolesRequest },
	service: searchRoles,
	render: ({ items }) => ({
		kind: "list",
		items: items.map(row),
		emptyMessage: "No roles found",
	}),
});

/**
 * Search roles with filters
 */
export const searchIdentityRolesCommand = defineServiceCommand(
	"search",
	"role",
	{
		toInput: (flags, _args, scope) => ({
			roleId: flags.roleId,
			name: flags.name,
			limit: scope.limit,
		}),
		dryRun: { command: "search roles", request: searchRolesRequest },
		service: searchRoles,
		render: ({ items }) => ({
			kind: "list",
			items: items.map(row),
			emptyMessage: "No roles found",
		}),
	},
);

/**
 * Create a new role
 */
export const createIdentityRoleCommand = defineServiceCommand(
	"create",
	"role",
	{
		toInput: (flags) => ({
			roleId: flags.roleId ?? "",
			name: flags.name ?? "",
		}),
		dryRun: { command: "create role", request: createRoleRequest },
		service: createRole,
		render: (_result, input) => ({
			kind: "success",
			message: `Role '${input.name}' created`,
		}),
	},
);
