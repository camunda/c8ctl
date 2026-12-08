import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { getUserDataDir, isRecord, type Logger } from "../../src/core/index.ts";
import {
	DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
	DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
	downloadWithRetry,
	fetchTextWithRetry,
} from "../shared/download.js";
import { emitSetupProgress } from "../shared/setup-progress.js";
import {
	assertModelerArchiveName,
	assertModelerLinuxReleaseName,
	assertModelerVersion,
	isNewerModelerVersion,
	latestStableModelerVersion,
	MODELER_RELEASE_URL,
	modelerLinuxArchiveName,
	modelerLinuxReleaseName,
	modelerMacArchiveName,
	renderDownloadProgress,
	safePathInside,
	safeRegularFileInside,
	safeReleaseFileInside,
} from "./helpers.ts";

/**
 * The slice of the plugin host context the installer needs.
 */
export interface ModelerInstallContext {
	isDryRun: boolean;
	logger: Logger;
	quiet: boolean;
	expectedRemovalTarget?: ModelerRemovalTarget;
}

export interface ModelerRemovalTarget {
	readonly method: string;
	readonly path: string;
}

/**
 * What an install attempt produced. The plugin handler renders it the same
 * way the command framework renders the matching CommandResult kinds.
 */
export type ModelerInstallResult =
	| { kind: "info"; message: string }
	| { kind: "success"; message: string }
	| { kind: "dryRun"; info: Record<string, unknown> };

const APP_BUNDLE_NAME = "Camunda Modeler.app";
const SYSTEM_APPLICATIONS_DIR = "/Applications";
const MANUAL_DOWNLOAD_URL = MODELER_RELEASE_URL;
const MODELER_DOWNLOAD_MIRROR_ENV = "C8CTL_MODELER_DOWNLOAD_URL";
const MODELER_DOWNLOAD_RETRY_DELAY_ENV =
	"C8CTL_MODELER_DOWNLOAD_RETRY_DELAY_MS";
const MODELER_DOWNLOAD_STALL_TIMEOUT_ENV =
	"C8CTL_MODELER_DOWNLOAD_STALL_TIMEOUT_MS";
const PACKAGE_MANAGER_TIMEOUT_ENV = "C8CTL_MODELER_PACKAGE_MANAGER_TIMEOUT_MS";
const DEFAULT_PACKAGE_MANAGER_TIMEOUT_MS = 15 * 60 * 1000;
const LAUNCH_SERVICES_REGISTER =
	"/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";
// Downloads made outside a browser are not quarantined, so Gatekeeper never
// checks them; require Camunda's Developer ID signature before installing.
const MODELER_CODE_REQUIREMENT =
	'identifier "com.camunda.CamundaModeler" and anchor apple generic and certificate leaf[subject.OU] = "3JVGD57JQZ"';
const WINGET_PACKAGE_ID = "Camunda.Modeler";
const WINGET_PACKAGE = [
	"--id",
	WINGET_PACKAGE_ID,
	"--exact",
	"--source",
	"winget",
];
const WINGET_INSTALL_URL =
	"https://learn.microsoft.com/windows/package-manager/winget/";
// APPINSTALLER_CLI_ERROR_NO_APPLICATIONS_FOUND: `winget list` matched nothing.
const WINGET_NO_APPLICATIONS_FOUND = 0x8a150014;
const WINDOWS_EXECUTABLE = "Camunda Modeler.exe";
const MODELER_FILE_TYPES = ["bpmn", "dmn", "form", "rpa"];
const UNREGISTER_WINDOWS_SCRIPT =
	"$ErrorActionPreference='Stop'; $base=[Microsoft.Win32.Registry]::CurrentUser; " +
	"foreach ($type in @('bpmn','dmn','form','rpa')) { " +
	"$prog='CamundaModeler.'+$type.ToUpper(); " +
	"$path='Software\\Classes\\'+$prog+'\\shell\\open\\command'; " +
	"$key=$base.OpenSubKey($path); " +
	"if ($key -and $key.GetValue('') -ieq ('\"'+$env:C8CTL_TARGET+'\" \"%1\"')) { " +
	"$key.Close(); $ext=$base.OpenSubKey('Software\\Classes\\.'+$type,$true); " +
	"if ($ext) { if ($ext.GetValue('') -ieq $prog) { $ext.DeleteValue('', $false) }; $ext.Close() }; " +
	"Remove-Item -LiteralPath ('Registry::HKEY_CURRENT_USER\\Software\\Classes\\'+$prog) -Recurse -Force " +
	"} elseif ($key) { $key.Close() } }; " +
	"$shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($env:C8CTL_SHORTCUT); " +
	"if ((Test-Path -LiteralPath $env:C8CTL_SHORTCUT) -and $shortcut.TargetPath -ieq $env:C8CTL_TARGET) { " +
	"Remove-Item -LiteralPath $env:C8CTL_SHORTCUT -Force }";
// Both paths arrive through the environment, so they need no quoting.
const CREATE_SHORTCUT_SCRIPT =
	"$ErrorActionPreference = 'Stop'; $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($env:C8CTL_SHORTCUT); $shortcut.TargetPath = $env:C8CTL_TARGET; $shortcut.Save()";
