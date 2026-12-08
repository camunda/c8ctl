import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type {
	EnvironmentCommandResult,
	EnvironmentCommandRunner,
} from "../../src/core/index.ts";

export const APP_BUNDLE_NAME = "Camunda Modeler.app";
export const SYSTEM_APPLICATIONS_DIR = "/Applications";
export const WINGET_PACKAGE_ID = "Camunda.Modeler";
export const WINGET_PACKAGE = [
	"--id",
	WINGET_PACKAGE_ID,
	"--exact",
	"--source",
	"winget",
] as const;
export const WINGET_NO_APPLICATIONS_FOUND = 0x8a150014;
export const WINDOWS_EXECUTABLE = "Camunda Modeler.exe";
export const LINUX_EXECUTABLE = "camunda-modeler";

function runCommand(
	command: string,
	args: readonly string[],
): EnvironmentCommandResult {
	const result = spawnSync(command, [...args], {
		encoding: "utf8",
		stdio: "ignore",
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		...(result.error ? { error: result.error } : {}),
	};
}

function formatExitCode(status: number | null): string {
	return status !== null && status > 0xffff
		? `0x${status.toString(16).toUpperCase()}`
		: String(status);
}

function errorCode(error: Error): string | undefined {
	return "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
}

export function hasPackageManager(
	command: string,
	name: string,
	runner: EnvironmentCommandRunner = runCommand,
): boolean {
	const result = runner(command, ["--version"]);
	if (result.error) {
		if (errorCode(result.error) === "ENOENT") return false;
		throw new Error(`Could not check ${name}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		throw new Error(
			`${name} is available but \`${command} --version\` failed (exit code ${formatExitCode(result.status)})`,
		);
	}
	return true;
}

export function isInstalledWith({
	command,
	args,
	notInstalledStatus,
	description,
	runner = runCommand,
}: {
	command: string;
	args: readonly string[];
	notInstalledStatus: number;
	description: string;
	runner?: EnvironmentCommandRunner;
}): boolean {
	const result = runner(command, args);
	if (result.error) {
		throw new Error(`Could not check ${description}: ${result.error.message}`);
	}
	if (result.status === 0) return true;
	if (result.status === notInstalledStatus) return false;
	throw new Error(
		`Could not check ${description} (exit code ${formatExitCode(result.status)})`,
	);
}

export function userApplicationsDir(home = homedir()): string {
	return join(home, "Applications");
}

export function findInstalledModeler(home = homedir()): string | undefined {
	return [SYSTEM_APPLICATIONS_DIR, userApplicationsDir(home)]
		.map((dir) => join(dir, APP_BUNDLE_NAME))
		.find((location) => existsSync(location));
}

export function findOnPath(
	command: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
	const path = env.PATH;
	if (path === undefined) return undefined;
	return path
		.split(delimiter)
		.map((dir) => join(dir || ".", command))
		.find((candidate) => {
			try {
				accessSync(candidate, constants.X_OK);
				return statSync(candidate).isFile();
			} catch {
				return false;
			}
		});
}

export function isModelerInstalled({
	platform = process.platform,
	home = homedir(),
	env = process.env,
	runner = runCommand,
}: {
	platform?: string;
	home?: string;
	env?: Readonly<Record<string, string | undefined>>;
	runner?: EnvironmentCommandRunner;
} = {}): boolean {
	if (platform === "linux") {
		return findOnPath(LINUX_EXECUTABLE, env) !== undefined;
	}
	if (platform === "darwin") {
		if (findInstalledModeler(home)) return true;
		return (
			hasPackageManager("brew", "Homebrew", runner) &&
			isInstalledWith({
				command: "brew",
				args: ["list", "--cask", "--versions", "camunda-modeler"],
				notInstalledStatus: 1,
				description: "the Homebrew Modeler cask",
				runner,
			})
		);
	}
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
		const executable = join(
			localAppData,
			"Programs",
			"Camunda Modeler",
			WINDOWS_EXECUTABLE,
		);
		if (existsSync(executable)) return true;
		return (
			hasPackageManager("winget", "winget", runner) &&
			isInstalledWith({
				command: "winget",
				args: ["list", ...WINGET_PACKAGE],
				notInstalledStatus: WINGET_NO_APPLICATIONS_FOUND,
				description: "the winget Modeler package",
				runner,
			})
		);
	}
	return false;
}
