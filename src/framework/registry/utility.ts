/**
 * Utility commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import {
	clusterApiOperationWords,
	clusterApiResources,
	consoleApiCatalog,
	hubApiCatalog,
} from "../../utils/index.ts";
import {
	CLUSTER_API_FLAGS,
	CONSOLE_FLAGS,
	clusterApiDocsNotes,
	consoleDocsNotes,
	HUB_FLAGS,
	hubDocsNotes,
} from "./api-catalog.ts";
import type { CommandDef, PositionalDef } from "./common.ts";

export const UTILITY_COMMANDS = {
	completion: {
		description: "Generate shell completion script",
		helpResource: "bash|zsh|fish|install",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl completion bash",
				description: "Generate bash completion script",
			},
			{
				command: "c8ctl completion install",
				description:
					"Auto-detect shell and install completions (auto-refreshes on upgrade)",
			},
			{
				command: "c8ctl completion install --shell zsh",
				description: "Install completions for a specific shell",
			},
		],
		resources: ["bash", "zsh", "fish", "install"],
		// `--shell` only applies to `completion install` — declared once in
		// `resourceFlags.install` so it triggers an unknown-flag warning when
		// passed to other resources (e.g. `completion zsh --shell bash`).
		// Stage 2 of the argv parser only parses the requested resource's
		// bucket, so on other resources the flag is reported as unknown and
		// ignored — the warning is the user-facing signal.
		flags: {},
		resourceFlags: {
			install: {
				shell: {
					type: "string" as const,
					description: "Shell to install completions for (bash, zsh, fish)",
				},
			},
		},
	},

	extension: {
		description: "Add, list, update or remove runtime OpenAPI extensions",
		helpResource: "add|list|update|remove|set-endpoint|unset-endpoint",
		helpDescription:
			"Manage runtime extensions: point c8ctl at an OpenAPI spec (URL, file, or a path on the profile's host) to get a command namespace for its API",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command:
					"c8ctl extension add billing --spec https://billing.example.com/openapi.json",
				description: "Add an extension from an OpenAPI spec URL",
			},
			{
				command: "c8ctl billing invoices list",
				description: "Run a command of an extension",
			},
			{
				command:
					"c8ctl extension set-endpoint billing --profile prod --base-url https://billing.example.com/api",
				description: "Point one profile at its own endpoint for an extension",
			},
		],
		resources: [
			"add",
			"list",
			"update",
			"remove",
			"set-endpoint",
			"unset-endpoint",
		],
		flags: {},
		resourceFlags: {
			add: {
				spec: {
					type: "string" as const,
					description:
						"OpenAPI spec (JSON or YAML): an http(s) URL, a file, or a root-relative path (/…) on the profile's host",
					required: true,
					rejectEmpty: true,
				},
				"base-url": {
					type: "string" as const,
					description:
						"Where the API is (default: the spec's servers[0].url); a root-relative path for a profile-relative spec",
					rejectEmpty: true,
				},
				operator: {
					type: "boolean" as const,
					description:
						"Deprecated, no effect: operator operations are always cached; pass --operator when you run one",
				},
				force: {
					type: "boolean" as const,
					description: "Replace an installed extension of the same name",
				},
			},
			list: {
				check: {
					type: "boolean" as const,
					description: "Check each spec for upstream changes",
				},
				"all-profiles": {
					type: "boolean" as const,
					description: "Show every profile's endpoint for each extension",
				},
			},
			update: {
				all: {
					type: "boolean" as const,
					description: "Update every installed extension",
				},
			},
			remove: {},
			"set-endpoint": {
				"base-url": {
					type: "string" as const,
					description:
						"The extension API for this profile: an http(s) URL, or a root-relative path (/…) on the profile's host",
					rejectEmpty: true,
				},
				clientId: { type: "string" as const, description: "OAuth client ID" },
				clientSecret: {
					type: "string" as const,
					description: "OAuth client secret",
				},
				audience: { type: "string" as const, description: "OAuth audience" },
				oAuthUrl: { type: "string" as const, description: "OAuth token URL" },
				scope: {
					type: "string" as const,
					description: "OAuth scope (space-separated)",
				},
				username: {
					type: "string" as const,
					description: "Basic authentication username",
				},
				password: {
					type: "string" as const,
					description: "Basic authentication password",
				},
				header: {
					type: "string" as const,
					multiple: true,
					description:
						'Custom HTTP header for this endpoint (format: "Name: value", repeatable)',
				},
				"no-auth": {
					type: "boolean" as const,
					description: "Send no credentials to this endpoint",
				},
			},
			"unset-endpoint": {},
		},
		resourcePositionals: {
			"set-endpoint": [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
			"unset-endpoint": [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
			add: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
			update: [
				{ name: "name", required: false },
			] as const satisfies readonly PositionalDef[],
			remove: [
				{ name: "name", required: true },
			] as const satisfies readonly PositionalDef[],
		},
		helpNotes: [
			"An extension's commands run as 'c8ctl <name> <resource> <verb>'; run",
			"'c8ctl <name> --help' for the list.",
			"",
			"Which profile and endpoint a call uses:",
			"  1. The selected profile (--profile, else the active profile), when it",
			"     has its own endpoint for the extension ('extension set-endpoint');",
			"     its credentials are the entry's own, else the profile's.",
			"  2. Otherwise a profile-relative spec (/…) goes to the selected",
			"     profile's host (else the profile it was added with), with that",
			"     profile's auth.",
			"  3. Otherwise a URL or file spec goes to its own API, with the auth of",
			"     --profile, else of the profile it was added with (not the active one).",
			"'extension list' shows the profile it was added with ('Added with') and,",
			"for the selected profile, the effective profile and endpoint.",
		],
	},

	"cluster-api": {
		description:
			"Call any Orchestration Cluster API operation (generated from the SDK)",
		helpResource: "<command> [args]",
		errorsNameResource: false,
		helpDescription:
			"Call any Orchestration Cluster API operation; run 'c8ctl cluster-api --help' for the list",
		hasDetailedHelp: true,
		helpFooterLabel: "List every Orchestration Cluster API command",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl cluster-api process-instance get 2251799813685249",
				description: "Call an API operation directly (JSON output)",
			},
			{
				command: "c8ctl cluster-api refresh --ref stable/8.9",
				description:
					"Pick up operations of a newer Camunda release without upgrading c8ctl",
			},
		],
		resources: clusterApiResources(),
		resourceWords: clusterApiOperationWords(),
		flags: CLUSTER_API_FLAGS,
		helpNotes: [
			"Run 'c8ctl cluster-api --help' for every generated command,",
			"'c8ctl cluster-api <resource> <verb> --help' for one command, and",
			"'c8ctl cluster-api catalog' for the catalog as JSON.",
			"'c8ctl cluster-api refresh [--ref <ref> | --spec <file|url> | --from-cluster]'",
			"picks up operations of a newer API spec; '--reset' restores the SDK catalog.",
		],
		docsNotes: clusterApiDocsNotes(),
	},

	hub: {
		description:
			"Call any Camunda Hub Public API operation (generated from the SDK)",
		helpResource: "<command> [args]",
		errorsNameResource: false,
		helpDescription:
			"Call any Camunda Hub Public API operation; run 'c8ctl hub --help' for the list",
		hasDetailedHelp: true,
		helpFooterLabel: "List every Camunda Hub Public API command",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl hub workspaces search --body '{}'",
				description: "Call a Camunda Hub API operation (JSON output)",
			},
			{
				command:
					"CAMUNDA_HUB_ADDRESS=https://hub.camunda.io CAMUNDA_CONSOLE_CLIENT_ID=<id> CAMUNDA_CONSOLE_CLIENT_SECRET=<secret> CAMUNDA_OAUTH_URL=https://login.cloud.camunda.io/oauth/token CAMUNDA_CONSOLE_OAUTH_AUDIENCE=api.cloud.camunda.io c8ctl hub info get",
				description:
					"Call SaaS Hub with the organization API client block from Console",
			},
		],
		resources: hubApiCatalog.resources(),
		resourceWords: hubApiCatalog.operationWords(),
		flags: HUB_FLAGS,
		helpNotes: [
			"Run 'c8ctl hub --help' for every generated command,",
			"'c8ctl hub <resource> <verb> --help' for one command, and",
			"'c8ctl hub catalog' for the catalog as JSON.",
			"'c8ctl hub refresh --spec <file|url>' picks up operations of a newer",
			"Hub spec; '--reset' restores the SDK catalog.",
			"Configure Hub with CAMUNDA_HUB_ADDRESS (SaaS: https://hub.camunda.io)",
			"and the organization API client block from Console's Organization > API",
			"page (CAMUNDA_CONSOLE_CLIENT_ID, CAMUNDA_CONSOLE_CLIENT_SECRET,",
			"CAMUNDA_OAUTH_URL, CAMUNDA_CONSOLE_OAUTH_AUDIENCE). Without it, Hub",
			"falls back to CAMUNDA_CLIENT_ID/SECRET and CAMUNDA_HUB_TOKEN_AUDIENCE.",
		],
		docsNotes: hubDocsNotes(),
	},

	console: {
		description:
			"Call any Camunda Console API operation (generated from the SDK)",
		helpResource: "<command> [args]",
		errorsNameResource: false,
		helpDescription:
			"Call any Camunda Console API operation; run 'c8ctl console --help' for the list",
		hasDetailedHelp: true,
		helpFooterLabel: "List every Camunda Console API command",
		mutating: true,
		requiresResource: false,
		helpExamples: [
			{
				command: "c8ctl console clusters get",
				description: "List the clusters of the organization (JSON output)",
			},
			{
				command:
					"CAMUNDA_CONSOLE_CLIENT_ID=<id> CAMUNDA_CONSOLE_CLIENT_SECRET=<secret> c8ctl console cluster get <clusterUuid>",
				description: "Call Console with a Console API client",
			},
		],
		resources: consoleApiCatalog.resources(),
		resourceWords: consoleApiCatalog.operationWords(),
		flags: CONSOLE_FLAGS,
		helpNotes: [
			"Run 'c8ctl console --help' for every generated command,",
			"'c8ctl console <resource> <verb> --help' for one command, and",
			"'c8ctl console catalog' for the catalog as JSON.",
			"Configure Console with environment variables only (no profile):",
			"CAMUNDA_CONSOLE_CLIENT_ID and CAMUNDA_CONSOLE_CLIENT_SECRET, a Console",
			"API client (token audience api.cloud.camunda.io). CAMUNDA_CONSOLE_BASE_URL",
			"overrides the Console API address.",
		],
		docsNotes: consoleDocsNotes(),
	},

	"mcp-proxy": {
		description: "Start a STDIO to remote HTTP MCP proxy server",
		helpDescription:
			"Start a STDIO MCP proxy (bridges local MCP clients to remote Camunda 8)",
		helpResource: "[mcp-path]",
		hasDetailedHelp: true,
		helpFooterLabel: "Show mcp-proxy setup and usage",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {
			"poll-interval": {
				type: "string",
				description:
					"Seconds between polls of the remote tool list; on change, MCP clients are notified (default: 15, 0 disables)",
			},
		},
		helpNotes: [
			"MCP paths:",
			"  /mcp/cluster      Cluster administration tools (default)",
			"  /mcp/processes    Process execution tools",
			"",
			"Connection (highest precedence first):",
			"  1. --profile <name>          A saved c8ctl or Modeler profile; after",
			"     'c8ctl auth login', requests carry the user's token",
			"  2. The active session profile (c8ctl use profile <name>)",
			"  3. Environment variables     CAMUNDA_BASE_URL or CAMUNDA_REST_ADDRESS,",
			"     plus CAMUNDA_AUTH_STRATEGY (NONE/BASIC/OAUTH) and the credential",
			"     variables below",
			"  4. The default 'local' profile (http://localhost:8080/v2, demo/demo)",
		],
	},

	feedback: {
		description: "Open the feedback page to report issues or request features",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {},
	},

	catalog: {
		description: "Show every command as one catalog (for agents)",
		helpDescription:
			"Show every command (built-ins, plugins, cluster-api, hub, extensions) as one catalog; use --json",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {
			namespace: {
				type: "string",
				description:
					"Only this namespace: built-in, plugins, cluster-api, hub, or an extension name",
			},
			resource: {
				type: "string",
				description: "Only commands on this resource (any alias)",
			},
			operator: {
				type: "boolean",
				description:
					"Include extension operations marked operator-audience (hidden by default)",
			},
		},
		helpExamples: [
			{
				command: "c8ctl catalog --json",
				description: "Every command as JSON",
			},
			{
				command: "c8ctl catalog --json --namespace built-in --resource pi",
				description: "Built-in commands on process instances",
			},
		],
	},

	help: {
		description: "Show help",
		helpResource: "[command]",
		helpDescription: "Show help (run 'c8ctl help <command>' for details)",
		mutating: false,
		requiresResource: false,
		resources: [],
		flags: {
			output: {
				type: "string",
				description:
					'Output format for this help invocation: "json" or "text" (does not persist; --json takes precedence)',
			},
		},
		aliases: ["menu"],
	},

	which: {
		description: "Show active profile or output mode",
		mutating: false,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl which profile",
				description: "Show currently active profile",
			},
			{
				command: "c8ctl which output",
				description: "Show current output mode",
			},
		],
		resources: ["profile", "output"],
		flags: {},
	},
} satisfies Record<string, CommandDef>;
