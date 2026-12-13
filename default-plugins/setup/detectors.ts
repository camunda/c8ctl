/**
 * Done-checks for `c8ctl setup`: whether Camunda 8 Run is installed and
 * whether the local cluster is healthy. Setup re-checks these on every run
 * instead of trusting a record of earlier runs.
 *
 * Built-in code cannot import the cluster plugin, so the install checks
 * follow its rules (cache location, install layout, binary name). Tests
 * compare them with the plugin's own functions.
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

// ── Camunda 8 Run installation ─────────────────────────────────────

/** Where the cluster plugin keeps Camunda 8 Run installs. */
export function c8runCacheDir({
	env = process.env,
	platform = process.platform,
	home = homedir(),
}: {
	env?: Env;
	platform?: string;
	home?: string;
} = {}): string {
	if (env.C8RUN_CACHE_DIR) return env.C8RUN_CACHE_DIR;
	switch (platform) {
		case "darwin":
			return join(home, "Library", "Caches", "c8run");
		case "win32":
			return join(
				env.LOCALAPPDATA || join(home, "AppData", "Local"),
				"c8run",
				"cache",
			);
		default:
			return join(env.XDG_CACHE_HOME || join(home, ".cache"), "c8run");
	}
}

const binaryName = (platform: string) =>
	platform === "win32" ? "c8run.exe" : "c8run";

/**
 * Whether `version`'s Camunda 8 Run binary is present: in a
 * `c8run-<version>*` subdirectory of `c8run-<version>`, or directly in it.
 */
export function isCamunda8RunInstalled({
	version,
	cacheDir = c8runCacheDir(),
	platform = process.platform,
}: {
	version: string;
	cacheDir?: string;
	platform?: string;
}): boolean {
	const installDir = join(cacheDir, `c8run-${version}`);
	if (!existsSync(installDir)) return false;
	const binary = binaryName(platform);
	const nested = readdirSync(installDir, { withFileTypes: true }).some(
		(entry) =>
			entry.isDirectory() &&
			entry.name.startsWith(`c8run-${version}`) &&
			existsSync(join(installDir, entry.name, binary)),
	);
	return nested || existsSync(join(installDir, binary));
}

/** Installed versions whose binary is present, in version order. */
export function installedCamunda8RunVersions({
	cacheDir = c8runCacheDir(),
	platform = process.platform,
}: {
	cacheDir?: string;
	platform?: string;
} = {}): string[] {
	return camunda8RunInstallDirs({ cacheDir }).filter((version) =>
		isCamunda8RunInstalled({ version, cacheDir, platform }),
	);
}

/**
 * Every installed-version directory in the cache, in version order —
 * including ones whose c8run binary is missing (a partial install, or a
 * launcher deleted while runtime data remains). Teardown uses this so
 * stop/purge/delete still reach leftover state;
 * `installedCamunda8RunVersions` stays the binary-present check for start
 * decisions.
 */
