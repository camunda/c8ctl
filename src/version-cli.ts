/**
 * c8ctl - the `c8ctl --version` fast path (#1651).
 *
 * The entry point (`src/index.ts`) loads this module instead of the whole
 * CLI (`src/cli.ts`) when the command line only asks for the CLI version, so
 * the run evaluates neither the command registry, the services nor the SDK.
 * It keeps what the full path does around the version: the session's output
 * mode (and `--json` / `C8CTL_OUTPUT_MODE` over it), the unsupported-Node and
 * session notices, and the update notification.
 */

import {
	c8ctl,
	DataDirWriteError,
	dataDirErrorMessage,
	describeUnsupportedNode,
	getLogger,
	loadSessionState,
	printSessionNotice,
	printUpdateNotification,
	startUpdateCheck,
} from "./core/index.ts";

const VERSION_TOKENS: ReadonlySet<string> = new Set(["--version", "-v"]);

/**
 * Whether `args` (the arguments after `c8ctl`) only ask for the CLI version:
 * `--version` or `-v`, optionally with `--json`. Anything else (a verb,
 * another flag, a value) goes through the full CLI.
 */
export function isVersionOnly(args: readonly string[]): boolean {
	return (
		args.some((arg) => VERSION_TOKENS.has(arg)) &&
		args.every((arg) => VERSION_TOKENS.has(arg) || arg === "--json")
	);
}

/** Print the CLI version, as `c8ctl --version` does through the full CLI. */
export function runVersion(args: readonly string[]): void {
	try {
		loadSessionState();
		startUpdateCheck(c8ctl.version);
		// Same precedence as the full CLI: --json > C8CTL_OUTPUT_MODE > session.
		if (args.includes("--json")) c8ctl.outputMode = "json";
		else if (process.env.C8CTL_OUTPUT_MODE === "json")
			c8ctl.outputMode = "json";
		else if (process.env.C8CTL_OUTPUT_MODE === "text")
			c8ctl.outputMode = "text";
		const unsupportedNode = describeUnsupportedNode();
		if (unsupportedNode) getLogger().warn(unsupportedNode);
		printSessionNotice();
		getLogger().info(`c8ctl v${c8ctl.version}`, {
			stream: "stdout",
			essential: true,
		});
		printUpdateNotification();
	} catch (error) {
		if (error instanceof DataDirWriteError) {
			getLogger(c8ctl.outputMode).error(dataDirErrorMessage(error), undefined, {
				code: error.code,
			});
			process.exit(1);
		}
		throw error;
	}
}
