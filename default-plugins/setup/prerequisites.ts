/**
 * Prerequisite checks for `c8ctl setup`: Node.js version, operating
 * system and architecture, and network access to the Camunda 8 Run
 * download host.
 *
 * Inputs (versions, platform, fetch, environment) are parameters with
 * the real runtime as the default, so every outcome is testable.
 */

import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import {
	REQUIRED_NODE_RANGE as CORE_REQUIRED_NODE_RANGE,
	checkCommandVersion as checkEnvironmentCommandVersion,
	checkNodeVersion as checkEnvironmentNodeVersion,
	checkPlatform as checkEnvironmentPlatform,
	checkHostReachability,
	checkWritableDirectory,
	type EnvironmentCheck,
	type EnvironmentCommandRunner,
	type EnvironmentFetch,
	type EnvironmentWriteProbe,
} from "../../src/core/index.ts";
import {
	DOCS_MCP_URL,
	detectMcpHarnesses,
	resolveMcpConfigTarget,
} from "../../src/utils/command-local/mcp-install-helpers.ts";
import {
	detectInstalledHarnesses,
	skillInstallDirectory,
} from "../../src/utils/command-local/skills-install-helpers.ts";
import { MODELER_RELEASE_URL } from "../modeler/helpers.ts";
import {
	isModelerInstalled,
	windowsModelerInstallDirectory,
} from "../modeler/install-state.ts";
import { SETUP_BLUEPRINTS } from "./blueprint-scaffold.ts";
import { c8runCacheDir } from "./detectors.ts";
import type { SetupComponentId } from "./helpers.ts";

export type PrerequisiteId = "node" | "platform" | "network";

export interface PrerequisiteResult {
	readonly id: PrerequisiteId;
	readonly title: string;
	readonly ok: boolean;
	/** What was found, e.g. "Node.js 22.19.0 is installed; c8ctl needs >=22.20.0." */
	readonly detail: string;
	/** How to fix a failed check. */
	readonly hint?: string;
}

/** The `fetch` subset the network check uses. */
export type PrerequisiteFetch = EnvironmentFetch;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Pages for setting Camunda up by hand, for anyone who cannot meet a
 * prerequisite. Unversioned docs.camunda.io URLs resolve to the current
 * release.
 */
export const MANUAL_SETUP_LINKS: readonly {
	readonly label: string;
	readonly url: string;
}[] = [
	{
		label: "Run your first process without c8ctl",
		url: "https://docs.camunda.io/docs/guides/getting-started-hello-world/",
	},
	{
		label: "Install and start Camunda 8 Run",
		url: "https://docs.camunda.io/docs/self-managed/quickstart/developer-quickstart/c8run/install-start/",
	},
	{
		label: "Install Desktop Modeler",
		url: "https://docs.camunda.io/docs/components/modeler/desktop-modeler/install-the-modeler/",
	},
];

// ── Node.js ────────────────────────────────────────────────────────

/** The Node.js range from c8ctl's `engines.node`, the one npm enforces. */
export const REQUIRED_NODE_RANGE = CORE_REQUIRED_NODE_RANGE;

export function checkNodeVersion({
	version = process.versions.node,
	range = REQUIRED_NODE_RANGE,
}: {
	version?: string;
	range?: string;
} = {}): PrerequisiteResult {
	return asPrerequisiteResult(
		checkEnvironmentNodeVersion({ version, range }),
		"node",
	);
}

// ── Platform ───────────────────────────────────────────────────────

export function checkPlatform({
	platform = process.platform,
	arch = process.arch,
}: {
	platform?: string;
	arch?: string;
} = {}): PrerequisiteResult {
	return asPrerequisiteResult(
		checkEnvironmentPlatform({
			platform,
			arch,
			product: "Camunda 8 Run",
			supportedPlatforms: SUPPORTED_PLATFORMS,
			fix: SUPPORTED_PLATFORM_FIX,
		}),
		"platform",
	);
}

// ── Network ────────────────────────────────────────────────────────

const DEFAULT_DOWNLOAD_URL =
	"https://downloads.camunda.cloud/release/camunda/c8run/";
const DEFAULT_NETWORK_TIMEOUT_MS = 10_000;
export const REQUIRED_GITHUB_CLI_VERSION = "2.95.0";
const SUPPORTED_PLATFORMS = {
	darwin: ["x64", "arm64"],
	linux: ["x64"],
	win32: ["x64"],
} as const satisfies Readonly<Record<string, readonly string[]>>;
const SUPPORTED_PLATFORM_FIX =
	"Camunda 8 Run and Desktop Modeler are available for macOS (x64, arm64), Linux (x64) and Windows (x64).";

