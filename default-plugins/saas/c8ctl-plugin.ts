/**
 * c8ctl-plugin-saas
 *
 * Log in to Camunda SaaS as a user. `login` gets the Hub token; with
 * `--cluster` it gets the token of one cluster instead. A command against a
 * SaaS cluster profile without credentials logs in to that cluster on
 * demand, so `--cluster` is only needed to log in ahead of time.
 *
 * Usage:
 *   c8ctl saas login [--stage prod|int|dev] [--cluster <profile or cluster URL>] [--no-browser]
 *   c8ctl saas logout
 *   c8ctl saas status
 */

import { resolveClusterConfig } from "../../src/core/config.ts";
import type {} from "../../src/core/runtime.ts";
import {
	browserLogin,
	deleteAllTokens,
	isSaasStage,
	listTokens,
	parseSaasClusterUrl,
	type SaasLoginTarget,
	type SaasStage,
	saasStageConfig,
	saasTokenDir,
	saasUserClusterOf,
	writeToken,
} from "../../src/core/saas-login.ts";
import type {
	PluginCommands,
	PluginCtx,
	PluginMetadata,
} from "../../src/framework/plugins/plugin-loader.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;

const logger = () => c8ctl.getLogger();

/** The stage and target of a login, from the flags. */
function loginTarget(flags: Record<string, unknown>): {
	stage: SaasStage;
	target: SaasLoginTarget;
} {
	const cluster = flags.cluster;
	if (typeof cluster === "string" && cluster.trim()) {
		const found =
			parseSaasClusterUrl(cluster) ??
			saasUserClusterOf(resolveClusterConfig(cluster));
		if (!found) {
			throw new Error(
				`'${cluster}' is neither a SaaS cluster URL nor a SaaS profile without credentials.`,
			);
		}
		return {
			stage: found.stage,
			target: { kind: "cluster", clusterId: found.clusterId },
		};
	}
	const stage = flags.stage ?? "prod";
	if (!isSaasStage(stage)) {
		throw new Error(`Unknown stage '${String(stage)}'. Use prod, int or dev.`);
	}
	return { stage, target: { kind: "hub" } };
}

async function login(flags: Record<string, unknown>): Promise<void> {
	const { stage, target } = loginTarget(flags);
	const config = saasStageConfig(stage);
	const token = await browserLogin({
		config,
		target,
		open: flags["no-browser"] !== true,
	});
	writeToken(saasTokenDir(), stage, target, token);
	logger().success(
		target.kind === "hub"
			? `Logged in to SaaS (${stage}) for Hub`
			: `Logged in to SaaS (${stage}) for cluster ${target.clusterId}`,
	);
}

async function logout(): Promise<void> {
	deleteAllTokens(saasTokenDir());
	logger().success("Logged out of SaaS: removed all stored tokens");
}

async function status(): Promise<void> {
	const rows = listTokens(saasTokenDir()).map((token) => ({
		stage: token.stage,
		token: token.kind === "hub" ? "hub" : `cluster ${token.clusterId}`,
		accessTokenExpires: new Date(token.expiresAt * 1000).toISOString(),
	}));
	const log = logger();
	if (log.mode === "json") log.json(rows);
	else if (rows.length === 0) log.info("Not logged in to SaaS.");
	else log.table(rows);
}

const SUBCOMMANDS: Record<
	string,
	(flags: Record<string, unknown>) => Promise<void>
> = { login, logout, status };

async function saasHandler(
	args: string[] | undefined,
	flags?: Record<string, unknown>,
	_ctx?: PluginCtx,
): Promise<void> {
	const sub = args?.[0];
	const run = sub ? SUBCOMMANDS[sub] : undefined;
	if (!run) {
		const lead = sub
			? `Unknown subcommand '${sub}'.`
			: "c8ctl saas requires a subcommand.";
		logger().error(`${lead} Available: ${Object.keys(SUBCOMMANDS).join(", ")}`);
		process.exitCode = 1;
		return;
	}
	try {
		await run(flags ?? {});
	} catch (error) {
		logger().error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

export const metadata = {
	name: "saas",
	description: "Log in to Camunda SaaS as a user",
	commands: {
		saas: {
			description: "Log in to Camunda SaaS as a user (Hub and cluster tokens)",
			subcommands: [
				{
					name: "login",
					description:
						"Log in with the browser: Hub, or one cluster with --cluster",
				},
				{ name: "logout", description: "Remove all stored SaaS tokens" },
				{
					name: "status",
					description: "Show which stages and clusters have a token",
				},
			],
			examples: [
				{ command: "c8ctl saas login", description: "Log in to Hub on SaaS" },
				{
					command: "c8ctl saas login --cluster my-saas-profile",
					description: "Log in to the cluster of a profile ahead of time",
				},
				{ command: "c8ctl saas status", description: "Show the stored tokens" },
			],
		},
	},
} as const satisfies PluginMetadata;

export const commands = {
	saas: {
		flags: {
			stage: {
				type: "string",
				description: "SaaS stage of the Hub login: prod (default), int or dev",
			},
			cluster: {
				type: "string",
				description:
					"Log in to this cluster only: a profile name or a SaaS cluster URL",
			},
			"no-browser": {
				type: "boolean",
				description: "Print the login URL but do not open the browser",
			},
		},
		handler: saasHandler,
	},
} satisfies PluginCommands;
