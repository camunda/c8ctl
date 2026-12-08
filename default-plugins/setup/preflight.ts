/**
 * Setup preflight: the environment checks that apply to the selected
 * components, run before the first install step so problems surface
 * up front with a fix instead of as a late step failure.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	checkCommandVersion,
	checkHostReachability,
	checkWritableDirectory,
	type EnvironmentCheck,
	type HeadFetch,
	type VersionCommandRunner,
} from "../../src/core/index.ts";
import { detectMcpHarnesses } from "../../src/utils/command-local/mcp-install-helpers.ts";
import {
	detectInstalledHarnesses,
	harnessSkillDirectories,
} from "../../src/utils/command-local/skills-install-helpers.ts";
import { MODELER_RELEASE_URL } from "../modeler/helpers.ts";
import { SETUP_BLUEPRINTS } from "./blueprint-scaffold.ts";
import { c8runCacheDir } from "./detectors.ts";
import type { SetupComponentId } from "./helpers.ts";

export const REQUIRED_GITHUB_CLI_VERSION = "2.95.0";
export const GITHUB_CLI_CHECK_ID = "github-cli";
const GITHUB_API_URL = "https://api.github.com/";
const GITHUB_RAW_URL = "https://raw.githubusercontent.com/";

const resolvedPath = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

export async function checkSetupEnvironment({
	selected,
	cwd,
	dataDir,
	env = process.env,
	fetch,
	runCommand,
}: {
	selected: ReadonlySet<SetupComponentId>;
	cwd: string;
	dataDir: string;
	env?: Readonly<Record<string, string | undefined>>;
	fetch?: HeadFetch;
	runCommand?: VersionCommandRunner;
}): Promise<EnvironmentCheck[]> {
	const writable = (id: string, title: string, path: string, fix: string) =>
		checkWritableDirectory({ id, title, path, fix });
	const reachable = (id: string, title: string, url: string) =>
		checkHostReachability({ id, title, url, fetch, env });

	const checks = [
		writable(
			"data-dir",
			"c8ctl data directory",
			dataDir,
			"Set C8CTL_DATA_DIR to a directory you can write to.",
		),
	];
	const hosts: Promise<EnvironmentCheck>[] = [];
	let needsGitHub = false;

	if (selected.has("cluster")) {
		checks.push(
			writable(
				"c8run-cache",
				"Camunda 8 Run cache",
				c8runCacheDir({ env }),
				"Set C8RUN_CACHE_DIR to a directory you can write to.",
			),
		);
	}
	if (selected.has("modeler")) {
		hosts.push(
			reachable(
				"modeler-host",
				"Desktop Modeler downloads",
				`${(env.C8CTL_MODELER_DOWNLOAD_URL || MODELER_RELEASE_URL).replace(/\/+$/, "")}/`,
			),
		);
	}
	if (selected.has("blueprint")) {
		checks.push(
			writable(
				"blueprint-dir",
				"Blueprint project directory",
				join(cwd, SETUP_BLUEPRINTS[0].id),
				"Run c8ctl setup from a directory you can write to.",
			),
		);
		hosts.push(
			reachable("github-raw-host", "GitHub file downloads", GITHUB_RAW_URL),
		);
		needsGitHub = true;
	}
	if (selected.has("cluster-mcp") || selected.has("docs-mcp")) {
		for (const harness of detectMcpHarnesses()) {
			// Writes land next to the symlink target, not the link.
			const directory = dirname(resolvedPath(harness.path));
			checks.push(
				writable(
					`mcp-${harness.id}`,
					`${harness.id} MCP configuration`,
					directory,
					`Make ${directory} writable for your user.`,
				),
			);
		}
	}
	const skillHarnesses = selected.has("skills")
		? detectInstalledHarnesses()
		: [];
	for (const harness of skillHarnesses) {
		const [directory] = harnessSkillDirectories({
			harness,
			env,
			home: homedir(),
			platform: process.platform,
		});
		if (directory) {
			checks.push(
				writable(
					`skills-${harness}`,
					`${harness} skills directory`,
					directory,
					`Make ${directory} writable for your user.`,
				),
			);
		}
	}
	if (skillHarnesses.length > 0) {
		checks.push(
			checkCommandVersion({
				id: GITHUB_CLI_CHECK_ID,
				title: "GitHub CLI",
				command: "gh",
				minimumVersion: REQUIRED_GITHUB_CLI_VERSION,
				fix: `Install or update GitHub CLI to ${REQUIRED_GITHUB_CLI_VERSION} or later (https://cli.github.com/), then run "c8ctl skills install".`,
				run: runCommand,
			}),
		);
		needsGitHub = true;
	}
	if (needsGitHub)
		hosts.push(reachable("github-host", "GitHub", GITHUB_API_URL));

	return [...checks, ...(await Promise.all(hosts))];
}
