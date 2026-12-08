import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import semver from "semver";

export type EnvironmentCheckStatus = "pass" | "warn" | "fail";

export interface EnvironmentCheck {
	readonly id: string;
	readonly title: string;
	readonly status: EnvironmentCheckStatus;
	readonly detail: string;
	readonly fix?: string;
}

export type EnvironmentFetch = (
	url: string,
	init: { method: "HEAD"; redirect: "manual"; signal: AbortSignal },
) => Promise<unknown>;

export interface EnvironmentCommandResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly error?: Error;
}

export type EnvironmentCommandRunner = (
	command: string,
	args: readonly string[],
) => EnvironmentCommandResult;

export type EnvironmentWriteProbe = (directory: string) => void;

const DEFAULT_NETWORK_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;

export const GLOBAL_NPM_INSTALL_PERMISSION_HINT =
	"If npm reports EACCES, use a Node.js version manager or configure a user-writable npm prefix; avoid running npm with elevated privileges.";

function errorCode(error: unknown): string | undefined {
	if (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		return error.code;
	}
	return undefined;
}

function causeCode(error: unknown): string | undefined {
	for (let current = error, depth = 0; current && depth < 5; depth++) {
		const code = errorCode(current);
		if (code) return code;
		current =
			current !== null && typeof current === "object" && "cause" in current
				? current.cause
				: undefined;
	}
	return undefined;
}

function displayUrl(value: string): string {
	try {
		const url = new URL(value);
		const hasCredentials = url.username.length > 0 || url.password.length > 0;
		if (hasCredentials) {
			url.username = "***";
			url.password = "";
		}
		const redactedQuery = url.search.length > 0 || url.hash.length > 0;
		url.search = "";
		url.hash = "";
		return `${url.toString()}${redactedQuery ? "?<redacted>" : ""}`;
	} catch {
		return "(invalid URL)";
	}
}

function networkFix(
	env: Readonly<Record<string, string | undefined>>,
	code?: string,
) {
	if (code && /^(?:CERT_|ERR_TLS|UNABLE_TO_VERIFY|SELF_SIGNED)/.test(code)) {
		return (
			"TLS certificate validation failed. If your network inspects TLS, set " +
			"NODE_EXTRA_CA_CERTS to your organization's CA certificate. Behind a proxy, " +
			"set HTTPS_PROXY together with NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24.5+)."
		);
	}
	if ((env.HTTPS_PROXY || env.https_proxy) && env.NODE_USE_ENV_PROXY !== "1") {
		return (
			"HTTPS_PROXY is set, but Node.js uses it only when NODE_USE_ENV_PROXY=1 is " +
			"set as well (Node.js 22.21+ or 24.5+). Set NODE_USE_ENV_PROXY=1 and try again. " +
			"If your network inspects TLS, set NODE_EXTRA_CA_CERTS to your organization's CA certificate."
		);
	}
	return (
		"Check your network connection. Behind a proxy, set HTTPS_PROXY together with " +
		"NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24.5+). If your network inspects TLS, " +
		"set NODE_EXTRA_CA_CERTS to your organization's CA certificate."
	);
}

function withAdditionalFix(fix: string, additionalFix?: string): string {
	return additionalFix ? `${fix} ${additionalFix}` : fix;
}

export function checkNodeVersion({
	version = process.versions.node,
	range,
}: {
	version?: string;
	range?: string;
} = {}): EnvironmentCheck {
	const title = "Node.js version";
	if (!range || !semver.validRange(range)) {
		return { id: "node", title, status: "pass", detail: `Node.js ${version}.` };
	}
	if (
		semver.valid(version) &&
		semver.satisfies(version, range, { includePrerelease: true })
	) {
		return { id: "node", title, status: "pass", detail: `Node.js ${version}.` };
	}
	return {
		id: "node",
		title,
		status: "fail",
		detail: `Node.js ${version} is installed; the required range is ${range}.`,
		fix: `Install a Node.js release that satisfies ${range}: https://nodejs.org/en/download.`,
	};
}