export function camunda8RunInstallDirs({
	cacheDir = c8runCacheDir(),
}: {
	cacheDir?: string;
} = {}): string[] {
	if (!existsSync(cacheDir)) return [];
	return readdirSync(cacheDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith("c8run-"))
		.map((entry) => entry.name.slice("c8run-".length))
		.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// ── Local cluster health ───────────────────────────────────────────

/** The endpoint the cluster plugin polls to decide a started cluster is ready. */
export const LOCAL_CLUSTER_HEALTH_URL = "http://localhost:9600/actuator/health";
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;

/** The `fetch` subset the health check uses. */
export type HealthFetch = (
	url: string,
	init: { signal: AbortSignal; redirect: "manual" },
) => Promise<Response>;

export interface ClusterHealth {
	readonly healthy: boolean;
	/** e.g. "status UP", "HTTP 503", "not reachable (ECONNREFUSED)". */
	readonly detail: string;
}

function causeCode(error: unknown): string | undefined {
	for (let current = error, depth = 0; current && depth < 5; depth++) {
		if (typeof current !== "object") return undefined;
		if ("code" in current && typeof current.code === "string") {
			return current.code;
		}
		current = "cause" in current ? current.cause : undefined;
	}
	return undefined;
}

/**
 * Whether a local cluster is running and healthy: its health endpoint
 * reports `UP`. One request, no retries.
 */
export async function checkLocalClusterHealth({
	fetch = globalThis.fetch,
	timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
}: {
	fetch?: HealthFetch;
	timeoutMs?: number;
} = {}): Promise<ClusterHealth> {
	// A referenced timer, unlike AbortSignal.timeout(), so the timeout fires
	// even when nothing else keeps the event loop alive.
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	try {
		const response = await fetch(LOCAL_CLUSTER_HEALTH_URL, {
			signal: controller.signal,
			// A redirect could vouch for a different listener: answer for the
			// local port itself or not at all.
			redirect: "manual",
		});
		if (!response.ok) {
			return {
				healthy: false,
				detail:
					response.type === "opaqueredirect" ||
					(response.status >= 300 && response.status < 400)
						? "redirected"
						: `HTTP ${response.status}`,
			};
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			// A body that stalls past the timeout is a timeout, not bad data.
			if (timedOut) throw error;
			return { healthy: false, detail: "unexpected response" };
		}
		const status =
			body && typeof body === "object" && "status" in body
				? String(body.status)
				: "unknown";
		return { healthy: status === "UP", detail: `status ${status}` };
	} catch (error) {
		const reason = timedOut
			? `timed out after ${timeoutMs / 1000}s`
			: (causeCode(error) ?? "connection failed");
		return { healthy: false, detail: `not reachable (${reason})` };
	} finally {
		clearTimeout(timer);
		// Release a response whose body was not read (e.g. a 503), so an open
		// connection cannot keep the process alive.
		controller.abort();
	}
}

// ── Local cluster identity ─────────────────────────────────────────

/** The unauthenticated endpoint that identifies a Camunda cluster on 8080. */
export const LOCAL_CLUSTER_TOPOLOGY_URL = "http://localhost:8080/v2/topology";

export interface ClusterIdentity {
	/** Whether the listener on 8080 answered as a Camunda cluster. */
	readonly verified: boolean;
	/** e.g. "topology with 1 broker", "HTTP 404", "not reachable (ECONNREFUSED)". */
	readonly detail: string;
}

/**
 * Whether the listener on the default REST port is a Camunda cluster: its
 * topology endpoint answers with a topology (a `brokers` array). A health
 * endpoint answering UP on 9600 proves nothing about what listens on 8080.
 * The request carries no credentials, so nothing secret reaches an
 * unverified listener. One request, no retries.
 */
export async function checkLocalClusterTopology({
	fetch = globalThis.fetch,
	timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
}: {
	fetch?: HealthFetch;
	timeoutMs?: number;
} = {}): Promise<ClusterIdentity> {
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	try {
		const response = await fetch(LOCAL_CLUSTER_TOPOLOGY_URL, {
			signal: controller.signal,
			// A redirect could vouch for a different listener: answer for the
			// local port itself or not at all.
			redirect: "manual",
		});
		if (!response.ok) {
			return {
				verified: false,
				detail:
					response.type === "opaqueredirect" ||
					(response.status >= 300 && response.status < 400)
						? "redirected"
						: `HTTP ${response.status}`,
			};
		}
		let body: unknown;
		try {
			body = await response.json();
		} catch (error) {
			if (timedOut) throw error;
			return { verified: false, detail: "not a Camunda topology response" };
		}
		const brokers =
			body && typeof body === "object" && "brokers" in body
				? body.brokers
				: undefined;
		if (!Array.isArray(brokers)) {
			return { verified: false, detail: "not a Camunda topology response" };
		}
		return {
			verified: true,
			detail: `topology with ${brokers.length} broker${brokers.length === 1 ? "" : "s"}`,
		};
	} catch (error) {
		const reason = timedOut
			? `timed out after ${timeoutMs / 1000}s`
			: (causeCode(error) ?? "connection failed");
		return { verified: false, detail: `not reachable (${reason})` };
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
