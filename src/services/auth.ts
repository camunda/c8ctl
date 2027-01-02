/**
 * User login services: log in through the browser, log out, list logins,
 * get an access token.
 *
 * They wrap `@camunda8/security-client`, which runs the login and keeps one
 * token file per key in `<dataDir>/auth`. The key of a login is the id of
 * its profile, so a renamed profile stays logged in and two profiles on one
 * host have separate logins. The Hub of each SaaS stage has its own key.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
	AnyAuthError,
	AuthContext,
	AuthErrorData,
	AuthWarning,
	LogoutEntry,
	StoredLogin,
} from "@camunda8/security-client";
import {
	type C8ctlContext,
	C8ctlError,
	type C8ctlErrorCode,
	type C8ctlErrorData,
	cancelledError,
	displayRequestUrl,
	emit,
	gatewayRoot,
	getUserDataDir,
	MODELER_PREFIX,
	registerUserTokenSource,
	saasApiHostname,
	throwIfCancelled,
	userLoginDir,
} from "../core/index.ts";
import {
	allowedAuthHosts,
	authHostsExample,
	authHostsFile,
	hostAndPort,
	isSaasClusterUrl,
	isSaasHubUrl,
	isSaasIssuer,
	SAAS_HUB_URL,
	withFileLock,
} from "./auth-hosts.ts";
import {
	addProfile,
	getProfile,
	listProfiles,
	type ProfileSummary,
	updateProfile,
} from "./profiles.ts";

/** The key of the login of one Hub. A profile id never has this form. */
const hubKey = (url: string) => `c8ctl:hub:${url}`;

/** The client loads on first use, so other commands never evaluate it. */
const loadClient = () => import("@camunda8/security-client");

// ─── Context and errors ──────────────────────────────────────────────────────

/**
 * Without `allowedHosts`, the client sends no token to any host. Only a call
 * that needs the list adds it (`withAllowedHosts`), so an invalid hosts file
 * never stops a logout or the list of logins.
 */
function authContext(ctx: C8ctlContext): AuthContext {
	return {
		tokenDir: userLoginDir(ctx.dataDir ?? getUserDataDir()),
		...(ctx.signal && { signal: ctx.signal }),
		...(ctx.fetch && { fetch: ctx.fetch }),
		...(ctx.openUrl && { openUrl: ctx.openUrl }),
		onEvent: (event) => {
			switch (event.type) {
				case "login-url":
					emit(ctx, {
						type: "progress",
						phase: "login-url",
						data: { url: event.url },
					});
					break;
				case "progress":
					emit(ctx, { type: "progress", phase: event.phase });
					break;
				case "warning":
					emit(ctx, { type: "warning", message: event.warning.message });
					break;
			}
		},
	};
}

/** Add the hosts that may receive a token; fails when the file is invalid. */
const withAllowedHosts = (
	authCtx: AuthContext,
	ctx: C8ctlContext,
): AuthContext => ({ ...authCtx, allowedHosts: allowedAuthHosts(ctx) });

function codeOf(error: AnyAuthError | AuthErrorData): C8ctlErrorCode {
	switch (error.code) {
		case "discovery-not-found":
		case "discovery-failed":
		case "no-clients":
			return "login-unavailable";
		case "unsupported-version":
			return error.details.source === "discovery"
				? "login-unavailable"
				: "auth-storage-failed";
		case "multiple-clients":
			return "multiple-clients";
		case "client-not-found":
			return "invalid-input";
		case "login-required":
			return "login-required";
		case "host-not-allowed":
			return "host-not-allowed";
		case "insecure-url":
			return "insecure-url";
		case "refresh-failed":
			return "connection-failed";
		case "storage-unsafe":
		case "storage-failed":
		case "lock-timeout":
			return "auth-storage-failed";
		default:
			return "login-failed";
	}
}