export function checkPlatform({
	platform = process.platform,
	arch = process.arch,
	product,
	supportedPlatforms,
	fix,
}: {
	platform?: string;
	arch?: string;
	product: string;
	supportedPlatforms: Readonly<Record<string, readonly string[]>>;
	fix: string;
}): EnvironmentCheck {
	const title = "Operating system";
	const supported =
		Object.hasOwn(supportedPlatforms, platform) &&
		supportedPlatforms[platform].includes(arch);
	return supported
		? {
				id: "platform",
				title,
				status: "pass",
				detail: `${platform} ${arch}.`,
			}
		: {
				id: "platform",
				title,
				status: "fail",
				detail: `${product} is not available for ${platform} ${arch}.`,
				fix,
			};
}

function probeDirectoryWrite(directory: string): void {
	const probeDirectory = mkdtempSync(
		join(directory, ".environment-write-check-"),
	);
	rmdirSync(probeDirectory);
}

function nearestDirectory(path: string): {
	readonly directory?: string;
	readonly isFile?: boolean;
} {
	let candidate = resolve(path);
	for (;;) {
		const stats = statSync(candidate, { throwIfNoEntry: false });
		if (stats) {
			return stats.isDirectory()
				? { directory: candidate }
				: { isFile: true, directory: candidate };
		}
		if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
			return { isFile: true, directory: candidate };
		}
		const parent = dirname(candidate);
		if (parent === candidate) return {};
		candidate = parent;
	}
}

export function checkWritableDirectory({
	id,
	title,
	path,
	fix = "Choose a location writable by the current user or fix its permissions.",
	failureStatus = "fail",
	writeProbe = probeDirectoryWrite,
}: {
	id: string;
	title: string;
	path: string;
	fix?: string;
	failureStatus?: "warn" | "fail";
	writeProbe?: EnvironmentWriteProbe;
}): EnvironmentCheck {
	const target = resolve(path);
	try {
		const existing = nearestDirectory(target);
		if (!existing.directory) {
			return {
				id,
				title,
				status: failureStatus,
				detail: `Could not find an existing parent directory for ${target}.`,
				fix,
			};
		}
		if (existing.isFile) {
			return {
				id,
				title,
				status: failureStatus,
				detail: `${existing.directory} exists but is not a directory.`,
				fix,
			};
		}
		writeProbe(existing.directory);
		return {
			id,
			title,
			status: "pass",
			detail:
				existing.directory === target
					? `${target} is writable.`
					: `${target} can be created under writable parent ${existing.directory}.`,
		};
	} catch (error) {
		const code = errorCode(error) ?? "write check failed";
		return {
			id,
			title,
			status: failureStatus,
			detail: `Could not write to ${target} (${code}).`,
			fix,
		};
	}
}