// Camunda's Linux installation docs extract the release into /usr/bin as root
// and link its launcher there.
const LINUX_INSTALL_ROOT = "/usr/bin";
const LINUX_EXECUTABLE = "camunda-modeler";
// Use a fixed lock path: Linux operations modify shared /usr/bin files, and
// macOS operations share their cached archives and installed app bundle.
const MODELER_LIFECYCLE_LOCK = "/tmp/c8ctl-modeler-lifecycle.lock";
const MODELER_LIFECYCLE_RECLAIM_LOCK = `${MODELER_LIFECYCLE_LOCK}.reclaim`;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Read `error.code` without an `as NodeJS.ErrnoException` cast. */
function errorCode(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error) {
		const { code } = error;
		if (typeof code === "string") return code;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Modeler lifecycle lock — Linux operations share release directories and the
// launcher in /usr/bin; macOS operations share cached archives and app bundles.
// Without serialisation, one run could delete files another is using.
//
// The lock file holds `{pid, token}` JSON and is created atomically with
// "wx". A lock is reclaimed only when its owner process is dead (or the
// file is unreadable) — never because it is old, since a continuously
// progressing download has no total time limit. Reclamation itself runs
// under a meta-lock so two runs that both found the main lock stale cannot
// delete each other's freshly acquired lock, and a run only ever unlinks a
// lock carrying its own token.
// ---------------------------------------------------------------------------

type LifecycleLockPayload = { pid: number; token: string };

// Identifies the locks this invocation created, so release and reclamation
// never touch another run's lock.
const lifecycleToken = randomUUID();

function readLifecycleLock(path: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		// Signal 0 only tests existence. EPERM means the process exists but
		// belongs to someone else — still alive.
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

function isStaleLock(path: string): boolean {
	const pid = readLifecycleLock(path)?.pid;
	if (typeof pid !== "number" || !Number.isInteger(pid)) return true;
	return !isProcessAlive(pid);
}

function tryCreateLifecycleLock(path: string): boolean {
	const payload: LifecycleLockPayload = {
		pid: process.pid,
		token: lifecycleToken,
	};
	// Publish a fully written owner record atomically: a "wx" create on the
	// lock itself would expose an empty file that another run could reclaim
	// as stale while its owner is alive. The staging file is unique to this
	// invocation, and the hard link fails with EEXIST if the lock exists.
	const staging = `${path}.${process.pid}.${lifecycleToken}`;
	writeFileSync(staging, JSON.stringify(payload), { flag: "wx", mode: 0o644 });
	try {
		linkSync(staging, path);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	} finally {
		try {
			unlinkSync(staging);
		} catch {
			// Best effort — the staging file is unique and inert.
		}
	}
}

/** Unlink only the lock this invocation created — never another run's. */
function releaseOwnLifecycleLock(path: string): void {
	if (readLifecycleLock(path)?.token !== lifecycleToken) return;
	try {
		unlinkSync(path);
	} catch {
		// Already gone — a signal handler may have raced the normal finally.
	}
}

function lifecycleLockBusy(): Error {
	return new Error(
		`Another c8ctl Modeler operation is in progress. Wait for it to finish, or remove ${MODELER_LIFECYCLE_LOCK} if you are sure none is running.`,
	);
}

/**
 * Reclaim a dead owner's main lock under the reclamation meta-lock, then
 * create our own. Returns true when the main lock was acquired this way.
 */
function reclaimStaleLifecycleLock(logger: Logger): boolean {
	if (!tryCreateLifecycleLock(MODELER_LIFECYCLE_RECLAIM_LOCK)) {
		// Fail closed: never reclaim the meta-lock itself. Checking a stale
		// meta-lock and unlinking it cannot be atomic, so two runs doing so
		// could delete a freshly acquired replacement and both enter main-lock
		// reclamation. The critical section is a few syscalls, so a leftover
		// meta-lock means a killed reclaimer — leave recovery to the user.
		throw new Error(
			`Another c8ctl Modeler operation is recovering an interrupted run's lock. If no such operation is running, remove ${MODELER_LIFECYCLE_RECLAIM_LOCK} and ${MODELER_LIFECYCLE_LOCK} manually.`,
		);
	}
	try {
		// Re-verify under the meta-lock: the stale main lock may already be
		// gone or have been replaced by a live owner.
		if (
			!pathExists(MODELER_LIFECYCLE_LOCK) ||
			!isStaleLock(MODELER_LIFECYCLE_LOCK)
		) {
			return false;
		}
		logger.warn(
			`Reclaiming a stale Camunda Modeler lifecycle lock at ${MODELER_LIFECYCLE_LOCK} from a previous run.`,
		);
		try {
			unlinkSync(MODELER_LIFECYCLE_LOCK);
		} catch (error) {
			throw new Error(
				`Could not reclaim the stale Modeler lifecycle lock at ${MODELER_LIFECYCLE_LOCK} (${errorMessage(error)}). Remove it manually if no other c8ctl modeler command is running.`,
			);
		}
		return tryCreateLifecycleLock(MODELER_LIFECYCLE_LOCK);
	} finally {
		releaseOwnLifecycleLock(MODELER_LIFECYCLE_RECLAIM_LOCK);
	}
}

/**
 * Acquire the Modeler lifecycle lock or throw with a user-actionable message.
 * A live owner's lock is never reclaimed, no matter its age.
 */
function acquireModelerLifecycleLock(logger: Logger): void {
	if (tryCreateLifecycleLock(MODELER_LIFECYCLE_LOCK)) return;
	if (
		isStaleLock(MODELER_LIFECYCLE_LOCK) &&
		reclaimStaleLifecycleLock(logger)
	) {
		return;
	}
	throw lifecycleLockBusy();
}

function releaseModelerLifecycleLock(): void {
	releaseOwnLifecycleLock(MODELER_LIFECYCLE_LOCK);
}

/**
 * Run `body` while the Modeler lifecycle lock is held. Signal handlers
 * remember the first signal. Operation-specific handlers abort active work
 * and re-raise after cleanup; keep our listeners installed to defer that
 * re-raise until the lock can be safely released. Synchronous `spawnSync`
 * work defers signal delivery until the body returns, so keep the listeners
 * through a poll phase before removing them and re-raising the signal.
 */
async function withModelerLifecycleLock(
	ctx: ModelerInstallContext,
	body: () => ModelerInstallResult | Promise<ModelerInstallResult>,
): Promise<ModelerInstallResult> {
	acquireModelerLifecycleLock(ctx.logger);
	let interruptedSignal: NodeJS.Signals | undefined;
	const onSignal = (signal: NodeJS.Signals): void => {
		interruptedSignal ??= signal;
	};
	const onSigint = (): void => onSignal("SIGINT");
	const onSigterm = (): void => onSignal("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	try {
		return await body();
	} finally {
		await new Promise<void>((resolve) =>
			setImmediate(() => setImmediate(resolve)),
		);
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		releaseModelerLifecycleLock();
		if (interruptedSignal) process.kill(process.pid, interruptedSignal);
	}
}

/**
 * Progress chatter that `quiet` suppresses (download and install
 * announcements); warnings and failure diagnostics still surface.
 */
function reportProgress(
	{ logger, quiet }: Pick<ModelerInstallContext, "logger" | "quiet">,
	message: string,
): void {
	if (!quiet) logger.info(message);
}

function manualDownloadError(message: string): Error {
	return new Error(`${message}. Download manually from ${MANUAL_DOWNLOAD_URL}`);
}

/** winget exits with HRESULTs, which its documentation lists in hex. */
function formatExitCode(status: number | null): string {
	return status !== null && status > 0xffff
		? `0x${status.toString(16).toUpperCase()}`
		: String(status);
}

/** Every command the installer runs; no outside value can choose it. */
type InstallerCommand =
	| "ditto"
	| "codesign"
	| "brew"
	| "winget"
	| "powershell"
	| "/bin/bash"
	| "sudo"
	| RootCommand;

/** Commands run as root on Linux. */
type RootCommand = "true" | "rm" | "tar" | "chmod" | "ln" | "mv";

function isPackageManagerCommand(
	command: string,
): command is "brew" | "winget" {
	return command === "brew" || command === "winget";
}

function packageManagerTimeoutMs(): number {
	const raw = process.env[PACKAGE_MANAGER_TIMEOUT_ENV];
	if (raw === undefined || raw.trim() === "") {
		return DEFAULT_PACKAGE_MANAGER_TIMEOUT_MS;
	}
	const timeout = Number(raw);
	return Number.isSafeInteger(timeout) && timeout > 0
		? timeout
		: DEFAULT_PACKAGE_MANAGER_TIMEOUT_MS;
}

function millisecondsFromEnv(
	name: string,
	fallback: number,
	{ allowZero = true }: { allowZero?: boolean } = {},
): number {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
		return fallback;
	}
	return value;
}

function packageManagerTimeoutError(
	description: string,
	command: "brew" | "winget",
	args: string[],
	timeoutMs: number,
	cause: Error,
): Error {
	const seconds = timeoutMs / 1000;
	const timeout = Number.isInteger(seconds)
		? `${seconds} seconds`
		: `${seconds.toFixed(1)} seconds`;
	return new Error(
		`${description} timed out after ${timeout} while running \`${command} ${args.join(" ")}\`. Check your network connection and try again.`,
		{ cause },
	);
}

function runCommand(
	command: InstallerCommand,
	args: string[],
	{
		failureMessage,
		quiet,
		stdin = "inherit",
		env,
		activityLabel,
	}: {
		failureMessage: string;
		quiet: boolean;
		stdin?: "inherit" | "ignore";
		env?: NodeJS.ProcessEnv;
		activityLabel?: string;
	},
): void {
	if (activityLabel) {
		emitSetupProgress({
			version: 1,
			type: "activity",
			phase: "start",
			label: activityLabel,
		});
	}
	let succeeded = false;
	try {
		const packageManager = isPackageManagerCommand(command)
			? command
			: undefined;
		const timeoutMs = packageManager ? packageManagerTimeoutMs() : undefined;
		const result = spawnSync(command, args, {
			encoding: "utf8",
			stdio: quiet
				? [stdin, "pipe", "pipe"]
				: [stdin, process.stderr.fd, process.stderr.fd],
			...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
			env,
		});
		const diagnostics = quiet
			? `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
			: "";
		const details = diagnostics ? `\n${diagnostics}` : "";
		if (result.error) {
			if (
				packageManager !== undefined &&
				timeoutMs !== undefined &&
				errorCode(result.error) === "ETIMEDOUT"
			) {
				throw packageManagerTimeoutError(
					failureMessage,
					packageManager,
					args,
					timeoutMs,
					result.error,
				);
			}
			throw new Error(`${failureMessage}: ${result.error.message}${details}`);
		}
		if (result.status !== 0) {
			throw new Error(
				`${failureMessage} (exit code ${formatExitCode(result.status)}).${details}`,
			);
		}
		succeeded = true;
	} finally {
		if (activityLabel) {
			emitSetupProgress({
				version: 1,
				type: "activity",
				phase: "end",
				label: activityLabel,
				success: succeeded,
			});
		}
	}
}

function registerWithLaunchServices(appPath: string, logger: Logger): void {
	const result = spawnSync(LAUNCH_SERVICES_REGISTER, ["-f", appPath], {
		stdio: "ignore",
	});
	if (result.error || result.status !== 0) {
		logger.warn(
			`Could not register ${appPath} with macOS Launch Services. Open Camunda Modeler once so macOS picks up its file associations.`,
		);
	}
}

function unregisterWithLaunchServices(appPath: string, logger: Logger): void {
	const result = spawnSync(LAUNCH_SERVICES_REGISTER, ["-u", "-f", appPath], {
		stdio: "ignore",
	});
	if (result.error || result.status !== 0) {
		logger.warn(
			`Could not unregister ${appPath} from macOS Launch Services. Remove its file associations manually if they remain.`,
		);
	}
}

/** Whether a package manager is on PATH; one that is present but broken is an error. */
function hasPackageManager(command: string, name: string): boolean {
	const args = ["--version"];
	const packageManager = isPackageManagerCommand(command) ? command : undefined;
	const timeoutMs = packageManager ? packageManagerTimeoutMs() : undefined;
	const result = spawnSync(command, args, {
		stdio: "ignore",
		...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
	});
	if (result.error) {
		if (
			packageManager !== undefined &&
			timeoutMs !== undefined &&
			errorCode(result.error) === "ETIMEDOUT"
		) {
			throw packageManagerTimeoutError(
				`Could not check ${name}`,
				packageManager,
				args,
				timeoutMs,
				result.error,
			);
		}
		if ("code" in result.error && result.error.code === "ENOENT") return false;
		throw new Error(`Could not check ${name}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		throw new Error(
			`${name} is available but \`${command} --version\` failed (exit code ${formatExitCode(result.status)})`,
		);
	}
	return true;
}

/** Runs a package query that exits with 0 when Modeler is installed and `notInstalledStatus` when it is not. */
function isInstalledWith({
	command,
	args,
	notInstalledStatus,
	description,
}: {
	command: string;
	args: string[];
	notInstalledStatus: number;
	description: string;
}): boolean {
	const packageManager = isPackageManagerCommand(command) ? command : undefined;
	const timeoutMs = packageManager ? packageManagerTimeoutMs() : undefined;
	const result = spawnSync(command, args, {
		stdio: "ignore",
		...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
	});
	if (result.error) {
		if (
			packageManager !== undefined &&
			timeoutMs !== undefined &&
			errorCode(result.error) === "ETIMEDOUT"
		) {
			throw packageManagerTimeoutError(
				`Could not check ${description}`,
				packageManager,
				args,
				timeoutMs,
				result.error,
			);
		}
		throw new Error(`Could not check ${description}: ${result.error.message}`);
	}
	if (result.status === 0) return true;
	if (result.status === notInstalledStatus) return false;
	throw new Error(
		`Could not check ${description} (exit code ${formatExitCode(result.status)})`,
	);
}

function userApplicationsDir(): string {
	return join(homedir(), "Applications");
}

function findInstalledModeler(): string | undefined {
	return [SYSTEM_APPLICATIONS_DIR, userApplicationsDir()]
		.map((dir) => join(dir, APP_BUNDLE_NAME))
		.find((location) => existsSync(location));
}

function resolveHomebrewModelerPath(): string {
	const failureMessage =
		"Could not locate the Camunda Modeler app installed by Homebrew";
	const args = ["list", "--cask", "camunda-modeler"];
	const timeoutMs = packageManagerTimeoutMs();
	const result = spawnSync("brew", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", process.stderr.fd],
		timeout: timeoutMs,
	});
	if (result.error) {
		if (errorCode(result.error) === "ETIMEDOUT") {
			throw packageManagerTimeoutError(
				failureMessage,
				"brew",
				args,
				timeoutMs,
				result.error,
			);
		}
		throw new Error(`${failureMessage}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		throw new Error(`${failureMessage} (exit code ${String(result.status)}).`);
	}
	const appPath = result.stdout
		.split(/\r?\n/)
		.find((path) => path.endsWith(`/${APP_BUNDLE_NAME}`));
	if (!appPath) {
		throw new Error(
			`${failureMessage}. Run \`brew list --cask camunda-modeler\` to check the installation.`,
		);
	}
	// Homebrew keeps a Caskroom symlink to the configured app directory.
	return realpathSync(appPath);
}

