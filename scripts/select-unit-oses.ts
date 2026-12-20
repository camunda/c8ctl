/**
 * Picks the operating systems the unit tests run on for one CI run.
 *
 * Usage (in test.yml's `unit-oses` job):
 *   git diff --name-only HEAD^1 HEAD | \
 *     node --experimental-strip-types scripts/select-unit-oses.ts \
 *       --event pull_request --labels '["area/commands"]'
 *
 * Prints a JSON array of runner labels on one line.
 *
 * Every push to `main` is released, and the release tests on Linux only, so
 * macOS and Windows must run before a change reaches `main`. The merge queue
 * (`merge_group`) always runs every OS on the commit that will land. A pull
 * request runs Linux only, unless it is likely to break on another OS:
 *
 * - it changes a platform-sensitive file (process spawning, shells, paths,
 *   the file system, config directories, installers, the plugins that do
 *   these), or the tests of one (`PLATFORM_SENSITIVE`); or
 * - it is labelled `ci:full-matrix`.
 *
 * A pull request labelled `ci:full-macos` (the full macOS Node matrix, see
 * test.yml) runs macOS as well as Linux, so the label never selects no macOS.
 *
 * Then it runs every OS here too, so the PR finds the failure in its own
 * review rounds instead of being evicted from the merge queue later. Every
 * other event (merge queue, schedule, manual and automation runs) runs every
 * OS. The list comes from where c8ctl calls platform APIs and from the files
 * of past macOS and Windows bug fixes; extend it when an OS-specific failure
 * reaches the merge queue from a file it does not cover.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";

export const ALL_OSES = ["ubuntu-latest", "macos-latest", "windows-latest"];
export const LINUX_ONLY = ["ubuntu-latest"];
export const FULL_MATRIX_LABEL = "ci:full-matrix";
export const FULL_MACOS_LABEL = "ci:full-macos";

/** Paths ending in `/` match everything under them; others match exactly. */
export const PLATFORM_SENSITIVE: readonly string[] = [
	// built-in plugins: c8run, setup, Desktop Modeler and skills installers, downloads
	"default-plugins/",
	// CI and release scripts, the test runners, git hooks
	"scripts/",
	".github/workflows/test.yml",
	".nvmrc",
	"package.json",
	"package-lock.json",
	// test harness (subprocess `c8()` helper, temp dirs)
	"tests/utils/",
	// entry point and the CLI it loads: signals, exit codes, stdio
	"src/index.ts",
	"src/cli.ts",
	// config and data directories, environment, install detection
	"src/core/config.ts",
	"src/core/environment.ts",
	"src/core/install-method.ts",
	"src/core/runtime.ts",
	"src/core/update-check.ts",
	// plugin install and loading (npm, file paths, symlinks)
	"src/commands/plugins/",
	"src/commands/helpers/plugin-helpers.ts",
	"src/framework/plugins/",
	"src/utils/shared/npm-exec.ts",
	// file watching, deploy path resolution, ignore files
	"src/commands/watch.ts",
	"src/utils/command-local/tree-watch.ts",
	"src/utils/command-local/watch-startup.ts",
	"src/commands/helpers/deploy-helpers.ts",
	"src/services/deploy.ts",
	"src/utils/shared/deploy-resolution.ts",
	"src/utils/shared/deploy-resource-selection.ts",
	"src/utils/shared/ignore.ts",
	// browsers, shells, installers for other tools
	"src/framework/ui/completion.ts",
	"src/utils/command-local/open-helpers.ts",
	"src/utils/command-local/mcp-install-helpers.ts",
	"src/utils/command-local/skills-install-helpers.ts",
];

/**
 * Stems of test files that cover platform-sensitive code:
 * `tests/<any>/<stem>*.test.ts` counts as sensitive.
 */
export const PLATFORM_SENSITIVE_TEST_STEMS: readonly string[] = [
	...PLATFORM_SENSITIVE.filter(
		(path) => path.startsWith("src/") && path.endsWith(".ts"),
	).map((path) => basename(path, ".ts")),
	// plugin install, loading and the npm store (plugin-limbo-adopt, plugin-loader, ...)
	"plugin",
	// the built-in plugins and the commands they add
	"cluster",
	"setup",
	"modeler",
	"element-template",
	"skills",
	// companion suites whose names differ from their source files
	"mcp-install",
	"open.test",
	"open-",
	"c8ignore",
	// deployResources glob selection and its brace-expansion bound (#1582)
	"deploy-resources",
];

/** Tests that share a sensitive stem but cover core features, not the plugins. */
export const NOT_PLATFORM_SENSITIVE_TEST_STEMS: readonly string[] = [
	"cluster-api",
	"cluster-errors",
	"cluster-variables",
];

export function isPlatformSensitive(file: string): boolean {
	const path = file.trim().replace(/\\/g, "/");
	if (path === "") return false;
	if (
		PLATFORM_SENSITIVE.some((entry) =>
			entry.endsWith("/") ? path.startsWith(entry) : path === entry,
		)
	) {
		return true;
	}
	if (path.startsWith("tests/") && path.endsWith(".test.ts")) {
		const name = basename(path);
		if (
			NOT_PLATFORM_SENSITIVE_TEST_STEMS.some((stem) => name.startsWith(stem))
		) {
			return false;
		}
		return PLATFORM_SENSITIVE_TEST_STEMS.some((stem) => name.startsWith(stem));
	}
	return false;
}

export function selectUnitOses(input: {
	event: string;
	changedFiles: readonly string[];
	labels: readonly string[];
}): string[] {
	if (input.event !== "pull_request") return ALL_OSES;
	if (input.labels.includes(FULL_MATRIX_LABEL)) return ALL_OSES;
	if (input.changedFiles.some(isPlatformSensitive)) return ALL_OSES;
	if (input.labels.includes(FULL_MACOS_LABEL)) {
		return ["ubuntu-latest", "macos-latest"];
	}
	return LINUX_ONLY;
}

function argument(name: string): string | undefined {
	const at = process.argv.indexOf(name);
	return at === -1 ? undefined : process.argv[at + 1];
}

if (import.meta.main) {
	const event = argument("--event") ?? "";
	const rawLabels = argument("--labels") ?? "[]";
	const parsed: unknown = JSON.parse(rawLabels === "" ? "[]" : rawLabels);
	const labels = Array.isArray(parsed) ? parsed.map(String) : [];
	const changedFiles =
		event === "pull_request" ? readFileSync(0, "utf8").split("\n") : [];
	const oses = selectUnitOses({ event, changedFiles, labels });
	const sensitive = changedFiles.filter(isPlatformSensitive);
	process.stderr.write(
		`event=${event} labels=${JSON.stringify(labels)} platform-sensitive=${JSON.stringify(sensitive)} -> ${JSON.stringify(oses)}\n`,
	);
	process.stdout.write(`${JSON.stringify(oses)}\n`);
}
