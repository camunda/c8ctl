/**
 * Which hosts may receive a user's token, for each issuer.
 *
 * The Camunda SaaS issuers have a built-in list. Every other issuer, and
 * every further host, needs an entry in `<dataDir>/auth-hosts.json`, which
 * the user approved or wrote. An entry only adds hosts: it never removes a
 * built-in one.
 */

import { randomUUID } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type C8ctlContext,
	C8ctlError,
	getUserDataDir,
	isRecord,
	throwIfCancelled,
} from "../core/index.ts";

/** The SaaS stages: the domain of each, and the issuer of its web login. */
const SAAS_STAGES = [
	{
		domain: "camunda.io",
		issuer: "https://weblogin.cloud.camunda.io/",
	},
	{
		domain: "ultrawombat.com",
		issuer: "https://weblogin.cloud.ultrawombat.com/",
	},
	{
		domain: "dev.ultrawombat.com",
		issuer: "https://weblogin.cloud.dev.ultrawombat.com/",
	},
] as const;

/** The SaaS Hub: the target of a login without a URL. */
export const SAAS_HUB_URL = "https://hub.camunda.io";

/**
 * The hosts that receive the token of a SaaS issuer: Hub and the clusters.
 * There is no wildcard for a whole domain, because other hosts of it serve
 * content that customers control (e.g. inbound connector webhooks).
 */
const BUILT_IN_HOSTS: ReadonlyMap<string, readonly string[]> = new Map(
	SAAS_STAGES.map(({ domain, issuer }) => [
		issuer,
		[`hub.${domain}:443`, `*.api.${domain}:443`],
	]),
);

/** Whether `issuer` is the web login of a Camunda SaaS stage. */
export function isSaasIssuer(issuer: string): boolean {
	return BUILT_IN_HOSTS.has(issuer);
}

/** Whether `url` is on the Hub of a Camunda SaaS stage. */
export function isSaasHubUrl(url: URL): boolean {
	return SAAS_STAGES.some(
		({ domain }) => url.origin === `https://hub.${domain}`,
	);
}

/** Whether `url` is on the API host of a SaaS cluster. */
export function isSaasClusterUrl(url: URL): boolean {
	return SAAS_STAGES.some(({ domain }) =>
		url.hostname.endsWith(`.api.${domain}`),
	);
}

/**
 * The API host of a SaaS cluster whose URL uses the older
 * `<region>.zeebe.<domain>` form; any other host name unchanged.
 */
export function saasApiHostname(hostname: string): string {
	for (const { domain } of SAAS_STAGES) {
		const suffix = `.zeebe.${domain}`;
		if (hostname.endsWith(suffix)) {
			return `${hostname.slice(0, -suffix.length)}.api.${domain}`;
		}
	}
	return hostname;
}

/** `host:port` of a URL, with the default port of its protocol. */
export function hostAndPort(url: URL): string {
	return `${url.hostname}:${url.port || (url.protocol === "http:" ? "80" : "443")}`;
}

/** The file with the hosts the user trusts. */
export function authHostsFile(ctx: C8ctlContext): string {
	return join(ctx.dataDir ?? getUserDataDir(), "auth-hosts.json");
}

function fsError(
	error: unknown,
	path: string,
	operation: "read" | "write to",
): C8ctlError {
	const fsCode =
		isRecord(error) && typeof error.code === "string" ? error.code : "unknown";
	return new C8ctlError(
		"data-dir-unavailable",
		`Cannot ${operation} ${path} (${fsCode}).`,
		{ details: { path, fsCode, operation }, cause: error },
	);
}

/**
 * The user's entries. A malformed file is an error, not "no entries":
 * saving over it would lose what the user wrote.
 */
function readUserHosts(ctx: C8ctlContext): Map<string, string[]> {
	const path = authHostsFile(ctx);
	let text: string;
	try {
		text = readFileSync(path, "utf-8");
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return new Map();
		throw fsError(error, path, "read");
	}
	const invalid = (cause?: unknown) =>
		new C8ctlError(
			"invalid-config",
			`${path} is not valid. Expected: ${authHostsExample("https://idp.example.com", "camunda.example.com:443")}`,
			{ details: { path }, cause },
		);
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw invalid(error);
	}
	if (!isRecord(parsed) || !isRecord(parsed.allowedHosts)) throw invalid();
	const hosts = new Map<string, string[]>();
	for (const [issuer, value] of Object.entries(parsed.allowedHosts)) {
		if (!Array.isArray(value)) throw invalid();
		const list: string[] = [];
		for (const host of value) {
			if (typeof host !== "string") throw invalid();
			list.push(host);
		}
		hosts.set(issuer, list);
	}
	return hosts;
}