/** The `C8ctlError` of an error of the client; `details.authCode` is its code. */
function mapAuthError(error: AnyAuthError | AuthErrorData): C8ctlError {
	if (error.code === "aborted") return cancelledError(error);
	return new C8ctlError(codeOf(error), error.message, {
		...(error.code === "client-not-found" && { field: "discoveryClientId" }),
		details: { authCode: error.code, ...error.details },
		cause: error,
	});
}

type Client = Awaited<ReturnType<typeof loadClient>>;

/** Run a call of the client; every failure becomes a `C8ctlError`. */
async function callClient<T>(
	ctx: C8ctlContext,
	call: (client: Client, authCtx: AuthContext) => Promise<T>,
): Promise<T> {
	throwIfCancelled(ctx);
	const authCtx = authContext(ctx);
	const client = await loadClient();
	try {
		return await call(client, authCtx);
	} catch (error) {
		throw client.isAuthError(error) ? mapAuthError(error) : error;
	}
}

/**
 * `host-not-allowed` for a component URL, with the exact pair to approve
 * (`details.issuer`, `details.host` with its port) and how to configure it.
 */
function hostNotAllowed(error: C8ctlError, url: string, ctx: C8ctlContext) {
	const { details } = error;
	const issuer = details?.issuer;
	const parsed = URL.parse(url);
	if (typeof issuer !== "string" || parsed === null) return error;
	const host = hostAndPort(parsed);
	const saas = isSaasIssuer(issuer);
	return new C8ctlError(
		"host-not-allowed",
		saas
			? `${host} is not a host that c8ctl sends Camunda SaaS logins to. User login does not support SaaS clusters with secure connectivity (PrivateLink) yet.`
			: `${host} is not trusted with logins of the issuer ${issuer}. If you trust both, add them to ${authHostsFile(ctx)}: ${authHostsExample(issuer, host)}`,
		{
			details: { ...details, issuer, host, canTrust: !saas },
			cause: error,
		},
	);
}

// ─── Target of a login ───────────────────────────────────────────────────────

export interface AuthTargetInput {
	/** The URL of the component (e.g. the profile's base URL). Without it
	 *  and without `profile`, the target is the SaaS Hub. */
	url?: string;
	/** The profile, by a name that `getProfile` accepts. */
	profile?: string;
}

/** What a login belongs to. */
export interface AuthTarget {
	kind: "hub" | "profile";
	/** The component URL the login uses. */
	url: string;
	/** The profile's name; for `create`, the name a new profile gets. */
	profile?: string;
	/** No profile matches: a login creates one. */
	create?: boolean;
}

function invalidUrl(message: string): C8ctlError {
	return new C8ctlError("invalid-input", message, { field: "url" });
}

/**
 * The component a base URL belongs to: the URL without a trailing `/v2` and
 * without a trailing slash. The rest of the path stays, as it names the
 * physical tenant, which can look like a version (`v1`).
 */
function componentUrlOf(input: string): URL {
	const url = URL.parse(input.trim());
	if (url === null || !/^https?:$/.test(url.protocol)) {
		throw invalidUrl("The URL must start with http:// or https://.");
	}
	if (url.username || url.password || url.search || url.hash) {
		throw invalidUrl(
			"The URL must not contain a user name, a password, a query or a fragment.",
		);
	}
	const component = new URL(url.origin);
	component.hostname = saasApiHostname(url.hostname);
	component.pathname = gatewayRoot(url.pathname);
	return component;
}

/** `https://host/path`, without the slash that `URL` adds to an empty path. */
const textOf = (url: URL) => url.href.replace(/\/+$/, "");

/** The component URL of a profile; `undefined` when it has no usable one. */
function profileComponentUrl(profile: ProfileSummary): string | undefined {
	try {
		return textOf(componentUrlOf(profile.baseUrl));
	} catch {
		return undefined;
	}
}

