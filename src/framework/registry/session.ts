/**
 * Session commands of the command registry. A new command's declaration goes in
 * the module of its group; `command-registry.ts` assembles the modules.
 */

import type { CommandDef, PositionalDef } from "./common.ts";

export const SESSION_COMMANDS = {
	auth: {
		description: "Log in to Camunda in the browser, or log out",
		helpResource: "login|logout",
		mutating: true,
		requiresResource: true,
		helpExamples: [
			{
				command: "c8ctl auth login https://camunda.example.com",
				description: "Log in to a cluster in the browser",
			},
			{ command: "c8ctl auth login", description: "Log in to SaaS Hub" },
			{ command: "c8ctl auth logout", description: "Remove every login" },
		],
		resources: ["login", "logout"],
		flags: {},
		resourceFlags: {
			login: {
				client: {
					type: "string" as const,
					description:
						"ID of the login client, when the component offers several",
					rejectEmpty: true,
				},
				insecure: {
					type: "boolean" as const,
					description:
						"Allow http for a host other than localhost (does not make an issuer trusted)",
				},
				port: {
					type: "string" as const,
					description:
						"Fixed local port for the login callback (default: a free one from 28160 to 28164)",
					rejectEmpty: true,
				},
			},
			logout: {},
		},
		resourcePositionals: {
			login: [
				{ name: "url", required: false },
			] as const satisfies readonly PositionalDef[],
			logout: [
				{ name: "url", required: false },
			] as const satisfies readonly PositionalDef[],
		},
		helpNotes: [
			"'auth login <url>' uses the profile with this base URL (the path counts,",
			"a trailing /v2 does not) and creates one if there is none. --profile",
			"selects a profile by name. Without a URL, it logs in to SaaS Hub.",
			"'auth logout' without a URL removes every login.",
			"",
			"Commands that use a profile with a login send the user's token to the",
			"cluster, also when the profile has other credentials. If the login",
			"gives no token, they fail: log in again, or log out to use the",
			"profile's other credentials. 'hub' does not use logins yet.",
			"",
			"For a Self-Managed issuer that c8ctl does not know, 'auth login' shows",
			"the issuer and the host and asks if you trust them. --yes does not",
			"answer this. Without a terminal, add them to auth-hosts.json in the",
			"c8ctl data directory first:",
			'  {"allowedHosts": {"<issuer>": ["<host>:<port>"]}}',
		],
	},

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
