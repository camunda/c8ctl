/**
 * Pure helpers extracted from `src/commands/open.ts` so tests can import
 * them without violating the test→commands import boundary (#291). The
 * `openAppCommand` / `feedbackCommand` handlers in `src/commands/open.ts`
 * re-import these.
 */

import { spawn } from "node:child_process";
import { platform } from "node:os";
import { getLogger } from "../../core/index.ts";
import { requireOneOf, requirePositional } from "../shared/validation.ts";

export const OPEN_APPS = [
	"operate",
	"tasklist",
	"modeler",
	"optimize",
] as const;
export type AppName = (typeof OPEN_APPS)[number];

type BrowserCommand = {
	command: string;
	args: string[];
	spawnEnv?: NodeJS.ProcessEnv;
	windowsVerbatimArguments?: true;
};

const CMD_OPEN_URL_ENV = "C8CTL_OPEN_URL";
const CMD_UNQUOTABLE_URL = /["\r\n\0]/;

export function isAppName(value: string): value is AppName {
	return OPEN_APPS.some((app) => app === value);
}

/** Pattern that matches a self-managed REST API version suffix, e.g. `/v2` */
const VERSION_SUFFIX_RE = /\/v\d+\/?$/;

/**
 * Derive the URL of a Camunda web application from the cluster base URL.
 *
 * Only supported for self-managed clusters where the base URL is the REST API
 * endpoint (e.g. `http://localhost:8080/v2`). Returns `null` when the URL
 * does not look like a self-managed gateway (no `/v<n>` suffix).
 */
export function deriveAppUrl(baseUrl: string, app: AppName): string | null {
	if (!VERSION_SUFFIX_RE.test(baseUrl)) {
		return null;
	}
	const base = baseUrl.replace(VERSION_SUFFIX_RE, "").replace(/\/$/, "");
	return `${base}/${app}`;
}

/**
 * Determine the platform-appropriate command and arguments to open a URL.
 *
 * WSL is detected explicitly because it reports `linux`, but should use the
 * Windows opener via interop rather than relying on `xdg-open`.
 *
 * Accepts optional overrides for testing.
 */
export function getBrowserCommand(
	url: string,
	plat: NodeJS.Platform = platform(),
	env: Record<string, string | undefined> = process.env,
): BrowserCommand {
	const isWsl =
		plat === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);

	if (plat === "darwin") {
		return { command: "open", args: [url] };
	}
	if (plat === "win32" || isWsl) {
		if (CMD_UNQUOTABLE_URL.test(url)) {
			throw new Error(
				"The URL cannot be passed safely to cmd.exe; open it manually.",
			);
		}
		const spawnEnv: NodeJS.ProcessEnv = { ...env, [CMD_OPEN_URL_ENV]: url };
		if (isWsl) {
			const wslEnvEntries = (env.WSLENV ?? "").split(":").filter(Boolean);
			const existingOpenUrlEntry = wslEnvEntries.find(
				(entry) => entry.split("/")[0] === CMD_OPEN_URL_ENV,
			);
			if (existingOpenUrlEntry === undefined) {
				wslEnvEntries.push(`${CMD_OPEN_URL_ENV}/w`);
			} else {
				const [name, ...flags] = existingOpenUrlEntry.split("/");
				if (flags.includes("u") && !flags.includes("w")) {
					const index = wslEnvEntries.indexOf(existingOpenUrlEntry);
					wslEnvEntries[index] = [
						name,
						...flags.filter((flag) => flag !== "u"),
						"w",
					].join("/");
				}
			}
			spawnEnv.WSLENV = wslEnvEntries.join(":");
		}
		return {
			command: "cmd.exe",
			args: ["/d", "/s", "/c", `start "" "%${CMD_OPEN_URL_ENV}%"`],
			spawnEnv,
			windowsVerbatimArguments: true,
		};
	}
	// Linux
	return { command: "xdg-open", args: [url] };
}

/**
 * Open a URL in the default system browser.
 * Works on macOS, Linux, native Windows, and WSL.
 */
export function openUrl(url: string): void {
	const logger = getLogger();
	const { command, args, spawnEnv, windowsVerbatimArguments } =
		getBrowserCommand(url);
	const child = spawn(command, args, {
		detached: true,
		stdio: "ignore",
		...(spawnEnv ? { env: spawnEnv } : {}),
		...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {}),
	});

	child.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") {
			logger.error(
				`Could not open the browser automatically because '${command}' is not available on PATH.`,
			);
			logger.info(`Open this URL manually: ${url}`, { essential: true });
			return;
		}
		logger.error(`Could not open the browser automatically: ${error.message}`);
		logger.info(`Open this URL manually: ${url}`, { essential: true });
	});

	child.unref();
}

/**
 * Validated inputs for the open command.
 */
export interface OpenAppInput {
	app: AppName;
	profile?: string;
	dryRun?: boolean;
}

const OPEN_USAGE = "Usage: c8 open <app> [--profile <name>]";

/**
 * Validate raw CLI positional + options for the open command.
 * Returns a fully validated and type-narrowed input object.
 * Exits with code 1 on invalid input.
 */
export function validateOpenAppOptions(
	app: string | undefined,
	options: { profile?: string; dryRun?: boolean },
): OpenAppInput {
	return {
		app: requireOneOf(
			requirePositional(app, "Application", OPEN_USAGE),
			OPEN_APPS,
			"application",
			OPEN_USAGE,
		),
		profile: options.profile,
		dryRun: options.dryRun,
	};
}
