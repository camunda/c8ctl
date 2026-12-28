/**
 * Session commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import type { CommandDef, PositionalDef } from "./common.ts";

export const SESSION_COMMANDS = {
	use: {
		description: "Set active profile or tenant",
		helpResource: "profile|tenant",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl use profile prod", description: "Set active profile" },
			{
				command: "c8ctl use tenant --none",
				description: "Clear active tenant",
			},
		],
		resources: ["profile", "tenant"],
		flags: {
			none: {
				type: "boolean",
				description: "Clear active profile/tenant",
			},
		},
		resourcePositionals: {
			profile: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
			tenant: [
				{ name: "tenantId", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	output: {
		description: "Show or set output format",
		helpResource: "[json|text]",
		mutating: false,
		requiresResource: false,
		helpExamples: [
			{ command: "c8ctl output json", description: "Switch to JSON output" },
		],
		resources: ["json", "text"],
		flags: {},
	},
} satisfies Record<string, CommandDef>;
