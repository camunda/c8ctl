/**
 * Operational commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import type { CommandDef } from "./common.ts";

export const OPERATIONAL_COMMANDS = {
	watch: {
		description: "Watch files for changes and auto-deploy",
		helpDescription: "Watch files for changes and auto-deploy",
		helpResource: "[path...]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show watch command with all flags",
		mutating: false,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl watch ./src",
				description: "Watch directory for changes",
			},
		],
		resources: [],
		flags: {
			force: {
				type: "boolean",
				description: "Continue watching after all deployment errors",
			},
			extensions: {
				type: "string",
				description:
					"Comma-separated list of additional file extensions to watch (merged with defaults, e.g. .md,.txt)",
			},
			"all-extensions": {
				type: "boolean",
				description: "Watch all server-supported file extensions",
			},
			project: {
				type: "boolean",
				description:
					"Watch and deploy the entire Camunda project (requires camunda.json or .process-application marker)",
			},
			"process-application": {
				type: "boolean",
				description: "Alias for --project (deprecated)",
			},
			pa: {
				type: "boolean",
				description: "Alias for --project (deprecated)",
			},
		},
		aliases: ["w"],
	},

	open: {
		description: "Open Camunda web application in browser",
		helpDescription: "Open Camunda web app in browser",
		helpResource: "<app>",
		hasDetailedHelp: true,
		helpFooterLabel: "Show open command with all apps",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl open operate",
				description: "Open Camunda Operate in browser",
			},
			{
				command: "c8ctl open tasklist",
				description: "Open Camunda Tasklist in browser",
			},
			{
				command: "c8ctl open operate --profile=prod",
				description: "Open Operate using a specific profile",
			},
		],
		resources: ["operate", "tasklist", "modeler", "optimize"],
		flags: {},
	},
} satisfies Record<string, CommandDef>;
