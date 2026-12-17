/**
 * SaaS user login: Authorization Code with PKCE and a loopback redirect
 * (RFC 8252), with two kinds of tokens.
 *
 * - The Hub token (audience `hub.<stage domain>`) is for user calls to Hub.
 * - A cluster token (audience `orchestration.<stage domain>`) is bound to one
 *   cluster. The login sends `cluster_id=<cluster id>` to `/authorize`; Auth0
 *   keeps it with the refresh token and puts it into every access token of
 *   that refresh token. The cluster rejects a token for another cluster.
 *
 * Each token has its own refresh token, so no token on disk reaches more than
 * one cluster, and the Hub token reaches no cluster. Auth0 rotates refresh
 * tokens and revokes the whole family when an old one is used again, so a
 * refresh runs under a lock that all c8ctl processes share.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { C8ctlError } from "./c8ctl-error.ts";
import type { ClusterConfig } from "./config.ts";
import { getUserDataDir } from "./config.ts";
import { getLogger, isRecord } from "./logger.ts";

// ============================================================================
// Stages
// ============================================================================

export const SAAS_STAGES = ["prod", "int", "dev"] as const;
export type SaasStage = (typeof SAAS_STAGES)[number];

export function isSaasStage(value: unknown): value is SaasStage {
	return SAAS_STAGES.some((stage) => stage === value);
}

const STAGE_DOMAINS: Record<SaasStage, string> = {
	prod: "camunda.io",
	int: "ultrawombat.com",
	dev: "dev.ultrawombat.com",
};

const LOGIN_HOSTS: Record<SaasStage, string> = {
	prod: "weblogin.cloud.camunda.io",
	int: "weblogin.cloud.ultrawombat.com",
	dev: "weblogin.cloud.dev.ultrawombat.com",
};

export interface SaasStageConfig {
	readonly stage: SaasStage;
	/** Host of `/authorize` and `/oauth/token`. */
	readonly loginHost: string;
	/** Public client id of the c8ctl user login. */
	readonly clientId: string;
	readonly hubAudience: string;
	readonly clusterAudience: string;
}

/**
 * The login configuration of a stage. The client id comes from
 * `C8CTL_SAAS_CLIENT_ID` until the Auth0 client exists on every stage;
 * `C8CTL_SAAS_LOGIN_HOST` replaces the login host.
 */
export function saasStageConfig(
	stage: SaasStage,
	env: Readonly<Record<string, string | undefined>> = process.env,
): SaasStageConfig {
	const clientId = env.C8CTL_SAAS_CLIENT_ID?.trim();
	if (!clientId) {
		throw new C8ctlError(
			"invalid-input",
			`No client id for the SaaS user login on '${stage}'. Set C8CTL_SAAS_CLIENT_ID.`,
			{ field: "C8CTL_SAAS_CLIENT_ID" },
		);
	}
	const domain = STAGE_DOMAINS[stage];
	return {
		stage,
		loginHost: env.C8CTL_SAAS_LOGIN_HOST?.trim() || LOGIN_HOSTS[stage],
		clientId,
		hubAudience: `hub.${domain}`,
		clusterAudience: `orchestration.${domain}`,
	};
}

function stageOfDomain(domain: string): SaasStage | undefined {
	return SAAS_STAGES.find((stage) => STAGE_DOMAINS[stage] === domain);
}

const CLUSTER_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The stage and cluster id of a SaaS cluster URL
 * (`https://<region>.zeebe.<stage domain>/<cluster id>`), or `undefined` for
 * any other URL.
 */
export function parseSaasClusterUrl(
	url: string,
): { stage: SaasStage; clusterId: string } | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:") return undefined;
	const host = /^[a-z]+-\d+\.zeebe\.(.+)$/.exec(parsed.hostname);
	const stage = host ? stageOfDomain(host[1]) : undefined;
	const clusterId = parsed.pathname.split("/")[1]?.toLowerCase() ?? "";
	return stage && CLUSTER_ID.test(clusterId) ? { stage, clusterId } : undefined;
}

/** The stage of a Hub address (`https://hub.<stage domain>`). */
export function stageOfHubAddress(address: string): SaasStage | undefined {
	try {
		const host = /^hub\.(.+)$/.exec(new URL(address.trim()).hostname);
		return host ? stageOfDomain(host[1]) : undefined;
	} catch {
		return undefined;
	}
}

