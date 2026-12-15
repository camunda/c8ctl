/**
 * Help topic pages: `c8ctl help <topic>`. A leaf module, so the extension
 * registry (reserved names) and shell completion can use the topic names
 * without importing the help renderer.
 */
export const HELP_TOPICS: readonly { name: string; description: string }[] = [
	{
		name: "examples",
		description: "Examples (all, or `help examples <verb|plugin>`)",
	},
	{ name: "env", description: "Environment variables" },
	{ name: "agents", description: "Agent flags, JSON output, dry-run" },
	{ name: "resources", description: "Resource aliases (pi, pd, ut, …)" },
	{ name: "plugins", description: "Plugin management and loaded plugins" },
	{ name: "profiles", description: "Profile management" },
	{ name: "all", description: "The full reference" },
];

/** The names of every help topic, including the singular aliases. */
export function helpTopicNames(): string[] {
	return [...HELP_TOPICS.map((t) => t.name), "profile", "plugin"];
}