/** A free profile name for a component: its host and path. */
function newProfileName(url: URL, taken: readonly ProfileSummary[]): string {
	const base = `${url.host}${url.pathname}`
		.split(/[/:]/)
		.filter(Boolean)
		.join("-");
	const names = new Set(taken.map((p) => p.name));
	let name = base;
	for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
	return name;
}

interface ResolvedAuthTarget extends AuthTarget {
	summary?: ProfileSummary;
}

async function resolveTargetOf(
	input: AuthTargetInput,
	ctx: C8ctlContext,
): Promise<ResolvedAuthTarget> {
	throwIfCancelled(ctx);
	if (input.profile !== undefined) {
		const summary = await getProfile({ name: input.profile }, ctx);
		const url = textOf(componentUrlOf(summary.baseUrl));
		if (input.url !== undefined && textOf(componentUrlOf(input.url)) !== url) {
			throw invalidUrl(
				`The URL is not the one of profile '${summary.name}' (${displayRequestUrl(summary.baseUrl)}).`,
			);
		}
		return { kind: "profile", url, profile: summary.name, summary };
	}
	if (input.url === undefined) return { kind: "hub", url: SAAS_HUB_URL };

	const component = componentUrlOf(input.url);
	if (isSaasHubUrl(component)) return { kind: "hub", url: component.origin };

	const url = textOf(component);
	const { items } = await listProfiles({}, ctx);
	const matches = items.filter((p) => profileComponentUrl(p) === url);
	if (matches.length > 1) {
		const profiles = matches.map((p) => ({ name: p.name, ref: p.ref }));
		throw new C8ctlError(
			"multiple-profiles",
			`Several profiles use ${displayRequestUrl(url)}: ${profiles.map((p) => p.name).join(", ")}.`,
			{ field: "profile", details: { profiles } },
		);
	}
	const [summary] = matches;
	return summary
		? { kind: "profile", url, profile: summary.name, summary }
		: {
				kind: "profile",
				url,
				profile: newProfileName(component, items),
				create: true,
			};
}

/** The target a login or logout with this input uses. Changes nothing. */
export async function resolveAuthTarget(
	input: AuthTargetInput,
	ctx: C8ctlContext = {},
): Promise<AuthTarget> {
	const { summary: _summary, ...target } = await resolveTargetOf(input, ctx);
	return target;
}

/** The login key of a target; `undefined` when the profile has no id yet. */
function keyOf({ kind, url, summary }: ResolvedAuthTarget): string | undefined {
	if (kind === "hub") return hubKey(url);
	return summary?.source === "modeler"
		? summary.ref.slice(MODELER_PREFIX.length)
		: summary?.id;
}

/**
 * Give a stored profile without an id one, and return it. Concurrent first
 * logins must agree on the id, so this reads the profile again under a lock:
 * the id that was saved first is the key.
 */
function assignProfileId(name: string, ctx: C8ctlContext): Promise<string> {
	const path = join(ctx.dataDir ?? getUserDataDir(), "profiles.json");
	return withFileLock(path, ctx, async () => {
		const { id } = await getProfile({ name }, ctx);
		if (id !== undefined) return id;
		const newId = randomUUID();
		await updateProfile({ name, profile: { id: newId } }, ctx);
		return newId;
	});
}

// ─── Services ────────────────────────────────────────────────────────────────

export interface AuthLoginInput extends AuthTargetInput {
	/** Selects one of the clients a component advertises: an id from
	 *  `details.clients` of a `multiple-clients` error. */
	discoveryClientId?: string;
	/** Allow http for a host that is not a loopback host. */
	allowHttp?: boolean;
	/** One fixed port for the login callback on this machine. */
	port?: number;
}

export interface AuthLoginResult extends AuthTarget {
	/** For display only: the claims are not verified. */
	identity: StoredLogin["identity"];
	/** Epoch milliseconds. */
	expiresAt: number;
}