export function checkHostReachability({
	id,
	title,
	url,
	fetch = globalThis.fetch,
	env = process.env,
	timeoutMs = DEFAULT_NETWORK_TIMEOUT_MS,
	additionalFix,
}: {
	id: string;
	title: string;
	url: string;
	fetch?: EnvironmentFetch;
	env?: Readonly<Record<string, string | undefined>>;
	timeoutMs?: number;
	additionalFix?: string;
}): Promise<EnvironmentCheck> {
	const shownUrl = displayUrl(url);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return Promise.resolve({
			id,
			title,
			status: "fail",
			detail: `Cannot use ${shownUrl}: not a valid URL.`,
			fix: withAdditionalFix(networkFix(env), additionalFix),
		});
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return Promise.resolve({
			id,
			title,
			status: "fail",
			detail: `Cannot use ${shownUrl}: unsupported protocol ${parsed.protocol} (use http or https).`,
			fix: withAdditionalFix(networkFix(env), additionalFix),
		});
	}
	if (parsed.username || parsed.password) {
		return Promise.resolve({
			id,
			title,
			status: "fail",
			detail: `Cannot use ${shownUrl}: the URL contains credentials, which fetch() does not send.`,
			fix: withAdditionalFix(networkFix(env), additionalFix),
		});
	}

	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	return fetch(url, {
		method: "HEAD",
		redirect: "manual",
		signal: controller.signal,
	})
		.then(() => ({
			id,
			title,
			status: "pass" as const,
			detail: `${shownUrl} is reachable.`,
		}))
		.catch((error: unknown) => {
			const code = causeCode(error);
			const reason = timedOut
				? `timed out after ${timeoutMs / 1000}s`
				: (code ?? "connection failed");
			return {
				id,
				title,
				status: "fail" as const,
				detail: `Could not reach ${shownUrl} (${reason}).`,
				fix: withAdditionalFix(networkFix(env, code), additionalFix),
			};
		})
		.finally(() => clearTimeout(timer));
}

export function runEnvironmentCommand({
	command,
	args,
	timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
	ignoreOutput = false,
	inheritStderr = false,
}: {
	command: string;
	args: readonly string[];
	timeoutMs?: number;
	ignoreOutput?: boolean;
	inheritStderr?: boolean;
}): EnvironmentCommandResult {
	const result = ignoreOutput
		? spawnSync(command, [...args], {
				encoding: "utf8",
				timeout: timeoutMs,
				windowsHide: true,
				stdio: "ignore",
			})
		: inheritStderr
			? spawnSync(command, [...args], {
					encoding: "utf8",
					timeout: timeoutMs,
					windowsHide: true,
					stdio: ["ignore", "pipe", process.stderr.fd],
				})
			: spawnSync(command, [...args], {
					encoding: "utf8",
					timeout: timeoutMs,
					windowsHide: true,
				});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		...(result.error ? { error: result.error } : {}),
	};
}

function runCommand(
	command: string,
	args: readonly string[],
): EnvironmentCommandResult {
	return runEnvironmentCommand({ command, args });
}

const SEMVER_VERSION_IN_TEXT =
	/(?:^|[^0-9A-Za-z.+-])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![0-9A-Za-z.+-])/;

export function checkCommandVersion({
	id,
	title,
	command,
	args,
	minimumVersion,
	fix,
	failureStatus = "fail",
	runner = runCommand,
}: {
	id: string;
	title: string;
	command: string;
	args: readonly string[];
	minimumVersion?: string;
	fix: string;
	failureStatus?: "warn" | "fail";
	runner?: EnvironmentCommandRunner;
}): EnvironmentCheck {
	const result = runner(command, args);
	if (errorCode(result.error) === "ENOENT") {
		return {
			id,
			title,
			status: failureStatus,
			detail: `${title} was not found on PATH.`,
			fix,
		};
	}
	if (result.status !== 0) {
		const reason =
			errorCode(result.error) ?? `exit code ${result.status ?? "unknown"}`;
		return {
			id,
			title,
			status: failureStatus,
			detail: `${title} check failed (${reason}).`,
			fix,
		};
	}
	if (!minimumVersion) {
		return { id, title, status: "pass", detail: `${title} is available.` };
	}
	const versionMatch = SEMVER_VERSION_IN_TEXT.exec(result.stdout);
	const version = versionMatch ? semver.valid(versionMatch[1]) : null;
	if (!version) {
		return {
			id,
			title,
			status: failureStatus,
			detail: `Could not determine the ${title} version.`,
			fix,
		};
	}
	if (semver.lt(version, minimumVersion)) {
		return {
			id,
			title,
			status: failureStatus,
			detail: `${title} ${version} is installed; ${minimumVersion} or later is required.`,
			fix,
		};
	}
	return { id, title, status: "pass", detail: `${title} ${version}.` };
}
