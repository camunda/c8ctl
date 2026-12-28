/**
 * Assignment commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import type { CommandDef } from "./common.ts";
import {
	ASSIGN_FLAGS,
	GET_GROUP_POSITIONALS,
	GET_MAPPING_RULE_POSITIONALS,
	GET_ROLE_POSITIONALS,
	GET_USER_POSITIONALS,
	UNASSIGN_FLAGS,
} from "./flags.ts";

export const ASSIGNMENT_COMMANDS = {
	assign: {
		description: "Assign resource to target",
		helpDescription:
			"Assign a resource to a target (--to-user, --to-group, etc.)",
		helpResource: "<resource> <id>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show assign command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl assign role admin --to-user=john",
				description: "Assign role to user",
			},
		],
		resources: ["role", "user", "group", "mapping-rule"],
		flags: { ...ASSIGN_FLAGS },
		resourcePositionals: {
			role: GET_ROLE_POSITIONALS,
			user: GET_USER_POSITIONALS,
			group: GET_GROUP_POSITIONALS,
			"mapping-rule": GET_MAPPING_RULE_POSITIONALS,
		},
	},

	unassign: {
		description: "Unassign resource from target",
		helpDescription:
			"Unassign a resource from a target (--from-user, --from-group, etc.)",
		helpResource: "<resource> <id>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show unassign command with all flags",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl unassign role admin --from-user=john",
				description: "Unassign role from user",
			},
		],
		resources: ["role", "user", "group", "mapping-rule"],
		flags: { ...UNASSIGN_FLAGS },
		resourcePositionals: {
			role: GET_ROLE_POSITIONALS,
			user: GET_USER_POSITIONALS,
			group: GET_GROUP_POSITIONALS,
			"mapping-rule": GET_MAPPING_RULE_POSITIONALS,
		},
	},
} satisfies Record<string, CommandDef>;