/** Standard (non-admin) users cannot write to /Applications. */
function installApplicationsDir(): string {
	try {
		accessSync(SYSTEM_APPLICATIONS_DIR, constants.W_OK);
		return SYSTEM_APPLICATIONS_DIR;
	} catch {
		return userApplicationsDir();
	}
}

async function fetchReleaseIndex(
	signal: AbortSignal,
	{ maxRetries, logger }: { maxRetries?: number; logger?: Logger } = {},
): Promise<string> {
	return fetchTextWithRetry({
		url: `${modelerDownloadBaseUrl()}/`,
		sourceName: "the Camunda Modeler release server",
		mirrorEnvVar: MODELER_DOWNLOAD_MIRROR_ENV,
		manualDownloadUrl: MANUAL_DOWNLOAD_URL,
		maxRetries,
		logger,
		retryDelayMs: millisecondsFromEnv(
			MODELER_DOWNLOAD_RETRY_DELAY_ENV,
			DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
		),
		signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
	});
}

function modelerDownloadBaseUrl(): string {
	return (
		process.env[MODELER_DOWNLOAD_MIRROR_ENV] || MODELER_RELEASE_URL
	).replace(/\/+$/, "");
}

/**
 * Warn when an existing installation has an update available, so a skipped
 * install does not silently keep an outdated Modeler. Advisory only: the
 * installation works either way, so a failed check never fails the install.
 */
async function warnIfUpdateAvailable(
	logger: Logger,
	findUpdate: () => string | undefined | Promise<string | undefined>,
): Promise<void> {
	try {
		const update = await findUpdate();
		if (update) {
			logger.warn(`${update} Run \`c8ctl modeler update\` to update it.`);
		}
	} catch (error) {
		logger.debug(
			`Could not check for a newer Camunda Modeler: ${errorMessage(error)}`,
		);
	}
}

/** Describes the newer stable release, if `installedVersion` is behind it. */
async function newerReleaseThan(
	installedVersion: string,
): Promise<string | undefined> {
	const interrupts = registerDownloadInterrupts("Modeler update check");
	let latestVersion: string;
	try {
		latestVersion = latestStableModelerVersion(
			await fetchReleaseIndex(
				AbortSignal.any([interrupts.signal, AbortSignal.timeout(10_000)]),
				// An advisory check must not stall the install on a flaky server.
				{ maxRetries: 0 },
			),
		);
	} finally {
		interrupts.cleanup();
	}
	return isNewerModelerVersion(latestVersion, installedVersion)
		? `Camunda Modeler ${installedVersion} is installed, but ${latestVersion} is available.`
		: undefined;
}

function modelerDownloadDirectory(): string {
	const directory = join(getUserDataDir(), "downloads", "modeler");
	mkdirSync(directory, { recursive: true });
	// A relative C8CTL_DATA_DIR must still yield an absolute download path.
	return resolve(directory);
}

function modelerDownloadUrl(version: string, archiveName: string): string {
	return `${modelerDownloadBaseUrl()}/${version}/${archiveName}`;
}

function removeModelerDownload(archivePath: string): void {
	rmSync(archivePath, { force: true });
	rmSync(`${archivePath}.resume.json`, { force: true });
}

async function downloadArchive({
	url,
	destination,
	logger,
	quiet,
	signal: interruptionSignal,
}: {
	url: string;
	destination: string;
	logger: Logger;
	quiet: boolean;
	signal: AbortSignal;
}): Promise<void> {
	const live =
		!quiet &&
		Boolean(process.stderr.isTTY) &&
		process.env.TERM !== "dumb" &&
		logger.mode === "text";
	const startedAt = Date.now();
	let received = 0;
	let transferred = 0;
	let total = 0;
	let renderedAt = 0;
	const render = (): void => {
		const frame = renderDownloadProgress({
			received,
			transferred,
			total,
			elapsedMs: Date.now() - startedAt,
			columns: process.stderr.columns || 80,
			color: process.env.NO_COLOR === undefined,
		});
		process.stderr.write(`\r\u001b[2K${frame}`);
		renderedAt = Date.now();
	};

	try {
		const result = await downloadWithRetry({
			url,
			targetFile: destination,
			logger,
			label: "Camunda Modeler",
			sourceName: "the Camunda Modeler release server",
			mirrorEnvVar: MODELER_DOWNLOAD_MIRROR_ENV,
			downloadDirectoryEnvVar: "C8CTL_DATA_DIR",
			manualDownloadUrl: url,
			retryDelayMs: millisecondsFromEnv(
				MODELER_DOWNLOAD_RETRY_DELAY_ENV,
				DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
			),
			stallTimeoutMs: millisecondsFromEnv(
				MODELER_DOWNLOAD_STALL_TIMEOUT_ENV,
				DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
				{ allowZero: false },
			),
			signal: interruptionSignal,
			emitConsoleProgress: false,
			includeHttpFailureHints: true,
			onProgress: (progress) => {
				received = progress.received;
				transferred = progress.transferred;
				total = progress.total;
				if (live && received > 0 && Date.now() - renderedAt >= 100) {
					render();
				}
			},
		});
		if (!live && !quiet) {
			logger.info(`Downloaded ${(result.bytes / 1_048_576).toFixed(1)} MB.`);
		}
	} finally {
		if (live && received > 0) {
			render();
			process.stderr.write("\n");
		}
	}
}

/** Downloads the latest stable release with persisted resume support. */
async function downloadLatestRelease({
	platform,
	archiveName,
	logger,
	quiet,
	signal,
}: {
	platform: string;
	archiveName: (version: string) => string;
	logger: Logger;
	quiet: boolean;
	signal: AbortSignal;
}): Promise<{ version: string; archivePath: string }> {
	const version = assertModelerVersion(
		latestStableModelerVersion(await fetchReleaseIndex(signal, { logger })),
	);
	const name = assertModelerArchiveName(archiveName(version));
	const archivePath = join(modelerDownloadDirectory(), name);
	reportProgress(
		{ logger, quiet },
		`Downloading Camunda Modeler ${version} for ${platform}...`,
	);
	await downloadArchive({
		url: modelerDownloadUrl(version, name),
		destination: archivePath,
		logger,
		quiet,
		signal,
	});
	return { version, archivePath };
}

async function downloadReleaseVersion({
	version,
	platform,
	archiveName,
	logger,
	quiet,
	signal,
}: {
	version: string;
	platform: string;
	archiveName: (version: string) => string;
	logger: Logger;
	quiet: boolean;
	signal: AbortSignal;
}): Promise<{ version: string; archivePath: string }> {
	const name = assertModelerArchiveName(
		archiveName(assertModelerVersion(version)),
	);
	const archivePath = join(modelerDownloadDirectory(), name);
	reportProgress(
		{ logger, quiet },
		`Downloading Camunda Modeler ${version} for ${platform}...`,
	);
	await downloadArchive({
		url: modelerDownloadUrl(version, name),
		destination: archivePath,
		logger,
		quiet,
		signal,
	});
	return { version, archivePath };
}

