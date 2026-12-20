/**
 * Profile & plugin management commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import type { CommandDef, PositionalDef } from "./common.ts";
import { PROFILE_CONNECTION_FLAGS } from "./flags.ts";

export const PROFILE_PLUGIN_COMMANDS = {
	add: {
		description: "Add a profile",
		mutating: false,
		requiresResource: true,
		resources: ["profile"],
		flags: { ...PROFILE_CONNECTION_FLAGS },
		resourcePositionals: {
			profile: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	remove: {
		description: "Remove a profile",
		helpResource: "profile <name>",
		helpDescription: "Remove a profile (alias: rm)",
		mutating: false,
		requiresResource: true,
		resources: ["profile"],
		flags: {
			none: {
				type: "boolean",
				description: "Clear active profile",
			},
		},
		aliases: ["rm"],
		resourcePositionals: {
			profile: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	load: {
		description: "Load a c8ctl plugin",
		helpResource: "plugin [name|--from url]",
		helpDescription: "Load a c8ctl plugin (npm registry or URL)",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl load plugin my-plugin",
				description: "Load plugin from npm registry",
			},
			{
				command: "c8ctl load plugin --from https://github.com/org/plugin",
				description: "Load plugin from URL",
			},
		],
		resources: ["plugin"],
		flags: {
			from: {
				type: "string",
				description: "Load plugin from URL",
			},
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "package", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	unload: {
		description: "Unload a c8ctl plugin",
		helpResource: "plugin <name>",
		helpDescription: "Unload a c8ctl plugin (npm uninstall wrapper)",
		mutating: false,
		requiresResource: true,
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Remove an unregistered plugin, or unload while the store holds unregistered plugins",
			},
		},
		aliases: ["rm"],
		resourcePositionals: {
			plugin: [
				{ name: "package", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	upgrade: {
		description: "Upgrade a plugin",
		helpResource: "plugin <name> [version]",
		helpDescription: "Upgrade a plugin (respects source type)",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl upgrade plugin my-plugin",
				description: "Upgrade plugin to latest version",
			},
			{
				command: "c8ctl upgrade plugin my-plugin 1.2.3",
				description: "Upgrade plugin to a specific version (source-aware)",
			},
		],
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "package", required: true },
				{ name: "version", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	downgrade: {
		description: "Downgrade a plugin to a specific version",
		helpResource: "plugin <name> <version>",
		mutating: false,
		requiresResource: true,
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "package", required: true },
				{ name: "version", required: true },
			] as const satisfies readonly PositionalDef[],
		},
	},

	sync: {
		description: "Synchronize plugins",
		helpDescription: "Synchronize plugins from registry (rebuild/reinstall)",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{ command: "c8ctl sync plugin", description: "Synchronize plugins" },
		],
		resources: ["plugin"],
		flags: {
			force: {
				type: "boolean",
				description:
					"Modify the plugin store even while it holds unregistered plugins",
			},
		},
	},

	init: {
		description:
			"Create a new plugin from the TypeScript or JavaScript template",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl init plugin my-plugin",
				description: "Create new plugin from template (c8ctl-plugin-my-plugin)",
			},
			{
				command: "c8ctl init plugin my-plugin --js",
				description:
					"Create a JavaScript plugin type-checked with // @ts-check",
			},
		],
		resources: ["plugin"],
		flags: {
			js: {
				type: "boolean",
				description:
					"Scaffold a JavaScript plugin (// @ts-check, no build step) instead of TypeScript",
			},
		},
		resourcePositionals: {
			plugin: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
		},
	},

	doctor: {
		description: "Diagnose plugin loading state and collisions",
		helpDescription:
			"Surface plugin-loading collisions detected at startup (#363). Reports loaded plugins with their command names, and any first-registration-wins drops (plugin-name or command-name).",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl doctor plugin",
				description: "List loaded plugins and any load-time collisions",
			},
			{
				command: "c8ctl doctor plugin --json",
				description: "Machine-readable doctor output",
			},
		],
		resources: ["plugin"],
		flags: {},
	},
} satisfies Record<string, CommandDef>;
