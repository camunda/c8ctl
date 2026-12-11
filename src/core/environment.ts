/**
 * Environment checks for commands that install or download things:
 * writable directories, reachable hosts and required tools. Each check
 * returns a pass or a fail with a fix; callers decide which checks apply.
 */

import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import semver from "semver";

export interface EnvironmentCheck {
	readonly id: string;
	readonly title: string;
	readonly status: "pass" | "fail";
	readonly detail: string;
	readonly fix?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export const GLOBAL_NPM_INSTALL_PERMISSION_HINT =
	"If npm reports EACCES, use a Node.js version manager or configure a user-writable npm prefix; avoid running npm with elevated privileges.";

/** The first string `code` in an error's cause chain, e.g. ENOTFOUND. */
function errorCode(error: unknown, depth = 0): string | undefined {
	if (!error || typeof error !== "object" || depth > 4) return undefined;
	if ("code" in error && typeof error.code === "string") return error.code;
	return "cause" in error ? errorCode(error.cause, depth + 1) : undefined;
}

/** Proxy and TLS remediation for a failed HTTPS request. */
export function networkFix(env: Env, code?: string): string {
	const tls =
		"If your network inspects TLS, set NODE_EXTRA_CA_CERTS to your organization's CA certificate.";
	const proxy =
		"Behind a proxy, set HTTPS_PROXY together with NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24.5+).";
	if (code && /^(CERT_|ERR_TLS|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO)/.test(code)) {
		return `TLS certificate validation failed. ${tls}`;
	}
	if ((env.HTTPS_PROXY || env.https_proxy) && env.NODE_USE_ENV_PROXY !== "1") {
		return `HTTPS_PROXY is set, but Node.js only uses it when NODE_USE_ENV_PROXY=1 is set as well. ${tls}`;
	}
	return `Check your network connection. ${proxy} ${tls}`;
}

/**
 * Check that `path` is a writable directory, or can be created under its
 * nearest existing ancestor. A real probe directory is created and removed,
 * so Windows ACLs and read-only mounts count, unlike `access(W_OK)`.
 */
/** Whether a path names any entry, a dangling symlink included. */
function entryExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		throw error;
	}
}

export function checkWritableDirectory({
	id,
	title,
	path,
	fix,
}: {
	id: string;
	title: string;
	path: string;
	fix: string;
}): EnvironmentCheck {
	const target = resolve(path);
	let directory = target;
	try {
		while (!entryExists(directory) && dirname(directory) !== directory) {
			directory = dirname(directory);
		}
		if (!statSync(directory).isDirectory()) {
			return {
				id,
				title,
				status: "fail",
				detail: `${directory} is not a directory.`,
				fix,
			};
		}
		rmdirSync(mkdtempSync(join(directory, ".c8ctl-write-check-")));
		return { id, title, status: "pass", detail: `${target} is writable.` };
	} catch (error) {
		return {
			id,
			title,
			status: "fail",
			detail: `Cannot write to ${directory} (${errorCode(error) ?? "unknown error"}).`,
			fix,
		};
	}
}

/** The `fetch` subset the reachability check uses. */
/**
 * A URL safe to print, redacted like the cluster plugin's download URLs:
 * credentials become `***`, and a query string or fragment `?<redacted>`.
 */
export function displayUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.username || parsed.password) {
			parsed.username = "***";
			parsed.password = "";
		}
		const query = parsed.search || parsed.hash ? "?<redacted>" : "";
		parsed.search = "";
		parsed.hash = "";
		return `${parsed.toString()}${query}`;
	} catch {
		return "(invalid URL)";
	}
}

export type HeadFetch = (
	url: string,
	init: { method: "HEAD"; redirect: "manual"; signal: AbortSignal },
) => Promise<unknown>;

/** Any HTTP response, including a redirect or an error status, counts as reachable. */
export async function checkHostReachability({
	id,
	title,
	url,
	fetch = globalThis.fetch,
	env = process.env,
	timeoutMs = 10_000,
}: {
	id: string;
	title: string;
	url: string;
	fetch?: HeadFetch;
	env?: Env;
	timeoutMs?: number;
}): Promise<EnvironmentCheck> {
	try {
		await fetch(url, {
			method: "HEAD",
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs),
		});
		return {
			id,
			title,
			status: "pass",
			detail: `${displayUrl(url)} is reachable.`,
		};
	} catch (error) {
		const code = errorCode(error);
		const timedOut = error instanceof Error && error.name === "TimeoutError";
		const reason = timedOut
			? `timed out after ${timeoutMs / 1000}s`
			: (code ?? "connection failed");
		return {
			id,
			title,
			status: "fail",
			detail: `Cannot reach ${displayUrl(url)} (${reason}).`,
			fix: networkFix(env, code),
		};
	}
}

export type VersionCommandRunner = (command: string) => {
	readonly status: number | null;
	readonly stdout: string;
	readonly error?: Error;
};

const runVersionCommand: VersionCommandRunner = (command) =>
	spawnSync(command, ["--version"], {
		encoding: "utf8",
		timeout: 5_000,
		windowsHide: true,
	});

/** Check that `command --version` runs and reports at least `minimumVersion`. */
export function checkCommandVersion({
	id,
	title,
	command,
	minimumVersion,
	fix,
	run = runVersionCommand,
}: {
	id: string;
	title: string;
	command: string;
	minimumVersion: string;
	fix: string;
	run?: VersionCommandRunner;
}): EnvironmentCheck {
	const result = run(command);
	const fail = (detail: string): EnvironmentCheck => ({
		id,
		title,
		status: "fail",
		detail,
		fix,
	});
	if (errorCode(result.error) === "ENOENT") {
		return fail(`${title} was not found on PATH.`);
	}
	if (result.status !== 0) {
		return fail(
			`\`${command} --version\` failed (${errorCode(result.error) ?? `exit code ${result.status}`}).`,
		);
	}
	const version = semver.coerce(result.stdout)?.version;
	if (!version) return fail(`Could not determine the ${title} version.`);
	if (semver.lt(version, minimumVersion)) {
		return fail(
			`${title} ${version} is installed; ${minimumVersion} or later is needed.`,
		);
	}
	return { id, title, status: "pass", detail: `${title} ${version}.` };
}