/** The download base URL, honouring the same mirror override as the cluster plugin. */
function downloadBaseUrl(env: Env): string {
	return (env.C8CTL_C8RUN_DOWNLOAD_URL || DEFAULT_DOWNLOAD_URL).replace(
		/\/*$/,
		"/",
	);
}

function downloadMirrorHint(env: Env): string | undefined {
	return env.C8CTL_C8RUN_DOWNLOAD_URL
		? "C8CTL_C8RUN_DOWNLOAD_URL points the download at a mirror. Make sure that server is reachable, or unset it to use the Camunda Download Center."
		: undefined;
}

/**
 * Check that the Camunda 8 Run download host answers. Any HTTP response,
 * including a redirect, counts as reachable; a connection failure, a
 * timeout, or a download URL that cannot work fails.
 */
export async function checkNetwork({
	fetch = globalThis.fetch,
	env = process.env,
	timeoutMs = DEFAULT_NETWORK_TIMEOUT_MS,
}: {
	fetch?: PrerequisiteFetch;
	env?: Env;
	timeoutMs?: number;
} = {}): Promise<PrerequisiteResult> {
	return asPrerequisiteResult(
		await checkHostReachability({
			id: "network",
			title: "Network access",
			url: downloadBaseUrl(env),
			fetch,
			env,
			timeoutMs,
			additionalFix: downloadMirrorHint(env),
		}),
		"network",
	);
}

// ── All checks ─────────────────────────────────────────────────────

export async function checkPrerequisites(
	options: {
		version?: string;
		range?: string;
		platform?: string;
		arch?: string;
		fetch?: PrerequisiteFetch;
		env?: Env;
		timeoutMs?: number;
	} = {},
): Promise<PrerequisiteResult[]> {
	return [
		checkNodeVersion(options),
		checkPlatform(options),
		await checkNetwork(options),
	];
}

export interface SetupEnvironmentOptions {
	readonly selected: ReadonlySet<SetupComponentId>;
	readonly cwd: string;
	readonly dataDir: string;
	readonly modelerDataDir: string;
	readonly platform?: string;
	readonly arch?: string;
	readonly home?: string;
	readonly env?: Env;
	readonly fetch?: PrerequisiteFetch;
	readonly commandRunner?: EnvironmentCommandRunner;
	readonly modelerInstalled?: boolean;
	readonly writeProbe?: EnvironmentWriteProbe;
	readonly timeoutMs?: number;
}

/**
 * Check only the environment that the selected setup components will use.
 * Network checks run in parallel; the local checks remain deterministic.
 */
export async function checkSetupEnvironment({
	selected,
	cwd,
	dataDir,
	modelerDataDir,
	platform = process.platform,
	arch = process.arch,
	home = homedir(),
	env = process.env,
	fetch = globalThis.fetch,
	commandRunner,
	modelerInstalled: modelerInstalledOverride,
	writeProbe,
	timeoutMs = DEFAULT_NETWORK_TIMEOUT_MS,
}: SetupEnvironmentOptions): Promise<EnvironmentCheck[]> {
	const results: EnvironmentCheck[] = [
		checkEnvironmentNodeVersion({ range: REQUIRED_NODE_RANGE }),
	];
	let modelerInstalled = modelerInstalledOverride ?? false;
	if (selected.has("modeler") && modelerInstalledOverride === undefined) {
		try {
			modelerInstalled = isModelerInstalled({
				platform,
				home,
				env,
				runner: commandRunner,
			});
		} catch (error) {
			results.push({
				id: "modeler-install-state",
				title: "Desktop Modeler installation",
				status: "fail",
				detail: `Could not determine whether Desktop Modeler is installed (${error instanceof Error ? error.message : String(error)}).`,
				fix: "Check the Homebrew or Windows Package Manager installation state, then run setup again.",
			});
		}
	}
	const usesC8ctlData = (
		["cluster", "modeler", "blueprint", "cluster-mcp"] as const
	).some((component) => selected.has(component));

	if (usesC8ctlData) {
		results.push(
			checkWritableDirectory({
				id: "c8ctl-data-dir",
				title: "c8ctl data directory",
				path: dataDir,
				fix: "Set C8CTL_DATA_DIR to a location writable by the current user, or fix the directory permissions.",
				writeProbe,
			}),
		);
	}

	if (selected.has("cluster") || selected.has("modeler")) {
		results.push(
			checkEnvironmentPlatform({
				platform,
				arch,
				product: selected.has("cluster") ? "Camunda 8 Run" : "Desktop Modeler",
				supportedPlatforms: SUPPORTED_PLATFORMS,
				fix: SUPPORTED_PLATFORM_FIX,
			}),
		);
	}

	if (selected.has("cluster")) {
		results.push(
			checkWritableDirectory({
				id: "c8run-cache",
				title: "Camunda 8 Run cache",
				path: c8runCacheDir({ env, platform, home }),
				fix: "Set C8RUN_CACHE_DIR to a writable location, or fix the cache directory permissions.",
				writeProbe,
			}),
		);
	}

	if (selected.has("modeler")) {
		results.push(
			checkWritableDirectory({
				id: "modeler-data-dir",
				title: "Desktop Modeler configuration",
				path: modelerDataDir,
				fix: "Set C8CTL_MODELER_DIR to a writable location, or fix the configuration directory permissions.",
				writeProbe,
			}),
		);
		if (!modelerInstalled) {
			results.push(
				...checkModelerInstallReadiness({
					platform,
					home,
					env,
					commandRunner,
					writeProbe,
				}),
			);
		}
	}

	if (selected.has("blueprint")) {
		results.push(
			checkWritableDirectory({
				id: "blueprint-directory",
				title: "Blueprint destination",
				path: resolve(cwd, SETUP_BLUEPRINTS[0].id),
				fix: "Choose a working directory that the current user can write to, then run setup again.",
				writeProbe,
			}),
		);
	}

	const usesMcpConfig = selected.has("cluster-mcp") || selected.has("docs-mcp");
	const mcpHarnesses = usesMcpConfig
		? detectMcpHarnesses({ env, home, platform })
		: [];
	if (usesMcpConfig) {
		for (const harness of mcpHarnesses) {
			const id = `mcp-config-${harness.id}`;
			let targetPath: string;
			try {
				targetPath = resolveMcpConfigTarget(harness.path);
			} catch (error) {
				results.push({
					id,
					title: `${harness.id} MCP configuration`,
					status: "fail",
					detail: `Could not resolve ${harness.id} MCP configuration ${harness.path} (${errorCode(error) ?? "path resolution failed"}).`,
					fix: `Make sure the ${harness.id} configuration directory and any symlink target exist and are accessible.`,
				});
				continue;
			}
			results.push(
				checkWritableDirectory({
					id,
					title: `${harness.id} MCP configuration`,
					path: dirname(targetPath),
					fix: `Make the ${harness.id} configuration directory writable by the current user.`,
					writeProbe,
				}),
			);
		}
	}

	const installedHarnesses = selected.has("skills")
		? detectInstalledHarnesses({ env, home, platform })
		: [];
	if (installedHarnesses.length > 0) {
		for (const harness of installedHarnesses) {
			const path = skillInstallDirectory({
				harness,
				env,
				home,
				platform,
			});
			results.push(
				checkWritableDirectory({
					id: `skills-dir-${harness}-1`,
					title: `${harness} skills directory`,
					path,
					fix: `Make the ${harness} skills directory writable by the current user.`,
					writeProbe,
				}),
			);
		}

		results.push(
			checkEnvironmentCommandVersion({
				id: "github-cli",
				title: "GitHub CLI",
				command: "gh",
				args: ["--version"],
				minimumVersion: REQUIRED_GITHUB_CLI_VERSION,
				fix: `Install or update GitHub CLI to version ${REQUIRED_GITHUB_CLI_VERSION} or newer: https://cli.github.com/`,
				runner: commandRunner,
			}),
		);
	}

	const networkChecks: Promise<EnvironmentCheck>[] = [];
	if (selected.has("cluster")) {
		networkChecks.push(
			checkHostReachability({
				id: "c8run-host",
				title: "Camunda 8 Run downloads",
				url: downloadBaseUrl(env),
				fetch,
				env,
				timeoutMs,
				additionalFix: downloadMirrorHint(env),
			}),
		);
	}
	if (selected.has("modeler") && !modelerInstalled) {
		networkChecks.push(
			checkHostReachability({
				id: "modeler-download-host",
				title: "Desktop Modeler download host",
				url: MODELER_RELEASE_URL,
				fetch,
				env,
				timeoutMs,
			}),
		);
	}
	if (selected.has("docs-mcp")) {
		if (mcpHarnesses.length > 0) {
			networkChecks.push(
				checkHostReachability({
					id: "docs-mcp-host",
					title: "Camunda documentation host",
					url: DOCS_MCP_URL,
					fetch,
					env,
					timeoutMs,
				}),
			);
		}
	}
	if (selected.has("blueprint")) {
		networkChecks.push(
			checkHostReachability({
				id: "github-raw-host",
				title: "GitHub raw-content host",
				url: "https://raw.githubusercontent.com/",
				fetch,
				env,
				timeoutMs,
			}),
		);
	}
	if (selected.has("blueprint") || installedHarnesses.length > 0) {
		networkChecks.push(
			checkHostReachability({
				id: "github-host",
				title: "GitHub host",
				url: "https://api.github.com/",
				fetch,
				env,
				timeoutMs,
			}),
		);
	}

	results.push(...(await Promise.all(networkChecks)));
	return results;
}

function checkModelerInstallReadiness({
	platform,
	home,
	env,
	commandRunner,
	writeProbe,
}: {
	readonly platform: string;
	readonly home: string;
	readonly env: Env;
	readonly commandRunner?: EnvironmentCommandRunner;
	readonly writeProbe?: EnvironmentWriteProbe;
}): EnvironmentCheck[] {
	const platformPath = platform === "win32" ? win32.join : join;
	if (platform === "win32") {
		const localAppData =
			env.LOCALAPPDATA || platformPath(home, "AppData", "Local");
		return [
			checkEnvironmentCommandVersion({
				id: "winget",
				title: "Windows Package Manager",
				command: "winget",
				args: ["--version"],
				fix: "Install App Installer from the Microsoft Store to add Windows Package Manager: https://learn.microsoft.com/windows/package-manager/winget/",
				runner: commandRunner,
			}),
			checkWritableDirectory({
				id: "modeler-install-dir",
				title: "Desktop Modeler install directory",
				path: windowsModelerInstallDirectory(localAppData, platformPath),
				fix: "Make the Desktop Modeler installation directory writable by the current user.",
				writeProbe,
			}),
		];
	}

	if (platform === "linux" && process.getuid?.() !== 0) {
		return [
			checkEnvironmentCommandVersion({
				id: "sudo",
				title: "sudo",
				command: "sudo",
				args: ["--version"],
				fix: "Install sudo or run setup from an account with permission to install Desktop Modeler system-wide.",
				runner: commandRunner,
			}),
		];
	}

	if (platform !== "darwin") return [];

	const homebrew = checkEnvironmentCommandVersion({
		id: "homebrew",
		title: "Homebrew",
		command: "brew",
		args: ["--version"],
		fix: "Install Homebrew from https://brew.sh/ or use the direct-download install location.",
		failureStatus: "warn",
		runner: commandRunner,
	});

	const systemApplications = checkWritableDirectory({
		id: "modeler-system-install-dir",
		title: "Desktop Modeler install directory",
		path: "/Applications",
		fix: "Make /Applications writable, or configure Homebrew to use a writable application directory.",
		writeProbe,
	});
	if (homebrew.status === "pass") return [homebrew, systemApplications];
	if (systemApplications.status === "pass") return [systemApplications];

	const userApplications = checkWritableDirectory({
		id: "modeler-user-install-dir",
		title: "Desktop Modeler install directory",
		path: join(home, "Applications"),
		writeProbe,
	});
	if (userApplications.status === "pass") {
		return [
			{
				...userApplications,
				detail: `${userApplications.detail} The installer will use ~/Applications because /Applications is not writable.`,
			},
		];
	}

	return [
		{
			...userApplications,
			id: "modeler-install-dir",
			title: "Desktop Modeler install directory",
			status: "fail",
			detail:
				"Neither /Applications nor ~/Applications is writable by the current user.",
			fix: "Make /Applications or ~/Applications writable, or install Homebrew and run setup again.",
		},
	];
}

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

function asPrerequisiteResult(
	check: EnvironmentCheck,
	id: PrerequisiteId,
): PrerequisiteResult {
	return {
		id,
		title: check.title,
		ok: check.status === "pass",
		detail: check.detail,
		...(check.fix ? { hint: check.fix } : {}),
	};
}

/** Explain the failed checks and point at the manual setup instead. */
export function formatPrerequisiteFailures(
	results: readonly PrerequisiteResult[],
): string {
	const failed = results.filter((result) => !result.ok);
	return [
		"c8ctl setup cannot continue:",
		"",
		...failed.flatMap((result) => [
			`  ✗ ${result.title}: ${result.detail}`,
			...(result.hint ? [`    ${result.hint}`] : []),
		]),
		"",
		"To set up Camunda by hand instead:",
		...MANUAL_SETUP_LINKS.map((link) => `  ${link.label}: ${link.url}`),
	].join("\n");
}