/**
 * Log in a user through the browser (`ctx.openUrl`, else a `login-url`
 * progress event). A URL without a profile gets a new one once the login
 * succeeded.
 *
 * A Self-Managed issuer that the user has not trusted yet fails with
 * `host-not-allowed`: ask the user about `details.issuer` and
 * `details.host`, call `trustAuthHost`, and log in again.
 */
export async function authLogin(
	input: AuthLoginInput,
	ctx: C8ctlContext = {},
): Promise<AuthLoginResult> {
	const { port, discoveryClientId } = input;
	if (
		port !== undefined &&
		!(Number.isInteger(port) && port >= 1 && port <= 65535)
	) {
		throw new C8ctlError(
			"invalid-input",
			"The port must be a whole number from 1 to 65535.",
			{ field: "port" },
		);
	}
	const { summary, ...target } = await resolveTargetOf(input, ctx);
	const key =
		keyOf({ ...target, summary }) ??
		(summary ? await assignProfileId(summary.name, ctx) : randomUUID());

	// Without its profile, nothing could use or name a login. It can be
	// stored already when the client reports a cancellation. The caller's
	// signal must not stop this.
	const discardNewLogin = () =>
		callClient({ ...ctx, signal: undefined }, (client, authCtx) =>
			client.logout({ key }, authCtx),
		).catch(() => {});

	let result: Awaited<ReturnType<Client["login"]>>;
	try {
		result = await callClient(ctx, (client, authCtx) =>
			client.login(
				{
					url: target.url,
					key,
					...(discoveryClientId !== undefined && { discoveryClientId }),
					...(input.allowHttp && { allowHttp: true }),
					...(port !== undefined && { port }),
				},
				withAllowedHosts(authCtx, ctx),
			),
		);
	} catch (error) {
		if (
			target.create &&
			error instanceof C8ctlError &&
			error.code === "cancelled"
		) {
			await discardNewLogin();
		}
		throw error instanceof C8ctlError && error.code === "host-not-allowed"
			? hostNotAllowed(error, target.url, ctx)
			: error;
	}

	if (target.create && target.profile !== undefined) {
		const saas = isSaasClusterUrl(new URL(target.url));
		try {
			await addProfile(
				{
					profile: {
						name: target.profile,
						id: key,
						// `c8ctl open` recognizes a Self-Managed cluster by the /v2.
						baseUrl: saas ? target.url : `${target.url}/v2`,
						targetType: saas ? "camundaCloud" : "selfHosted",
					},
				},
				ctx,
			);
		} catch (error) {
			await discardNewLogin();
			throw error;
		}
	}
	return {
		...target,
		identity: result.identity,
		expiresAt: result.expiresAt,
	};
}

export interface AuthLogoutResult extends AuthTarget {
	/** `not-found`: there was no login. */
	status: "logged-out" | "not-found";
	/** Also reported as `warning` events. */
	warnings: AuthWarning[];
}

/** The error of a logout whose URL no profile uses. */
export function noProfileForUrl(url: string): C8ctlError {
	return new C8ctlError(
		"profile-not-found",
		`No profile uses ${displayRequestUrl(url)}.`,
		{ field: "url" },
	);
}

/** Remove one login and revoke its refresh token. Never creates a profile. */
export async function authLogout(
	input: AuthTargetInput,
	ctx: C8ctlContext = {},
): Promise<AuthLogoutResult> {
	const { summary, ...target } = await resolveTargetOf(input, ctx);
	if (target.create) throw noProfileForUrl(target.url);
	const key = keyOf({ ...target, summary });
	if (key === undefined) {
		return { ...target, status: "not-found", warnings: [] };
	}
	const { status, warnings } = await callClient(ctx, (client, authCtx) =>
		client.logout({ key }, authCtx),
	);
	return { ...target, status, warnings };
}

/** One login file. `unreadable`: it is corrupt, and was kept. */
export type AuthLogoutEntry =
	| Exclude<LogoutEntry, { status: "failed" }>
	| {
			fileHash: string;
			key?: string;
			status: "failed";
			error: C8ctlErrorData;
	  };