function registerDownloadInterrupts(operation: string): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const controller = new AbortController();
	let interruptedSignal: NodeJS.Signals | undefined;
	const interrupt = (signal: NodeJS.Signals): void => {
		interruptedSignal ??= signal;
		controller.abort(new Error(`${operation} interrupted by ${signal}`));
	};
	const onSigint = (): void => interrupt("SIGINT");
	const onSigterm = (): void => interrupt("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);

	return {
		signal: controller.signal,
		cleanup: () => {
			process.off("SIGINT", onSigint);
			process.off("SIGTERM", onSigterm);
			if (interruptedSignal) process.kill(process.pid, interruptedSignal);
		},
	};
}

async function installFromOfficialDownload({
	applicationsDir,
	logger,
	quiet,
}: {
	applicationsDir: string;
	logger: Logger;
	quiet: boolean;
}): Promise<{ version: string; destination: string }> {
	const destination = join(applicationsDir, APP_BUNDLE_NAME);
	const controller = new AbortController();
	let interruptedSignal: NodeJS.Signals | undefined;
	const interrupt = (signal: NodeJS.Signals): void => {
		interruptedSignal ??= signal;
		controller.abort(new Error(`Installation interrupted by ${signal}`));
	};
	const onSigint = (): void => interrupt("SIGINT");
	const onSigterm = (): void => interrupt("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);

	try {
		const { version, archivePath } = await downloadLatestRelease({
			platform: "macOS",
			archiveName: (version) => modelerMacArchiveName(version, process.arch),
			logger,
			quiet,
			signal: controller.signal,
		});

		if (applicationsDir !== SYSTEM_APPLICATIONS_DIR) {
			mkdirSync(applicationsDir, { recursive: true });
		}
		// Extract next to the destination: publishing is then an atomic rename,
		// and a failed or rejected extraction never leaves a partial bundle.
		const stagingDir = mkdtempSync(join(applicationsDir, ".c8ctl-modeler-"));
		try {
			reportProgress(
				{ logger, quiet },
				`Installing Camunda Modeler to ${destination}...`,
			);
			runCommand("ditto", ["-x", "-k", archivePath, stagingDir], {
				failureMessage: "Could not extract Camunda Modeler",
				quiet,
			});
			removeModelerDownload(archivePath);
			const stagedApp = join(stagingDir, APP_BUNDLE_NAME);
			if (!existsSync(stagedApp)) {
				throw manualDownloadError(
					`The Camunda Modeler ${version} archive did not contain ${APP_BUNDLE_NAME}`,
				);
			}
			runCommand(
				"codesign",
				[
					"--verify",
					"--deep",
					"--strict",
					`-R=${MODELER_CODE_REQUIREMENT}`,
					stagedApp,
				],
				{
					failureMessage:
						"The downloaded Camunda Modeler is not signed by Camunda; refusing to install it",
					quiet,
				},
			);
			renameSync(stagedApp, destination);
		} finally {
			rmSync(stagingDir, { recursive: true, force: true });
		}

		registerWithLaunchServices(destination, logger);
		return { version, destination };
	} finally {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		// Re-raise after cleanup so the shell still sees the original signal.
		if (interruptedSignal) process.kill(process.pid, interruptedSignal);
	}
}

/** winget's portable installs set up neither file associations nor a Start Menu entry. */
function registerWithWindows(executable: string, logger: Logger): void {
	// The per-user keys of Modeler's support/fileassoc.reg; its register script
	// breaks on paths with spaces and leaves the command unquoted.
	const registered = MODELER_FILE_TYPES.flatMap(
		(type): Array<[key: string, value: string]> => {
			const progId = `CamundaModeler.${type.toUpperCase()}`;
			const progIdKey = `HKCU\\Software\\Classes\\${progId}`;
			return [
				[`HKCU\\Software\\Classes\\.${type}`, progId],
				[progIdKey, `${type.toUpperCase()} file`],
				[`${progIdKey}\\DefaultIcon`, `${executable},0`],
				[`${progIdKey}\\shell\\open\\command`, `"${executable}" "%1"`],
			];
		},
	).every(([key, value]) => {
		const result = spawnSync("reg", ["add", key, "/ve", "/d", value, "/f"], {
			stdio: "ignore",
		});
		return !result.error && result.status === 0;
	});
	if (!registered) {
		logger.warn(
			'Could not register Camunda Modeler for .bpmn, .dmn, .form, and .rpa files. Choose it with "Open with" instead.',
		);
	}

	const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
	const shortcut = join(
		appData,
		"Microsoft",
		"Windows",
		"Start Menu",
		"Programs",
		"Camunda Modeler.lnk",
	);
	const result = spawnSync(
		"powershell",
		["-NoProfile", "-NonInteractive", "-Command", CREATE_SHORTCUT_SCRIPT],
		{
			stdio: "ignore",
			env: {
				...process.env,
				C8CTL_SHORTCUT: shortcut,
				C8CTL_TARGET: executable,
			},
		},
	);
	if (result.error || result.status !== 0) {
		logger.warn(
			`Could not add Camunda Modeler to the Start Menu. Start it from ${executable}.`,
		);
	}
}

const WINGET_UPDATE_NOTICE =
	"A newer Camunda Modeler is available with winget.";

async function installOnWindows({
	isDryRun,
	logger,
	quiet,
}: ModelerInstallContext): Promise<ModelerInstallResult> {
	const localAppData =
		process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
	const installDir = join(localAppData, "Programs", "Camunda Modeler");
	const executable = join(installDir, WINDOWS_EXECUTABLE);
	if (existsSync(executable)) {
		// `modeler update` only updates winget installations, so only those
		// are checked.
		await warnIfUpdateAvailable(logger, () =>
			wingetUpgradeAvailable() ? WINGET_UPDATE_NOTICE : undefined,
		);
		return {
			kind: "info",
			message: `Camunda Modeler is already installed at ${installDir}; skipping installation.`,
		};
	}

	// Any winget failure, such as a source blocked by policy or no build for
	// this machine, ends with the manual download link.
	try {
		if (!hasPackageManager("winget", "winget")) {
			throw new Error(
				`winget is not available (install it from ${WINGET_INSTALL_URL})`,
			);
		}
		if (
			isInstalledWith({
				command: "winget",
				args: ["list", ...WINGET_PACKAGE],
				notInstalledStatus: WINGET_NO_APPLICATIONS_FOUND,
				description: "the winget Modeler package",
			})
		) {
			await warnIfUpdateAvailable(logger, () =>
				wingetUpgradeAvailable() ? WINGET_UPDATE_NOTICE : undefined,
			);
			return {
				kind: "info",
				message:
					"Camunda Modeler is already installed with winget; skipping installation.",
			};
		}
		if (isDryRun) {
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: "modeler install",
					message: `Dry run: would install Camunda Modeler to ${installDir} with \`winget install --id ${WINGET_PACKAGE_ID}\`.`,
				},
			};
		}

		reportProgress(
			{ logger, quiet },
			"Installing Camunda Modeler with winget...",
		);
		// winget picks the build for this machine, verifies its checksum, and
		// lists it under Installed apps, so `winget upgrade` can update it.
		// User scope needs no administrator rights, whatever winget's settings prefer.
		runCommand(
			"winget",
			[
				"install",
				...WINGET_PACKAGE,
				"--scope",
				"user",
				"--location",
				installDir,
			],
			{
				failureMessage: "winget could not install Camunda Modeler",
				quiet,
				activityLabel: "Installing Camunda Modeler with winget",
			},
		);
	} catch (error) {
		throw manualDownloadError(errorMessage(error));
	}
	registerWithWindows(executable, logger);
	return {
		kind: "success",
		message: `Installed Camunda Modeler with winget to ${installDir}.`,
	};
}

/** Like a shell's command lookup: the first executable regular file on PATH. */
function findOnPath(command: string): string | undefined {
	const path = process.env.PATH;
	if (path === undefined) return undefined;
	return path
		.split(delimiter)
		.map((dir) => join(dir || ".", command))
		.find((path) => {
			try {
				accessSync(path, constants.X_OK);
				return statSync(path).isFile();
			} catch {
				return false;
			}
		});
}

/** Runs `args` as root: directly when c8ctl runs as root, otherwise with sudo. */
function runAsRoot(
	[command, ...args]: [RootCommand, ...string[]],
	failureMessage: string,
	quiet: boolean,
	includeManualDownload = true,
): void {
	try {
		if (process.getuid?.() === 0) {
			runCommand(command, args, { failureMessage, quiet });
		} else {
			runCommand("sudo", [command, ...args], { failureMessage, quiet });
		}
	} catch (error) {
		const message = errorMessage(error);
		throw includeManualDownload
			? manualDownloadError(message)
			: new Error(message);
	}
}

/** Modeler's own script installs its desktop entry, icons, and MIME types for the current user. */
function registerWithDesktop({
	installDir,
	logger,
	quiet,
}: {
	installDir: string;
	logger: Logger;
	quiet: boolean;
}): void {
	const script = join(installDir, "support", "xdg_register.sh");
	const safeScript = (): string => linuxReleaseFile(script, installDir);
	// The script reports success even when the xdg-utils it calls are missing.
	if (!findOnPath("xdg-mime")) {
		logger.warn(
			`Could not register Camunda Modeler for .bpmn, .dmn, .form, and .rpa files because xdg-utils is not installed. Install xdg-utils, then run ${script}.`,
		);
		return;
	}
	// Keep the interpreter fixed; the script path is versioned release data.
	try {
		runCommand("/bin/bash", ["--", safeScript()], {
			failureMessage: `Could not register Camunda Modeler for .bpmn, .dmn, .form, and .rpa files. Run ${script} to retry.`,
			quiet,
			stdin: "ignore",
		});
	} catch (error) {
		logger.warn(errorMessage(error));
	}
}