// ============================================================================
// Login targets and the authorize request
// ============================================================================

/** What a token is for: Hub, or one cluster. */
export type SaasLoginTarget =
	| { readonly kind: "hub" }
	| { readonly kind: "cluster"; readonly clusterId: string };

export interface Pkce {
	readonly verifier: string;
	readonly challenge: string;
	readonly state: string;
}

export function createPkce(
	random: (size: number) => Buffer = randomBytes,
): Pkce {
	const verifier = random(32).toString("base64url");
	return {
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
		state: random(16).toString("base64url"),
	};
}

export const SAAS_LOGIN_SCOPE = "openid offline_access";

/** The `/authorize` URL of a login for `target`. */
export function authorizeUrl({
	config,
	target,
	redirectUri,
	pkce,
}: {
	config: SaasStageConfig;
	target: SaasLoginTarget;
	redirectUri: string;
	pkce: Pkce;
}): string {
	const params = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: redirectUri,
		scope: SAAS_LOGIN_SCOPE,
		audience:
			target.kind === "hub" ? config.hubAudience : config.clusterAudience,
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		state: pkce.state,
	});
	if (target.kind === "cluster") params.set("cluster_id", target.clusterId);
	return `https://${config.loginHost}/authorize?${params}`;
}

// ============================================================================
// Loopback redirect
// ============================================================================

/** The redirect URIs of the Auth0 client allow these ports, in this order. */
export const LOOPBACK_PORTS = [28160, 28161, 28162, 28163, 28164] as const;
export const LOOPBACK_PATH = "/callback";

export interface Loopback {
	readonly redirectUri: string;
	/** The authorization code of the first callback with `state`. */
	readonly code: Promise<string>;
	close(): void;
}

function listen(server: Server, port: number): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const onError = (error: unknown) => {
			server.off("listening", onListening);
			if (isRecord(error) && error.code === "EADDRINUSE") resolve(false);
			else reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve(true);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, "127.0.0.1");
	});
}

const PAGE = (text: string) =>
	`<!doctype html><meta charset="utf-8"><title>c8ctl</title><p>${text}</p>`;

/**
 * Listen on the first free loopback port for the redirect of one login.
 * Rejects `code` on an error redirect or after `timeoutMs`.
 */
export async function startLoopback({
	state,
	ports = LOOPBACK_PORTS,
	timeoutMs = 300_000,
}: {
	state: string;
	ports?: readonly number[];
	timeoutMs?: number;
}): Promise<Loopback> {
	let settle: { ok: (code: string) => void; fail: (e: Error) => void } = {
		ok: () => {},
		fail: () => {},
	};
	const code = new Promise<string>((ok, fail) => {
		settle = { ok, fail };
	});
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (
			url.pathname !== LOOPBACK_PATH ||
			url.searchParams.get("state") !== state
		) {
			res.writeHead(404).end();
			return;
		}
		const error = url.searchParams.get("error");
		const received = url.searchParams.get("code");
		res.writeHead(error || !received ? 400 : 200, {
			"content-type": "text/html; charset=utf-8",
		});
		res.end(
			PAGE(
				error || !received
					? "Login failed. Go back to the terminal."
					: "You are logged in. You can close this tab.",
			),
		);
		if (received && !error) settle.ok(received);
		else
			settle.fail(
				new C8ctlError(
					"unauthorized",
					`The SaaS login failed: ${url.searchParams.get("error_description") ?? error ?? "no code"}.`,
				),
			);
	});
	let port: number | undefined;
	for (const candidate of ports) {
		if (await listen(server, candidate)) {
			port = candidate;
			break;
		}
	}
	if (port === undefined) {
		throw new C8ctlError(
			"connection-failed",
			`Cannot start the login callback: ports ${ports.join(", ")} on 127.0.0.1 are in use.`,
		);
	}
	const timer = setTimeout(
		() =>
			settle.fail(
				new C8ctlError(
					"unauthorized",
					"The SaaS login timed out. Run the command again.",
				),
			),
		timeoutMs,
	);
	const close = () => {
		clearTimeout(timer);
		server.close();
		server.closeAllConnections();
	};
	code.then(close, close);
	return {
		redirectUri: `http://127.0.0.1:${port}${LOOPBACK_PATH}`,
		code,
		close,
	};
}

