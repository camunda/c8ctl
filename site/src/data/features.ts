// Feature groups; commands and claims are taken from the repo README.
// Use `alpha: true` for a whole item, or "(4.8 alpha)" in the body for part of it.
export interface Feature {
	title: string;
	body: string;
	alpha?: boolean;
}
export interface FeatureGroup {
	title: string;
	features: Feature[];
}

export const featureGroups: FeatureGroup[] = [
	{
		title: "Getting started",
		features: [
			{ title: "Guided setup", body: "`c8ctl setup` scaffolds a blueprint project, deploys an example process and starts it; `--remove` undoes it." },
			{ title: "Preflight checks", body: "Setup verifies your environment first and tells you how to fix what is missing.", alpha: true },
			{ title: "Camunda Modeler", body: "`c8ctl modeler install`, `update` and `uninstall` manage Desktop Modeler from the terminal." },
			{ title: "Short help for humans and agents", body: "`c8ctl help` is a short overview with topic pages: `examples`, `env`, `agents`, `resources`, `plugins`, `all`.", alpha: true },
		],
	},
	{
		title: "Runtime operations",
		features: [
			{ title: "Process instances", body: "Suspend, resume, migrate and modify instances. Start at a given element with `create pi --startElementId` (4.8 alpha)." },
			{ title: "Process definitions", body: "Suspend and resume definitions. Delete definitions and deployed resources (4.8 alpha)." },
			{ title: "Element-template migration", body: "`element-template update` and `change` migrate elements, with a bundled AI Agent v1 to v2 recipe." },
			{ title: "Generated API commands", body: "Commands generated from the API specs, including `c8ctl hub` for the Hub Public API, cluster variables, secret references and more searches.", alpha: true },
		],
	},
	{
		title: "AI & agents",
		features: [
			{ title: "Agent skills", body: "`c8ctl skills install` adds Camunda AI coding skills to your agent; `list` and `uninstall` manage them." },
			{ title: "MCP, installed", body: "`c8ctl mcp install` wires the Camunda MCP server into your AI harness (Claude, Copilot and more)." },
			{ title: "Chat and MCP proxy", body: "`c8ctl chat` talks to your cluster through the cluster's MCP tools; the MCP proxy forwards remote tool changes.", alpha: true },
			{ title: "Agent flags", body: "`--dry-run` previews API requests, `--fields` filters output columns, and JSON help exposes the full command surface." },
		],
	},
	{
		title: "Local cluster (c8run)",
		features: [
			{ title: "No Docker required", body: "`c8ctl cluster start` runs a local Camunda 8 with version aliases and `--port`." },
			{ title: "Physical tenants and secrets", body: "Manage isolated local physical tenants and connector secrets (values are never stored by c8ctl)." },
			{ title: "Reliable lifecycle", body: "Stop/start is based on live pidfile detection, and interrupted c8run downloads resume." },
		],
	},
	{
		title: "Config, plugins & output",
		features: [
			{ title: "Profiles", body: "Multiple cluster profiles, imported read-only from Camunda Modeler; `CAMUNDA_REST_ADDRESS` and `CAMUNDA_AUTH_STRATEGY` are read from the environment." },
			{ title: "Plugins and extensions", body: "Setup, modeler, skills, mcp, bpmn, feel, chat and more are default plugins; `c8ctl extension add` turns any OpenAPI spec into commands." },
			{ title: "Output", body: "Text or JSON output; `--quiet` silences chatter and `--json` stays machine-readable." },
			{ title: "Shell completion", body: "bash, zsh and fish completions that refresh on upgrade." },
		],
	},
];