function unregisterWithDesktop({
	installDir,
	logger,
	quiet,
}: {
	installDir: string;
	logger: Logger;
	quiet: boolean;
}): void {
	const script = join(installDir, "support", "xdg_unregister.sh");
	const safeScript = (): string => linuxReleaseFile(script, installDir);
	if (!existsSync(script)) {
		logger.warn(
			`Could not unregister Camunda Modeler file types because ${script} is missing.`,
		);
		return;
	}
	const missingTools = [
		"xdg-mime",
		"xdg-desktop-menu",
		"xdg-icon-resource",
	].filter((tool) => !findOnPath(tool));
	if (missingTools.length > 0) {
		logger.warn(
			`Could not unregister Camunda Modeler file types because these xdg-utils are not installed: ${missingTools.join(", ")}.`,
		);
		return;
	}
	try {
		runCommand("/bin/bash", ["--", safeScript()], {
			failureMessage: `Could not unregister Camunda Modeler file types using ${script}`,
			quiet,
			stdin: "ignore",
		});
	} catch (error) {
		logger.warn(`${errorMessage(error)} File registrations may remain.`);
	}
}

/**
 * A regular file inside a release directory, whose resolved location must also
 * stay inside the install root: a release directory that is a symlink out of
 * the install root is refused, so nothing outside it is run or chmod-ed as root.
 */
function linuxReleaseFile(path: string, installDir: string): string {
	return safeReleaseFileInside({
		path,
		dir: installDir,
		root: LINUX_INSTALL_ROOT,
	});
}

/** The launcher symlink, validated as a path inside the install root. */
function linuxLauncherPath(name: string = LINUX_EXECUTABLE): string {
	return safePathInside(join(LINUX_INSTALL_ROOT, name), LINUX_INSTALL_ROOT);
}

/** The launcher's relative link target for a validated release directory. */
function linuxLauncherTarget(releaseName: string): string {
	return join(assertModelerLinuxReleaseName(releaseName), LINUX_EXECUTABLE);
}

/** Extract a validated archive into the install root as root. */
function extractLinuxArchive(archivePath: string, quiet: boolean): void {
	runAsRoot(
		[
			"tar",
			"--no-same-owner",
			"-xzf",
			archivePath,
			"-C",
			safePathInside(LINUX_INSTALL_ROOT, "/"),
		],
		"Could not extract Camunda Modeler",
		quiet,
	);
}

/** Set the setuid bit on chrome-sandbox, only if it is a regular file inside the release. */
function setUpLinuxSandbox(installDir: string, quiet: boolean): void {
	const releaseDir = safePathInside(installDir, LINUX_INSTALL_ROOT);
	assertModelerLinuxReleaseName(basename(releaseDir));
	let sandbox: string;
	try {
		sandbox = linuxReleaseFile(join(releaseDir, "chrome-sandbox"), releaseDir);
	} catch (error) {
		throw manualDownloadError(
			`Could not set up the Camunda Modeler sandbox: ${errorMessage(error)}`,
		);
	}
	runAsRoot(
		["chmod", "--", "4755", sandbox],
		"Could not set up the Camunda Modeler sandbox",
		quiet,
	);
}

async function installOnLinux({
	isDryRun,
	logger,
	quiet,
}: ModelerInstallContext): Promise<ModelerInstallResult> {
	const installedPath = findOnPath(LINUX_EXECUTABLE);
	if (installedPath) {
		// `modeler update` only updates installations c8ctl manages.
		const managed = findManagedLinuxModeler();
		if (managed) {
			await warnIfUpdateAvailable(logger, () =>
				newerReleaseThan(managed.version),
			);
		}
		return {
			kind: "info",
			message: `Camunda Modeler is already installed at ${installedPath}; skipping installation.`,
		};
	}
	if (process.arch !== "x64") {
		throw manualDownloadError(
			`Unsupported Linux architecture "${process.arch}"`,
		);
	}
	if (isDryRun) {
		return {
			kind: "dryRun",
			info: {
				dryRun: true,
				command: "modeler install",
				message: `Dry run: would download the latest stable Camunda Modeler and install it to ${LINUX_INSTALL_ROOT} as root.`,
			},
		};
	}

	if (process.getuid?.() !== 0) {
		reportProgress(
			{ logger, quiet },
			`Installing to ${LINUX_INSTALL_ROOT} needs root privileges; sudo may ask for your password.`,
		);
	}
	runAsRoot(["true"], "Could not get root privileges", quiet);

	reportProgress(
		{ logger, quiet },
		"Checking for the latest stable Camunda Modeler release...",
	);
	const controller = new AbortController();
	let interruptedSignal: NodeJS.Signals | undefined;
	const interrupt = (signal: NodeJS.Signals): void => {
		interruptedSignal ??= signal;
		controller.abort(new Error(`Installation interrupted by ${signal}`));
	};
	const onSigint = (): void => interrupt("SIGINT");
	const onSigterm = (): void => interrupt("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	try {
		const { version, archivePath } = await downloadLatestRelease({
			platform: "Linux",
			archiveName: modelerLinuxArchiveName,
			logger,
			quiet,
			signal: controller.signal,
		});
		const releaseDir = modelerLinuxReleaseName(version);
		const installDir = safePathInside(
			join(LINUX_INSTALL_ROOT, releaseDir),
			LINUX_INSTALL_ROOT,
		);
		const launcher = linuxLauncherPath();
		const archive = safeRegularFileInside(
			archivePath,
			modelerDownloadDirectory(),
		);
		reportProgress(
			{ logger, quiet },
			`Installing Camunda Modeler to ${installDir}...`,
		);
		// Remove stale links before extraction and recreate the launcher last.
		runAsRoot(
			["rm", "-f", "--", launcher],
			`Could not remove ${launcher}`,
			quiet,
		);
		extractLinuxArchive(archive, quiet);
		removeModelerDownload(archivePath);
		setUpLinuxSandbox(installDir, quiet);
		runAsRoot(
			["ln", "-sfn", "--", linuxLauncherTarget(releaseDir), launcher],
			`Could not link ${launcher}`,
			quiet,
		);
		registerWithDesktop({ installDir, logger, quiet });
		return {
			kind: "success",
			message: `Installed Camunda Modeler ${version} to ${installDir}.`,
		};
	} finally {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		if (interruptedSignal) process.kill(process.pid, interruptedSignal);
	}
}

/**
 * Install the latest Desktop Modeler for this OS, skipping when already
 * installed. Kept free of command-dispatch concerns so the plugin handler
 * owns rendering and error mapping.
 */
async function installMacModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	const installedPath = findInstalledModeler();
	if (installedPath) {
		await warnIfUpdateAvailable(ctx.logger, async () => {
			// Homebrew moves cask apps into the app folders, so ask Homebrew
			// whether it owns the bundle rather than inferring it from the path.
			if (hasPackageManager("brew", "Homebrew") && homebrewModelerInstalled()) {
				return homebrewModelerOutdated() ? HOMEBREW_UPDATE_NOTICE : undefined;
			}
			return newerReleaseThan(readMacModelerVersion(installedPath));
		});
		return {
			kind: "info",
			message: `Camunda Modeler is already installed at ${installedPath}; skipping installation.`,
		};
	}

	if (hasPackageManager("brew", "Homebrew")) {
		if (homebrewModelerInstalled()) {
			await warnIfUpdateAvailable(ctx.logger, () =>
				homebrewModelerOutdated() ? HOMEBREW_UPDATE_NOTICE : undefined,
			);
			return {
				kind: "info",
				message:
					"Camunda Modeler is already installed with Homebrew; skipping installation.",
			};
		}
		if (ctx.isDryRun) {
			return {
				kind: "dryRun",
				info: {
					dryRun: true,
					command: "modeler install",
					message:
						"Dry run: would install Camunda Modeler with `brew install --cask camunda-modeler`.",
				},
			};
		}

		reportProgress(ctx, "Installing Camunda Modeler with Homebrew...");
		runCommand("brew", ["install", "--cask", "camunda-modeler"], {
			failureMessage: "Homebrew could not install Camunda Modeler",
			quiet: ctx.quiet,
			activityLabel: "Installing Camunda Modeler with Homebrew",
		});
		// Homebrew does not register new apps with Launch Services.
		const brewInstalledPath =
			findInstalledModeler() ?? resolveHomebrewModelerPath();
		registerWithLaunchServices(brewInstalledPath, ctx.logger);
		return {
			kind: "success",
			message: "Installed Camunda Modeler with Homebrew.",
		};
	}

	const applicationsDir = installApplicationsDir();
	if (ctx.isDryRun) {
		return {
			kind: "dryRun",
			info: {
				dryRun: true,
				command: "modeler install",
				message: `Dry run: would download the latest stable Camunda Modeler and install it to ${join(applicationsDir, APP_BUNDLE_NAME)}.`,
			},
		};
	}
	if (applicationsDir !== SYSTEM_APPLICATIONS_DIR) {
		reportProgress(
			ctx,
			`${SYSTEM_APPLICATIONS_DIR} is not writable; installing to ${applicationsDir} instead.`,
		);
	}

	reportProgress(
		ctx,
		"Checking for the latest stable Camunda Modeler release...",
	);
	const { version, destination } = await installFromOfficialDownload({
		applicationsDir,
		logger: ctx.logger,
		quiet: ctx.quiet,
	});
	return {
		kind: "success",
		message: `Installed Camunda Modeler ${version} to ${destination}.`,
	};
}