/** The content of the hosts file that trusts one pair, for messages. */
export function authHostsExample(issuer: string, host: string): string {
	return JSON.stringify({ allowedHosts: { [issuer]: [host] } });
}

/** The built-in hosts and the user's, for each issuer. */
export function allowedAuthHosts(ctx: C8ctlContext): Record<string, string[]> {
	const merged = readUserHosts(ctx);
	for (const [issuer, hosts] of BUILT_IN_HOSTS) {
		merged.set(issuer, [...hosts, ...(merged.get(issuer) ?? [])]);
	}
	return Object.fromEntries(merged);
}

/** A holder only reads and writes small files, so this is generous. */
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 25;

/**
 * Create the lock file of `path`, a file in the data directory, waiting while
 * another process (the CLI or a host that shares the data directory) has it.
 * Returns the lock's path.
 */
async function acquireFileLock(
	path: string,
	ctx: C8ctlContext,
): Promise<string> {
	const lock = `${path}.lock`;
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		throwIfCancelled(ctx);
		try {
			closeSync(openSync(lock, "wx", 0o600));
			return lock;
		} catch (error) {
			const code = isRecord(error) ? error.code : undefined;
			// Windows reports EPERM while another process is removing the file.
			const held =
				code === "EEXIST" || (process.platform === "win32" && code === "EPERM");
			if (!held) throw fsError(error, path, "write to");
			if (Date.now() >= deadline) {
				throw new C8ctlError(
					"auth-storage-failed",
					`Another process is changing ${path}. If none is running, remove ${lock}.`,
					{ details: { authCode: "lock-timeout", path: lock }, cause: error },
				);
			}
		}
		await sleep(LOCK_RETRY_MS);
	}
}

/** Run `change` while holding the lock of `path`; always releases it. */
export async function withFileLock<T>(
	path: string,
	ctx: C8ctlContext,
	change: () => T | Promise<T>,
): Promise<T> {
	const lock = await acquireFileLock(path, ctx);
	try {
		return await change();
	} finally {
		rmSync(lock, { force: true });
	}
}

export interface TrustAuthHostInput {
	/** The exact issuer, as `details.issuer` of `host-not-allowed` has it. */
	issuer: string;
	/** `host:port`, as `details.host` of `host-not-allowed` has it. */
	host: string;
}

/**
 * Let `host` receive the tokens of `issuer`. Call it only after the user
 * approved exactly this pair.
 */
export async function trustAuthHost(
	input: TrustAuthHostInput,
	ctx: C8ctlContext = {},
): Promise<TrustAuthHostInput> {
	throwIfCancelled(ctx);
	const { issuer, host } = input;
	if (typeof issuer !== "string" || !/^https?:\/\//.test(issuer)) {
		throw new C8ctlError(
			"invalid-input",
			"The issuer must be an http or https URL.",
			{ field: "issuer" },
		);
	}
	// One exact host: a wildcard is only for a file the user writes.
	const url =
		typeof host === "string" && !/[\s/?#@\\*]/.test(host)
			? URL.parse(`https://${host}`)
			: null;
	if (url === null || !/:\d+$/.test(host)) {
		throw new C8ctlError(
			"invalid-input",
			"The host must have the form <host>:<port>.",
			{ field: "host" },
		);
	}
	// Nothing to write, so this also works in a read-only directory.
	if (readUserHosts(ctx).get(issuer)?.includes(host)) return { issuer, host };

	const path = authHostsFile(ctx);
	try {
		mkdirSync(ctx.dataDir ?? getUserDataDir(), { recursive: true });
	} catch (error) {
		throw fsError(error, path, "write to");
	}
	await withFileLock(path, ctx, () => {
		// Read again: another process may have added a pair before the lock.
		const hosts = readUserHosts(ctx);
		const current = hosts.get(issuer) ?? [];
		if (!current.includes(host)) {
			hosts.set(issuer, [...current, host]);
			writeUserHosts(path, hosts);
		}
	});
	return { issuer, host };
}

/** Replace the hosts file in one step. The caller holds its lock. */
function writeUserHosts(path: string, hosts: Map<string, string[]>): void {
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(
			tmp,
			`${JSON.stringify({ allowedHosts: Object.fromEntries(hosts) }, null, 2)}\n`,
			{ mode: 0o600, flag: "wx" },
		);
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw fsError(error, path, "write to");
	}
}