/** Remove every login. One that fails does not stop the others. */
export async function authLogoutAll(
	_input: Record<string, never> = {},
	ctx: C8ctlContext = {},
): Promise<{ entries: AuthLogoutEntry[] }> {
	const { entries } = await callClient(ctx, (client, authCtx) =>
		client.logoutAll({}, authCtx),
	);
	return {
		entries: entries.map((entry) =>
			entry.status === "failed"
				? { ...entry, error: mapAuthError(entry.error).toJSON() }
				: entry,
		),
	};
}

/** The stored logins, without tokens. */
export async function listAuthLogins(
	_input: Record<string, never> = {},
	ctx: C8ctlContext = {},
): Promise<{ logins: StoredLogin[]; unreadable: { fileHash: string }[] }> {
	return callClient(ctx, (client, authCtx) => client.listLogins({}, authCtx));
}

export interface AuthAccessTokenInput extends AuthTargetInput {
	/** The base URL of the request that sends the token. */
	targetUrl: string;
	/** Refresh even a token that is still valid, e.g. after a 401. */
	forceRefresh?: boolean;
}

/**
 * The access token of a login, refreshed when needed. Fails with
 * `login-required` when the user has to log in, and with
 * `host-not-allowed` when `targetUrl` may not receive the token.
 */
export async function getAuthAccessToken(
	input: AuthAccessTokenInput,
	ctx: C8ctlContext = {},
): Promise<{ accessToken: string; expiresAt: number }> {
	const { targetUrl, forceRefresh, ...targetInput } = input;
	const target = await resolveTargetOf(targetInput, ctx);
	const key = keyOf(target);
	if (key === undefined) {
		throw new C8ctlError(
			"login-required",
			"There is no login for this target.",
			{
				details: { reason: "no-stored-data" },
			},
		);
	}
	return accessTokenOf(key, { targetUrl, forceRefresh }, ctx);
}

/** The access token of the login with this key. */
function accessTokenOf(
	key: string,
	{ targetUrl, forceRefresh }: { targetUrl: string; forceRefresh?: boolean },
	ctx: C8ctlContext,
) {
	return callClient(ctx, (client, authCtx) =>
		client.getAccessToken(
			{ key, targetUrl, ...(forceRefresh && { forceRefresh: true }) },
			withAllowedHosts(authCtx, ctx),
		),
	);
}

/**
 * The token of a profile's login for a cluster request. Every failure names
 * the profile and keeps its code. `details.userLogin` marks it, so a caller
 * can tell it from a failure of the cluster.
 */
registerUserTokenSource(async (request) => {
	const { login, targetUrl, forceRefresh, fetch, signal } = request;
	const ctx: C8ctlContext = {
		dataDir: login.dataDir,
		...(fetch && { fetch }),
		...(signal && { signal }),
	};
	try {
		const { accessToken } = await accessTokenOf(
			login.key,
			{ targetUrl, forceRefresh },
			ctx,
		);
		return accessToken;
	} catch (error) {
		if (!(error instanceof C8ctlError) || error.code === "cancelled") {
			throw error;
		}
		const problem =
			error.code === "host-not-allowed"
				? hostNotAllowed(error, targetUrl, ctx)
				: error;
		const fix =
			problem.code === "login-required"
				? ` Run 'c8ctl auth login --profile "${login.profile}"' to log in again.`
				: "";
		// A forced refresh follows a 401: that request did reach the cluster.
		const outcome = forceRefresh
			? "gave no new token after the cluster rejected the last one (401), so the request was not sent again"
			: "gave no token, so the request was not sent";
		throw new C8ctlError(
			problem.code,
			`The login of profile '${login.profile}' ${outcome}: ${problem.message}${fix}`,
			{ details: { ...problem.details, userLogin: true }, cause: problem },
		);
	}
});