export async function installDesktopModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	if (process.platform === "win32") return installOnWindows(ctx);
	if (process.platform === "linux") {
		return withModelerLifecycleLock(ctx, () => installOnLinux(ctx));
	}
	if (process.platform !== "darwin") {
		throw new Error(
			`c8ctl modeler install currently supports macOS, Windows, and Linux only. Download Modeler manually from ${MANUAL_DOWNLOAD_URL}`,
		);
	}
	return withModelerLifecycleLock(ctx, () => installMacModeler(ctx));
}

function noModelerInstalled(): ModelerInstallResult {
	return {
		kind: "info",
		message:
			"Camunda Modeler is not installed; run `c8ctl modeler install` first.",
	};
}

function verifyExpectedRemovalTarget(
	ctx: ModelerInstallContext,
	target: ModelerRemovalTarget | undefined,
): void {
	const expected = ctx.expectedRemovalTarget;
	if (
		expected !== undefined &&
		(target === undefined ||
			target.method !== expected.method ||
			target.path !== expected.path)
	) {
		throw new Error(
			"Camunda Modeler installation changed after the setup preview; refusing to remove a different target. Run `c8ctl setup --remove` again to review the current installation.",
		);
	}
}

function dryRunResult(
	command: "modeler update" | "modeler uninstall",
	message: string,
	removalTarget?: ModelerRemovalTarget,
): ModelerInstallResult {
	return {
		kind: "dryRun",
		// `wouldChange` lets automation (c8ctl setup --remove) tell a real
		// preview apart from a normalized "nothing to do" info result.
		info: {
			dryRun: true,
			command,
			message,
			wouldChange: true,
			...(removalTarget === undefined ? {} : { removalTarget }),
		},
	};
}

function homebrewModelerInstalled(): boolean {
	return isInstalledWith({
		command: "brew",
		args: ["list", "--cask", "--versions", "camunda-modeler"],
		notInstalledStatus: 1,
		description: "the Homebrew Modeler cask",
	});
}

const HOMEBREW_UPDATE_NOTICE =
	"A newer Camunda Modeler is available with Homebrew.";

/**
 * Whether Homebrew has a newer Modeler cask. `brew outdated` exits with 1
 * when a named cask is outdated, so that status is a result, not a failure.
 */
function homebrewModelerOutdated(): boolean {
	const failureMessage = "Could not check Homebrew for Camunda Modeler updates";
	const args = ["outdated", "--cask", "--quiet", "camunda-modeler"];
	const timeoutMs = packageManagerTimeoutMs();
	const result = spawnSync("brew", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: timeoutMs,
	});
	const stdout = (result.stdout ?? "").trim();
	const diagnostics = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
	const details = diagnostics ? `\n${diagnostics}` : "";
	if (result.error) {
		if (errorCode(result.error) === "ETIMEDOUT") {
			throw packageManagerTimeoutError(
				failureMessage,
				"brew",
				args,
				timeoutMs,
				result.error,
			);
		}
		throw new Error(`${failureMessage}: ${result.error.message}${details}`);
	}
	if (result.status === 0 && stdout === "") return false;
	if (
		(result.status === 0 || result.status === 1) &&
		stdout
			.split(/\r?\n/)
			.some((line) => /(^|\/)camunda-modeler$/.test(line.trim()))
	) {
		return true;
	}
	throw new Error(
		`${failureMessage} (exit code ${formatExitCode(result.status)}).${details}`,
	);
}

function updateHomebrewModeler(
	ctx: ModelerInstallContext,
): ModelerInstallResult {
	if (!homebrewModelerOutdated()) {
		return {
			kind: "info",
			message: "Camunda Modeler is already up to date with Homebrew.",
		};
	}
	if (ctx.isDryRun) {
		return dryRunResult(
			"modeler update",
			"Dry run: would update Camunda Modeler with `brew upgrade --cask camunda-modeler`.",
		);
	}

	reportProgress(ctx, "Updating Camunda Modeler with Homebrew...");
	runCommand("brew", ["upgrade", "--cask", "camunda-modeler"], {
		failureMessage: "Homebrew could not update Camunda Modeler",
		quiet: ctx.quiet,
	});
	return {
		kind: "success",
		message: "Updated Camunda Modeler with Homebrew.",
	};
}

function isHomebrewCaskPath(appPath: string): boolean {
	return /\/Caskroom\/camunda-modeler\//i.test(realpathSync(appPath));
}

function verifyMacModelerBundle(
	appPath: string,
	action: "update" | "remove",
	quiet: boolean,
): void {
	runCommand(
		"codesign",
		[
			"--verify",
			"--deep",
			"--strict",
			`-R=${MODELER_CODE_REQUIREMENT}`,
			appPath,
		],
		{
			failureMessage: `Camunda Modeler at ${appPath} is not signed by Camunda; refusing to ${action} it`,
			quiet,
		},
	);
}

function readMacModelerVersion(appPath: string): string {
	const plistPath = join(appPath, "Contents", "Info.plist");
	const plist = readFileSync(plistPath, "utf8");
	const version =
		/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/
			.exec(plist)?.[1]
			?.trim();
	if (!version) {
		throw new Error(
			`Could not read the installed Camunda Modeler version from ${plistPath}; reinstall it with c8ctl before updating.`,
		);
	}
	return version;
}

async function updateDirectMacModeler(
	ctx: ModelerInstallContext,
	appPath: string,
): Promise<ModelerInstallResult> {
	if (isHomebrewCaskPath(appPath)) {
		throw new Error(
			"Camunda Modeler appears to be Homebrew-managed, but its cask was not found; refusing to update the app bundle directly.",
		);
	}
	verifyMacModelerBundle(appPath, "update", ctx.quiet);
	const currentVersion = readMacModelerVersion(appPath);
	const interruption = registerDownloadInterrupts("Modeler update");
	try {
		reportProgress(
			ctx,
			"Checking for the latest stable Camunda Modeler release...",
		);
		const latestVersion = latestStableModelerVersion(
			await fetchReleaseIndex(interruption.signal, { logger: ctx.logger }),
		);
		if (!isNewerModelerVersion(latestVersion, currentVersion)) {
			return {
				kind: "info",
				message: `Camunda Modeler is already up to date (installed ${currentVersion}; latest stable ${latestVersion}).`,
			};
		}
		if (ctx.isDryRun) {
			return dryRunResult(
				"modeler update",
				`Dry run: would update Camunda Modeler from ${currentVersion} to ${latestVersion} at ${appPath}.`,
			);
		}

		const { archivePath } = await downloadReleaseVersion({
			version: latestVersion,
			platform: "macOS",
			archiveName: (version) => modelerMacArchiveName(version, process.arch),
			logger: ctx.logger,
			quiet: ctx.quiet,
			signal: interruption.signal,
		});
		const stagingDir = mkdtempSync(
			join(dirname(appPath), ".c8ctl-modeler-update-"),
		);
		const stagedApp = join(stagingDir, APP_BUNDLE_NAME);
		const backupApp = join(stagingDir, "previous.app");
		try {
			reportProgress(ctx, `Updating Camunda Modeler to ${latestVersion}...`);
			runCommand("ditto", ["-x", "-k", archivePath, stagingDir], {
				failureMessage: "Could not extract Camunda Modeler",
				quiet: ctx.quiet,
			});
			removeModelerDownload(archivePath);
			if (!existsSync(stagedApp)) {
				throw manualDownloadError(
					`The Camunda Modeler ${latestVersion} archive did not contain ${APP_BUNDLE_NAME}`,
				);
			}
			verifyMacModelerBundle(stagedApp, "update", ctx.quiet);

			renameSync(appPath, backupApp);
			try {
				renameSync(stagedApp, appPath);
			} catch (error) {
				try {
					renameSync(backupApp, appPath);
				} catch (restoreError) {
					throw new Error(
						`Could not install the new Camunda Modeler bundle; the previous bundle remains at ${backupApp}: ${errorMessage(restoreError)}`,
					);
				}
				throw new Error(
					`Could not replace the Camunda Modeler bundle: ${errorMessage(error)}`,
				);
			}
			try {
				rmSync(backupApp, { recursive: true, force: true });
			} catch (error) {
				ctx.logger.warn(
					`Could not remove the previous Camunda Modeler bundle at ${backupApp}: ${errorMessage(error)}`,
				);
			}
		} finally {
			// A failed restore leaves the previous bundle in the staging
			// directory as the only recoverable copy — keep it.
			if (!existsSync(backupApp)) {
				try {
					rmSync(stagingDir, { recursive: true, force: true });
				} catch (error) {
					ctx.logger.warn(
						`Could not clean up the Modeler update directory ${stagingDir}: ${errorMessage(error)}`,
					);
				}
			}
		}

		registerWithLaunchServices(appPath, ctx.logger);
		return {
			kind: "success",
			message: `Updated Camunda Modeler to ${latestVersion} at ${appPath}.`,
		};
	} finally {
		interruption.cleanup();
	}
}