// ============================================================================
// Token endpoint
// ============================================================================

export interface StoredToken {
	readonly access_token: string;
	readonly refresh_token: string;
	/** Epoch seconds. */
	readonly expires_at: number;
}

/** Kept well below LOCK_STALE_MS: a live refresh is never called stale. */
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

class InvalidGrantError extends Error {}

async function tokenRequest(
	config: SaasStageConfig,
	form: Record<string, string>,
	fetchImpl: typeof fetch,
	nowSec: number,
	previousRefreshToken?: string,
): Promise<StoredToken> {
	const res = await fetchImpl(`https://${config.loginHost}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			...form,
			client_id: config.clientId,
		}).toString(),
		redirect: "manual",
		signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
	});
	const body: unknown = await res.json().catch(() => undefined);
	if (!res.ok || !isRecord(body)) {
		const error =
			isRecord(body) && typeof body.error === "string"
				? body.error
				: `HTTP ${res.status}`;
		if (error === "invalid_grant") throw new InvalidGrantError(error);
		// The error description only: the response never carries a token here.
		throw new C8ctlError(
			"unauthorized",
			`The SaaS login token request failed (${error}).`,
		);
	}
	const refresh =
		typeof body.refresh_token === "string"
			? body.refresh_token
			: previousRefreshToken;
	if (
		typeof body.access_token !== "string" ||
		typeof body.expires_in !== "number" ||
		!refresh
	) {
		throw new C8ctlError(
			"unauthorized",
			"The SaaS login token response is incomplete (no access or refresh token).",
		);
	}
	return {
		access_token: body.access_token,
		refresh_token: refresh,
		expires_at: nowSec + body.expires_in,
	};
}

export function exchangeCode({
	config,
	code,
	pkce,
	redirectUri,
	fetch: fetchImpl = fetch,
	nowSec = Math.floor(Date.now() / 1000),
}: {
	config: SaasStageConfig;
	code: string;
	pkce: Pkce;
	redirectUri: string;
	fetch?: typeof fetch;
	nowSec?: number;
}): Promise<StoredToken> {
	return tokenRequest(
		config,
		{
			grant_type: "authorization_code",
			code,
			code_verifier: pkce.verifier,
			redirect_uri: redirectUri,
		},
		fetchImpl,
		nowSec,
	);
}

// ============================================================================
// Token store: <data dir>/saas/<stage>/hub.json and clusters/<id>.json
// ============================================================================

export function saasTokenDir(dataDir: string = getUserDataDir()): string {
	return join(dataDir, "saas");
}

function tokenFile(dir: string, stage: SaasStage, target: SaasLoginTarget) {
	if (target.kind === "hub") return join(dir, stage, "hub.json");
	// The id becomes a file name: only a cluster id may get there.
	if (!CLUSTER_ID.test(target.clusterId)) {
		throw new C8ctlError(
			"invalid-input",
			`'${target.clusterId}' is not a cluster id.`,
			{ field: "clusterId" },
		);
	}
	return join(dir, stage, "clusters", `${target.clusterId}.json`);
}

export function readToken(
	dir: string,
	stage: SaasStage,
	target: SaasLoginTarget,
): StoredToken | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(tokenFile(dir, stage, target), "utf8"));
	} catch {
		return undefined;
	}
	return isRecord(raw) &&
		typeof raw.access_token === "string" &&
		typeof raw.refresh_token === "string" &&
		typeof raw.expires_at === "number"
		? {
				access_token: raw.access_token,
				refresh_token: raw.refresh_token,
				expires_at: raw.expires_at,
			}
		: undefined;
}

export function writeToken(
	dir: string,
	stage: SaasStage,
	target: SaasLoginTarget,
	token: StoredToken,
): void {
	const file = tokenFile(dir, stage, target);
	mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(token), { mode: 0o600 });
	renameSync(tmp, file);
}

function deleteToken(
	dir: string,
	stage: SaasStage,
	target: SaasLoginTarget,
): void {
	rmSync(tokenFile(dir, stage, target), { force: true });
}

/** Remove every stored SaaS token, of every stage. */
export function deleteAllTokens(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}

export interface StoredTokenInfo {
	readonly stage: SaasStage;
	readonly kind: "hub" | "cluster";
	readonly clusterId?: string;
	/** Epoch seconds of the access token; the refresh token lives longer. */
	readonly expiresAt: number;
}

/** Which tokens are stored, without their contents. */
export function listTokens(dir: string): StoredTokenInfo[] {
	const names = (path: string) => {
		try {
			return readdirSync(path);
		} catch {
			return [];
		}
	};
	return SAAS_STAGES.flatMap((stage) => {
		const targets: SaasLoginTarget[] = [
			{ kind: "hub" },
			...names(join(dir, stage, "clusters"))
				.filter((name) => name.endsWith(".json"))
				.map((name) => name.slice(0, -".json".length))
				.filter((id) => CLUSTER_ID.test(id))
				.map((clusterId) => ({ kind: "cluster" as const, clusterId })),
		];
		return targets.flatMap((target) => {
			const token = readToken(dir, stage, target);
			return token
				? [
						{
							stage,
							kind: target.kind,
							...(target.kind === "cluster" && {
								clusterId: target.clusterId,
							}),
							expiresAt: token.expires_at,
						},
					]
				: [];
		});
	});
}

/** Refresh when fewer seconds than this are left. */
const REFRESH_MARGIN_SEC = 60;

/**
 * `staleMs` exceeds the token request timeout, so a live refresh never loses
 * its lock; `timeoutMs` exceeds `staleMs`, so a waiter outlives a lock that a
 * killed process left behind.
 */
export const LOCK_DEFAULTS = {
	staleMs: 30_000,
	retryMs: 100,
	timeoutMs: 40_000,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withTokenLock<T>(
	file: string,
	fn: () => Promise<T>,
	opts: Partial<typeof LOCK_DEFAULTS> = {},
): Promise<T> {
	const { staleMs, retryMs, timeoutMs } = { ...LOCK_DEFAULTS, ...opts };
	mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
	const lock = `${file}.lock`;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			closeSync(openSync(lock, "wx", 0o600));
			break;
		} catch (error) {
			if (!isRecord(error) || error.code !== "EEXIST") throw error;
		}
		try {
			if (Date.now() - statSync(lock).mtimeMs > staleMs) {
				rmSync(lock, { force: true });
				continue;
			}
		} catch {
			continue; // the lock went away between open and stat
		}
		if (Date.now() > deadline) {
			throw new C8ctlError(
				"data-dir-unavailable",
				`Timed out waiting for the SaaS token lock ${lock}.`,
				{ details: { path: lock } },
			);
		}
		await sleep(retryMs);
	}
	try {
		return await fn();
	} finally {
		rmSync(lock, { force: true });
	}
}

function notLoggedIn(stage: SaasStage, target: SaasLoginTarget): C8ctlError {
	const flag = stage === "prod" ? "" : ` --stage ${stage}`;
	return new C8ctlError(
		"unauthorized",
		target.kind === "hub"
			? `Not logged in to SaaS (${stage}). Run: c8ctl saas login${flag}`
			: `No SaaS user token for cluster ${target.clusterId} (${stage}). Run a command against the cluster in a terminal to log in.`,
	);
}

/**
 * A valid access token for `target`: the stored one, else one refreshed
 * with the stored refresh token (under the lock; the new refresh token
 * replaces the old one), else, if `login` is given, a new login.
 */
export async function getSaasAccessToken({
	dir,
	config,
	target,
	login,
	fetch: fetchImpl = fetch,
	now = () => Math.floor(Date.now() / 1000),
}: {
	dir: string;
	config: SaasStageConfig;
	target: SaasLoginTarget;
	login?: () => Promise<StoredToken>;
	fetch?: typeof fetch;
	now?: () => number;
}): Promise<string> {
	const { stage } = config;
	const fresh = (token: StoredToken | undefined) =>
		token && token.expires_at - now() >= REFRESH_MARGIN_SEC ? token : undefined;
	const stored = readToken(dir, stage, target);
	const valid = fresh(stored);
	if (valid) return valid.access_token;
	const refreshed = stored
		? await withTokenLock(tokenFile(dir, stage, target), async () => {
				// Read again under the lock: another process may have refreshed.
				const current = readToken(dir, stage, target);
				if (!current) return undefined;
				if (fresh(current)) return current;
				try {
					const next = await tokenRequest(
						config,
						{
							grant_type: "refresh_token",
							refresh_token: current.refresh_token,
						},
						fetchImpl,
						now(),
						current.refresh_token,
					);
					writeToken(dir, stage, target, next);
					return next;
				} catch (error) {
					if (!(error instanceof InvalidGrantError)) throw error;
					deleteToken(dir, stage, target);
					return undefined;
				}
			})
		: undefined;
	if (refreshed) return refreshed.access_token;
	if (!login) throw notLoggedIn(stage, target);
	const token = await login();
	writeToken(dir, stage, target, token);
	return token.access_token;
}

// ============================================================================
// Browser login (CLI)
// ============================================================================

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
		// the URL is printed anyway
	}
}

/**
 * Log in with the browser: start the loopback listener, print and open the
 * `/authorize` URL, wait for the redirect and exchange the code.
 */
export async function browserLogin({
	config,
	target,
	open = true,
}: {
	config: SaasStageConfig;
	target: SaasLoginTarget;
	open?: boolean;
}): Promise<StoredToken> {
	const pkce = createPkce();
	const loopback = await startLoopback({ state: pkce.state });
	try {
		const url = authorizeUrl({
			config,
			target,
			redirectUri: loopback.redirectUri,
			pkce,
		});
		const what = target.kind === "hub" ? "Hub" : `cluster ${target.clusterId}`;
		getLogger().info(
			`Log in to Camunda SaaS (${config.stage}) for ${what} in the browser: ${url}`,
			{ stream: "stderr" },
		);
		if (open) openBrowser(url);
		const code = await loopback.code;
		return await exchangeCode({
			config,
			code,
			pkce,
			redirectUri: loopback.redirectUri,
		});
	} finally {
		loopback.close();
	}
}

// ============================================================================
// Which token a call uses
// ============================================================================

/**
 * The stage and cluster of a cluster config that authenticates as the SaaS
 * user: a SaaS cluster URL and no credentials of its own (no API client, no
 * basic auth, no explicit auth strategy). `undefined` for every other config,
 * which keeps its own authentication.
 */
export function saasUserClusterOf(
	config: ClusterConfig,
): { stage: SaasStage; clusterId: string } | undefined {
	const hasOwnAuth =
		config.authStrategy !== undefined ||
		Boolean(config.clientId || config.clientSecret) ||
		Boolean(config.username || config.password);
	return hasOwnAuth ? undefined : parseSaasClusterUrl(config.baseUrl);
}

/**
 * The bearer-token source of a cluster config that authenticates as the SaaS
 * user (see `saasUserClusterOf`): that cluster's own token. Without one, the
 * first request logs in with the browser, unless `CI` is set.
 */
export function saasClusterTokenProvider(
	config: ClusterConfig,
	env: Readonly<Record<string, string | undefined>> = process.env,
	dir?: string,
): (() => Promise<string>) | undefined {
	const cluster = saasUserClusterOf(config);
	if (!cluster) return undefined;
	const target: SaasLoginTarget = {
		kind: "cluster",
		clusterId: cluster.clusterId,
	};
	return () => {
		const stageConfig = saasStageConfig(cluster.stage, env);
		return getSaasAccessToken({
			dir: dir ?? saasTokenDir(),
			config: stageConfig,
			target,
			...(!env.CI && {
				login: () => browserLogin({ config: stageConfig, target }),
			}),
		});
	};
}

/**
 * The bearer-token source for Hub when the user logged in to the stage of
 * `CAMUNDA_HUB_ADDRESS` (default: prod): the Hub token, never a cluster
 * token. `undefined` without a login.
 */
export function saasHubTokenProvider(
	env: Readonly<Record<string, string | undefined>> = process.env,
	dir: string = saasTokenDir(),
): (() => Promise<string>) | undefined {
	const address = env.CAMUNDA_HUB_ADDRESS?.trim();
	const stage = address ? stageOfHubAddress(address) : "prod";
	if (!stage || !readToken(dir, stage, { kind: "hub" })) return undefined;
	return () =>
		getSaasAccessToken({
			dir,
			config: saasStageConfig(stage, env),
			target: { kind: "hub" },
		});
}
