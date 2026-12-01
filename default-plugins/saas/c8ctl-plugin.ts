/**
 * c8ctl-plugin-saas (prototype)
 *
 * Log in to Camunda SaaS as a person (Auth0 device code) and use that login
 * for read-only calls.
 *
 * Usage:
 *   c8ctl saas login|logout|status|token [--stage prod|int|dev]
 *   c8ctl saas orgs|clusters|hub [--org <id>] [--stage prod|int|dev]
 *   c8ctl saas <resource> <verb> [args] [--input <json|@file>] [--dry-run]
 *     every Hub Public API v2 operation, generated from @camunda8/hub-api
 */

import { spawn } from "node:child_process";
import type {} from "../../src/core/runtime.ts";
import type {
	PluginCommands,
	PluginCtx,
	PluginMetadata,
} from "../../src/framework/plugins/plugin-loader.ts";
import { apiGet, resolveOrg } from "./api.ts";
import {
	type AuthCfg,
	getAccessToken,
	pollForToken,
	requestDeviceCode,
	toStored,
} from "./auth.ts";
import {
	dryRunPreview,
	type HubCommand,
	hubResources,
	matchHubCommand,
	operationInput,
	runHubCommand,
} from "./hubops.ts";
import { defaultOrgId, isRecord } from "./jwt.ts";
import { hubPublicClient } from "./publicapi.ts";
import {
	clientIdFor,
	parseStage,
	STAGES,
	type Stage,
	type StageConfig,
	withHubOverride,
} from "./stages.ts";
import { deleteToken, readToken, tokenDir, writeToken } from "./tokens.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;

export interface SaasCmdCtx {
	stage: Stage;
	cfg: StageConfig;
	dir: string;
	flags: Record<string, unknown>;
	ctx: PluginCtx | undefined;
}

/** clientId resolves on first use: a fresh token needs no client id. */
export function authCfg(stage: Stage): AuthCfg {
	const { auth0Domain, audience } = STAGES[stage];
	return {
		auth0Domain,
		audience,
		get clientId() {
			return clientIdFor(stage);
		},
	};
}

const logger = () => c8ctl.getLogger();
const nowSec = () => Math.floor(Date.now() / 1000);

function openBrowser(url: string): void {
	const [cmd, args] =
		process.platform === "darwin"
			? ["open", [url]]
			: process.platform === "win32"
				? ["cmd", ["/c", "start", '""', url]]
				: ["xdg-open", [url]];
	try {
		const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
		child.on("error", () => {}); // the URL is printed anyway
		child.unref();
	} catch {
		// ignore: the URL is printed anyway
	}
}

async function login(c: SaasCmdCtx): Promise<void> {
	const cfg = authCfg(c.stage);
	const dc = await requestDeviceCode(cfg);
	const log = logger();
	log.info(`Open ${dc.verification_uri_complete}`, { stream: "stderr" });
	log.info(`Code: ${dc.user_code}`, { stream: "stderr" });
	if (c.flags["no-browser"] !== true) openBrowser(dc.verification_uri_complete);
	const resp = await pollForToken(cfg, dc);
	const token = toStored(resp, nowSec());
	writeToken(c.dir, c.stage, token);
	if (log.mode === "json") {
		log.json({
			stage: c.stage,
			sub: token.sub,
			email: token.email,
			expires_at: token.expires_at,
		});
	} else {
		log.success(
			`Logged in to SaaS (${c.stage}) as ${token.email ?? token.sub}`,
		);
	}
}

async function logout(c: SaasCmdCtx): Promise<void> {
	const removed = deleteToken(c.dir, c.stage);
	logger().info(
		removed
			? `Logged out of SaaS (${c.stage})`
			: `Not logged in to SaaS (${c.stage})`,
	);
}

async function status(c: SaasCmdCtx): Promise<void> {
	const rows = (["prod", "int", "dev"] as const).map((stage) => {
		const t = readToken(c.dir, stage);
		return {
			stage,
			loggedIn: Boolean(t),
			user: t ? (t.email ?? t.sub) : "",
			expiresAt: t ? new Date(t.expires_at * 1000).toISOString() : "",
		};
	});
	const log = logger();
	if (log.mode === "json") log.json(rows);
	else log.table(rows);
}

const accessToken = (c: SaasCmdCtx) =>
	getAccessToken(c.dir, c.stage, authCfg(c.stage));

async function token(c: SaasCmdCtx): Promise<void> {
	logger().output(await accessToken(c));
}

/** Text mode: id + name (+ extra) per row. JSON mode: the API data as is. */
function render(
	data: unknown,
	extra?: (row: Record<string, unknown>) => object,
) {
	const log = logger();
	if (log.mode === "json") return log.json(data);
	const rows = (Array.isArray(data) ? data : []).filter(isRecord);
	if (rows.length === 0) return log.info("Nothing found.");
	log.table(
		rows.map((row) => ({
			id: row.uuid ?? row.id,
			name: row.name,
			...extra?.(row),
		})),
	);
}

async function orgs(c: SaasCmdCtx): Promise<void> {
	const tok = await accessToken(c);
	const data = await apiGet(
		`${c.cfg.accounts}/api/organizations/my`,
		tok,
		c.stage,
	);
	const def = defaultOrgId(tok);
	const marked = Array.isArray(data)
		? data.map((org) =>
				isRecord(org) ? { ...org, default: (org.uuid ?? org.id) === def } : org,
			)
		: data;
	render(marked, (row) => ({ default: row.default ? "*" : "" }));
}