async function updateMacModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	if (hasPackageManager("brew", "Homebrew") && homebrewModelerInstalled()) {
		return updateHomebrewModeler(ctx);
	}
	const appPath = findInstalledModeler();
	if (!appPath) return noModelerInstalled();
	return updateDirectMacModeler(ctx, appPath);
}

function wingetUpgradeAvailable(): boolean {
	const args = ["list", "--upgrade-available", ...WINGET_PACKAGE];
	const timeoutMs = packageManagerTimeoutMs();
	const result = spawnSync("winget", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: timeoutMs,
	});
	if (result.error) {
		if (errorCode(result.error) === "ETIMEDOUT") {
			throw packageManagerTimeoutError(
				"Could not check for Camunda Modeler updates with winget",
				"winget",
				args,
				timeoutMs,
				result.error,
			);
		}
		throw new Error(
			`Could not check for Camunda Modeler updates with winget: ${result.error.message}`,
		);
	}
	if (result.status === WINGET_NO_APPLICATIONS_FOUND) return false;
	if (result.status !== 0) {
		throw new Error(
			`Could not check for Camunda Modeler updates with winget (exit code ${formatExitCode(result.status)})`,
		);
	}
	return `${result.stdout ?? ""}\n${result.stderr ?? ""}`
		.split(/\r?\n/)
		.some((line) => line.includes(WINGET_PACKAGE_ID));
}

function wingetModelerPaths(): { installDir: string; executable: string } {
	const localAppData =
		process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
	const installDir = join(localAppData, "Programs", "Camunda Modeler");
	return { installDir, executable: join(installDir, WINDOWS_EXECUTABLE) };
}

function updateWindowsModeler(
	ctx: ModelerInstallContext,
): ModelerInstallResult {
	const { executable, installDir } = wingetModelerPaths();
	if (!hasPackageManager("winget", "winget")) {
		if (existsSync(executable)) {
			throw new Error(
				`winget is not available, so c8ctl cannot safely update the Modeler installation at ${installDir}.`,
			);
		}
		return noModelerInstalled();
	}
	if (
		!isInstalledWith({
			command: "winget",
			args: ["list", ...WINGET_PACKAGE],
			notInstalledStatus: WINGET_NO_APPLICATIONS_FOUND,
			description: "the winget Modeler package",
		})
	) {
		if (existsSync(executable)) {
			throw new Error(
				`Camunda Modeler at ${installDir} is not installed with winget; refusing to update it.`,
			);
		}
		return noModelerInstalled();
	}
	if (!wingetUpgradeAvailable()) {
		return {
			kind: "info",
			message: "Camunda Modeler is already up to date with winget.",
		};
	}
	if (ctx.isDryRun) {
		return dryRunResult(
			"modeler update",
			"Dry run: would update Camunda Modeler with `winget upgrade --id Camunda.Modeler --exact --source winget`.",
		);
	}

	reportProgress(ctx, "Updating Camunda Modeler with winget...");
	runCommand("winget", ["upgrade", ...WINGET_PACKAGE], {
		failureMessage: "winget could not update Camunda Modeler",
		quiet: ctx.quiet,
	});
	return { kind: "success", message: "Updated Camunda Modeler with winget." };
}

function unregisterWindowsModeler(
	ctx: ModelerInstallContext,
	executable: string,
): void {
	const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
	const shortcut = join(
		appData,
		"Microsoft",
		"Windows",
		"Start Menu",
		"Programs",
		"Camunda Modeler.lnk",
	);
	try {
		runCommand(
			"powershell",
			["-NoProfile", "-NonInteractive", "-Command", UNREGISTER_WINDOWS_SCRIPT],
			{
				failureMessage: "Could not unregister Camunda Modeler file types",
				quiet: ctx.quiet,
				stdin: "ignore",
				env: {
					...process.env,
					C8CTL_SHORTCUT: shortcut,
					C8CTL_TARGET: executable,
				},
			},
		);
	} catch (error) {
		ctx.logger.warn(
			`${errorMessage(error)} File associations or the Start Menu shortcut may remain.`,
		);
	}
}

function removeWindowsModeler(
	ctx: ModelerInstallContext,
): ModelerInstallResult {
	const { executable, installDir } = wingetModelerPaths();
	if (!hasPackageManager("winget", "winget")) {
		if (existsSync(executable)) {
			throw new Error(
				`winget is not available, so c8ctl cannot safely remove the Modeler installation at ${installDir}.`,
			);
		}
		verifyExpectedRemovalTarget(ctx, undefined);
		return noModelerInstalled();
	}
	if (
		!isInstalledWith({
			command: "winget",
			args: ["list", ...WINGET_PACKAGE],
			notInstalledStatus: WINGET_NO_APPLICATIONS_FOUND,
			description: "the winget Modeler package",
		})
	) {
		if (existsSync(executable)) {
			throw new Error(
				`Camunda Modeler at ${installDir} is not installed with winget; refusing to remove it.`,
			);
		}
		verifyExpectedRemovalTarget(ctx, undefined);
		return noModelerInstalled();
	}
	const removalTarget = { method: "winget-package", path: installDir };
	verifyExpectedRemovalTarget(ctx, removalTarget);
	if (ctx.isDryRun) {
		return dryRunResult(
			"modeler uninstall",
			"Dry run: would remove Camunda Modeler with `winget uninstall --id Camunda.Modeler --exact --source winget`.",
			removalTarget,
		);
	}

	reportProgress(ctx, "Removing Camunda Modeler with winget...");
	runCommand("winget", ["uninstall", ...WINGET_PACKAGE], {
		failureMessage: "winget could not remove Camunda Modeler",
		quiet: ctx.quiet,
	});
	unregisterWindowsModeler(ctx, executable);
	return {
		kind: "success",
		message: "Removed Camunda Modeler with winget.",
	};
}

interface LinuxModelerInstallation {
	version: string;
	target: string;
	installDir: string;
	launcher: string;
}

/** Like existsSync, but also sees a dangling symlink (existsSync follows links). */
function pathExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function findManagedLinuxModeler(): LinuxModelerInstallation | undefined {
	const launcher = linuxLauncherPath();
	// readlinkSync throws for a missing launcher or a non-symlink — both
	// mean "not a managed installation".
	let target: string;
	try {
		target = readlinkSync(launcher);
	} catch {
		return undefined;
	}
	const version =
		/^camunda-modeler-(\d+\.\d+\.\d+)-linux-x64\/camunda-modeler$/.exec(
			target,
		)?.[1];
	if (!version) return undefined;
	const installDir = safePathInside(
		join(LINUX_INSTALL_ROOT, modelerLinuxReleaseName(version)),
		LINUX_INSTALL_ROOT,
	);
	// A dangling link still identifies a managed install: a partial removal
	// may have deleted the release before the launcher, and a retry needs
	// the identity to finish the cleanup.
	return { version, target, installDir, launcher };
}

function linuxModelerForAction(
	action: "update" | "remove",
): LinuxModelerInstallation | undefined {
	const installation = findManagedLinuxModeler();
	if (installation) return installation;
	const launcher = join(LINUX_INSTALL_ROOT, LINUX_EXECUTABLE);
	const installedPath = findOnPath(LINUX_EXECUTABLE);
	if (installedPath || pathExists(launcher)) {
		throw new Error(
			`Camunda Modeler at ${installedPath ?? launcher} is not installed by c8ctl; refusing to ${action} it.`,
		);
	}
	return undefined;
}

async function updateLinuxModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	if (process.arch !== "x64") {
		throw manualDownloadError(
			`Unsupported Linux architecture "${process.arch}"`,
		);
	}
	const installation = linuxModelerForAction("update");
	if (!installation) return noModelerInstalled();
	// A dangling launcher identifies a partially removed installation; it
	// must not pass the up-to-date check below as if it were working.
	if (!existsSync(join(installation.installDir, LINUX_EXECUTABLE))) {
		throw new Error(
			`Camunda Modeler ${installation.version} is only partially installed: ${join(installation.installDir, LINUX_EXECUTABLE)} is missing. Run \`c8ctl modeler uninstall\` to clean up, then \`c8ctl modeler install\` to install it again.`,
		);
	}

	const interruption = registerDownloadInterrupts("Modeler update");
	try {
		reportProgress(
			ctx,
			"Checking for the latest stable Camunda Modeler release...",
		);
		const latestVersion = latestStableModelerVersion(
			await fetchReleaseIndex(interruption.signal, { logger: ctx.logger }),
		);
		if (!isNewerModelerVersion(latestVersion, installation.version)) {
			return {
				kind: "info",
				message: `Camunda Modeler is already up to date (installed ${installation.version}; latest stable ${latestVersion}).`,
			};
		}
		const newReleaseName = modelerLinuxReleaseName(latestVersion);
		const newInstallDir = safePathInside(
			join(LINUX_INSTALL_ROOT, newReleaseName),
			LINUX_INSTALL_ROOT,
		);
		if (ctx.isDryRun) {
			return dryRunResult(
				"modeler update",
				`Dry run: would update Camunda Modeler from ${installation.version} to ${latestVersion} in ${newInstallDir}.`,
			);
		}
		if (existsSync(newInstallDir)) {
			throw new Error(
				`A release directory already exists at ${newInstallDir}; refusing to overwrite it.`,
			);
		}

		if (process.getuid?.() !== 0) {
			reportProgress(
				ctx,
				`Updating in ${LINUX_INSTALL_ROOT} needs root privileges; sudo may ask for your password.`,
			);
		}
		runAsRoot(["true"], "Could not get root privileges", ctx.quiet);
		const { archivePath } = await downloadReleaseVersion({
			version: latestVersion,
			platform: "Linux",
			archiveName: modelerLinuxArchiveName,
			logger: ctx.logger,
			quiet: ctx.quiet,
			signal: interruption.signal,
		});

		const archive = safeRegularFileInside(
			archivePath,
			modelerDownloadDirectory(),
		);
		const temporaryLauncher = linuxLauncherPath(
			".c8ctl-camunda-modeler-update",
		);
		let launcherUpdated = false;
		try {
			reportProgress(
				ctx,
				`Installing Camunda Modeler ${latestVersion} to ${newInstallDir}...`,
			);
			extractLinuxArchive(archive, ctx.quiet);
			removeModelerDownload(archivePath);
			if (!existsSync(join(newInstallDir, LINUX_EXECUTABLE))) {
				throw manualDownloadError(
					`The Camunda Modeler ${latestVersion} archive did not contain ${newReleaseName}/${LINUX_EXECUTABLE}`,
				);
			}
			setUpLinuxSandbox(newInstallDir, ctx.quiet);
			runAsRoot(
				[
					"ln",
					"-sfn",
					"--",
					linuxLauncherTarget(newReleaseName),
					temporaryLauncher,
				],
				`Could not prepare ${LINUX_EXECUTABLE}`,
				ctx.quiet,
			);
			runAsRoot(
				["mv", "-f", "--", temporaryLauncher, installation.launcher],
				`Could not switch ${LINUX_EXECUTABLE} to the updated release`,
				ctx.quiet,
			);
			launcherUpdated = true;
		} catch (error) {
			if (!launcherUpdated) {
				try {
					runAsRoot(
						["rm", "-f", "--", temporaryLauncher],
						`Could not remove ${temporaryLauncher}`,
						ctx.quiet,
						false,
					);
				} catch (cleanupError) {
					ctx.logger.warn(errorMessage(cleanupError));
				}
				if (existsSync(newInstallDir)) {
					try {
						runAsRoot(
							["rm", "-rf", "--", newInstallDir],
							`Could not remove incomplete release ${newInstallDir}`,
							ctx.quiet,
							false,
						);
					} catch (cleanupError) {
						ctx.logger.warn(errorMessage(cleanupError));
					}
				}
			}
			throw error;
		}

		unregisterWithDesktop({
			installDir: installation.installDir,
			logger: ctx.logger,
			quiet: ctx.quiet,
		});
		registerWithDesktop({
			installDir: newInstallDir,
			logger: ctx.logger,
			quiet: ctx.quiet,
		});
		try {
			runAsRoot(
				["rm", "-rf", "--", installation.installDir],
				`Could not remove previous Modeler release ${installation.installDir}`,
				ctx.quiet,
				false,
			);
		} catch (error) {
			ctx.logger.warn(
				`Updated Camunda Modeler, but could not remove the previous release at ${installation.installDir}: ${errorMessage(error)}`,
			);
		}
		return {
			kind: "success",
			message: `Updated Camunda Modeler to ${latestVersion} in ${newInstallDir}.`,
		};
	} finally {
		interruption.cleanup();
	}
}

function removeLinuxModeler(ctx: ModelerInstallContext): ModelerInstallResult {
	const installation = linuxModelerForAction("remove");
	if (!installation) {
		verifyExpectedRemovalTarget(ctx, undefined);
		return noModelerInstalled();
	}
	const removalTarget = {
		method: "linux-managed-install",
		path: installation.installDir,
	};
	verifyExpectedRemovalTarget(ctx, removalTarget);
	if (ctx.isDryRun) {
		return dryRunResult(
			"modeler uninstall",
			`Dry run: would remove Camunda Modeler ${installation.version} from ${installation.installDir} and unregister its file types.`,
			removalTarget,
		);
	}

	if (process.getuid?.() !== 0) {
		reportProgress(
			ctx,
			`Removing from ${LINUX_INSTALL_ROOT} needs root privileges; sudo may ask for your password.`,
		);
	}
	runAsRoot(["true"], "Could not get root privileges", ctx.quiet, false);
	unregisterWithDesktop({
		installDir: installation.installDir,
		logger: ctx.logger,
		quiet: ctx.quiet,
	});
	// Remove the release before the launcher: while the launcher still
	// points at it, a failed removal stays detectable and a retry can
	// finish the cleanup.
	runAsRoot(
		["rm", "-rf", "--", installation.installDir],
		`Could not remove ${installation.installDir}`,
		ctx.quiet,
		false,
	);
	runAsRoot(
		["rm", "-f", "--", installation.launcher],
		`Could not remove ${installation.launcher}`,
		ctx.quiet,
		false,
	);
	return {
		kind: "success",
		message: `Removed Camunda Modeler ${installation.version} from ${installation.installDir}.`,
	};
}

async function removeMacModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	if (hasPackageManager("brew", "Homebrew") && homebrewModelerInstalled()) {
		let appPath: string | undefined;
		try {
			appPath = resolveHomebrewModelerPath();
		} catch (error) {
			if (ctx.isDryRun || ctx.expectedRemovalTarget !== undefined) {
				throw error;
			}
			ctx.logger.warn(
				`Could not locate the Homebrew Modeler bundle before uninstalling it: ${errorMessage(error)}`,
			);
		}
		const removalTarget =
			appPath === undefined
				? undefined
				: { method: "homebrew-cask", path: appPath };
		verifyExpectedRemovalTarget(ctx, removalTarget);
		if (ctx.isDryRun) {
			if (removalTarget === undefined) {
				throw new Error(
					"Could not identify the Homebrew Modeler target for the removal preview.",
				);
			}
			return dryRunResult(
				"modeler uninstall",
				"Dry run: would remove Camunda Modeler with `brew uninstall --cask camunda-modeler`.",
				removalTarget,
			);
		}

		reportProgress(ctx, "Removing Camunda Modeler with Homebrew...");
		runCommand("brew", ["uninstall", "--cask", "camunda-modeler"], {
			failureMessage: "Homebrew could not remove Camunda Modeler",
			quiet: ctx.quiet,
		});
		if (appPath) unregisterWithLaunchServices(appPath, ctx.logger);
		return {
			kind: "success",
			message: "Removed Camunda Modeler with Homebrew.",
		};
	}

	const appPath = findInstalledModeler();
	if (!appPath) {
		verifyExpectedRemovalTarget(ctx, undefined);
		return noModelerInstalled();
	}
	const removalTarget = { method: "macos-app-bundle", path: appPath };
	verifyExpectedRemovalTarget(ctx, removalTarget);
	if (isHomebrewCaskPath(appPath)) {
		throw new Error(
			"Camunda Modeler appears to be Homebrew-managed, but its cask was not found; refusing to remove the app bundle directly.",
		);
	}
	verifyMacModelerBundle(appPath, "remove", ctx.quiet);
	if (ctx.isDryRun) {
		return dryRunResult(
			"modeler uninstall",
			`Dry run: would remove the Camunda Modeler app bundle at ${appPath}.`,
			removalTarget,
		);
	}
	reportProgress(ctx, `Removing Camunda Modeler from ${appPath}...`);
	unregisterWithLaunchServices(appPath, ctx.logger);
	rmSync(appPath, { recursive: true });
	return {
		kind: "success",
		message: `Removed Camunda Modeler from ${appPath}.`,
	};
}

export async function updateDesktopModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	if (process.platform === "win32") return updateWindowsModeler(ctx);
	if (process.platform === "linux") {
		return withModelerLifecycleLock(ctx, () => updateLinuxModeler(ctx));
	}
	if (process.platform === "darwin") {
		return withModelerLifecycleLock(ctx, () => updateMacModeler(ctx));
	}
	throw new Error(
		`c8ctl modeler update currently supports macOS, Windows, and Linux only. Download Modeler manually from ${MANUAL_DOWNLOAD_URL}`,
	);
}

export async function removeDesktopModeler(
	ctx: ModelerInstallContext,
): Promise<ModelerInstallResult> {
	if (process.platform === "win32") return removeWindowsModeler(ctx);
	if (process.platform === "linux") {
		return withModelerLifecycleLock(ctx, () => removeLinuxModeler(ctx));
	}
	if (process.platform === "darwin") {
		return withModelerLifecycleLock(ctx, () => removeMacModeler(ctx));
	}
	throw new Error(
		`c8ctl modeler uninstall currently supports macOS, Windows, and Linux only. Download Modeler manually from ${MANUAL_DOWNLOAD_URL}`,
	);
}