async function clusters(c: SaasCmdCtx): Promise<void> {
	const tok = await accessToken(c);
	const org = encodeURIComponent(resolveOrg(c.flags.org, tok));
	render(
		await apiGet(`${c.cfg.console}/api/orgs/${org}/clusters`, tok, c.stage),
	);
}

async function hub(c: SaasCmdCtx): Promise<void> {
	const tok = await accessToken(c);
	const org = encodeURIComponent(resolveOrg(c.flags.org, tok));
	render(
		await apiGet(
			`${c.cfg.hub}/api/internal/organizations/${org}/projects`,
			tok,
			c.stage,
		),
	);
}

/** Text mode: a table of the result items; anything else as JSON. */
function renderHubResult(result: unknown): void {
	const log = logger();
	const items =
		isRecord(result) && Array.isArray(result.items)
			? result.items
			: Array.isArray(result)
				? result
				: undefined;
	if (result === undefined || result === null || result === "") {
		log.success("Done.");
	} else if (log.mode === "json" || !items) {
		log.json(result);
	} else if (items.length === 0) {
		log.info("Nothing found.");
	} else {
		log.table(items.filter(isRecord).map(scalarColumns));
	}
}

/** Keep the scalar fields of a row; nested objects do not fit a table. */
function scalarColumns(row: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(row).filter(([, v]) => v === null || typeof v !== "object"),
	);
}

/** A generated Hub Public API v2 command, called with the user's login token. */
async function hubOperation(
	c: SaasCmdCtx,
	cmd: HubCommand,
	positionals: string[],
): Promise<void> {
	const input = operationInput(cmd, positionals, c.flags.input);
	if (c.ctx?.dryRun) {
		logger().json(dryRunPreview(cmd, input, c.cfg.hub));
		return;
	}
	const client = hubPublicClient(c.cfg.hub, await accessToken(c));
	renderHubResult(await runHubCommand(client, cmd, input));
}

const SUBCOMMANDS: Record<string, (c: SaasCmdCtx) => Promise<void>> = {
	login,
	logout,
	status,
	token,
	orgs,
	clusters,
	hub,
};

async function saasHandler(
	args: string[] | undefined,
	flags?: Record<string, unknown>,
	ctx?: PluginCtx,
): Promise<void> {
	const sub = args?.[0];
	const named = sub ? SUBCOMMANDS[sub] : undefined;
	const generated = named ? undefined : matchHubCommand(args ?? []);
	const run =
		named ??
		(generated &&
			((c: SaasCmdCtx) => hubOperation(c, generated.cmd, generated.rest)));
	if (!run) {
		const lead = sub
			? `Unknown subcommand '${sub}'.`
			: "c8ctl saas requires a subcommand.";
		const available = [
			...Object.keys(SUBCOMMANDS),
			...hubResources().map((r) => r.name),
		];
		logger().info(`${lead} Available: ${available.join(", ")}`);
		logger().info("Run 'c8ctl saas --help' for full usage.");
		process.exitCode = 1;
		return;
	}
	try {
		const stage = parseStage(flags?.stage);
		await run({
			stage,
			cfg: withHubOverride(STAGES[stage]),
			dir: tokenDir(c8ctl.getUserDataDir()),
			flags: flags ?? {},
			ctx,
		});
	} catch (error) {
		logger().error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

// ---------------------------------------------------------------------------
// Plugin API
// ---------------------------------------------------------------------------

export const metadata = {
	name: "saas",
	description: "Log in to Camunda SaaS as a user (prototype)",
	commands: {
		saas: {
			description:
				"Log in to Camunda SaaS; call the Hub Public API v2 with your login",
			subcommands: [
				{ name: "login", description: "Log in with the browser (device code)" },
				{ name: "logout", description: "Forget the login of a stage" },
				{ name: "status", description: "Show login state of all stages" },
				{ name: "token", description: "Print a valid access token" },
				{ name: "orgs", description: "List your organisations" },
				{ name: "clusters", description: "List clusters of an organisation" },
				{
					name: "hub",
					description: "List Hub projects of an organisation (internal API)",
				},
				...hubResources(),
			],
			examples: [
				{ command: "c8ctl saas login", description: "Log in to SaaS prod" },
				{
					command: "c8ctl saas projects search",
					description: "Hub projects via the Public API v2, with your login",
				},
				{
					command: "c8ctl saas project get <projectKey> --dry-run",
					description: "Show the request without sending it",
				},
				{
					command:
						'c8ctl saas project update <projectKey> --input \'{"name":"New"}\'',
					description: "Path parameters are positional; the rest is --input",
				},
				{
					command: "c8ctl saas login --stage int --no-browser",
					description: "Log in to int, open the URL yourself",
				},
				{ command: "c8ctl saas status", description: "Show login state" },
				{
					command: "c8ctl saas clusters",
					description: "Clusters of your default organisation",
				},
				{
					command: "c8ctl saas hub --org <id>",
					description: "Hub projects of an organisation",
				},
			],
		},
	},
} as const satisfies PluginMetadata;

export const commands = {
	saas: {
		flags: {
			stage: {
				type: "string",
				description: "SaaS stage: prod (default), int or dev",
			},
			org: {
				type: "string",
				description: "Organisation id (default: first org of your login)",
			},
			input: {
				type: "string",
				description:
					"Hub API operation input: JSON object or @file.json (query and body fields)",
			},
			"no-browser": {
				type: "boolean",
				description: "Do not open the browser on login",
			},
		},
		handler: saasHandler,
	},
} satisfies PluginCommands;
