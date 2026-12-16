/**
 * Plugin management commands
 */

import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import npa from "npm-package-arg";
import semver from "semver";
import {
	c8ctl,
	ensurePluginsDir,
	getLogger,
	handleCommandError,
	isRecord,
	type Logger,
	redactUrlsInText,
	SilentError,
	sortTableData,
	upgradeCommand,
} from "../core/index.ts";
import {
	addPluginToRegistry,
	checkHostCompat,
	clearLoadedPlugins,
	defineCommand,
	getInstalledPluginVersion,
	getLoadedPluginSummaries,
	getPluginCollisions,
	getPluginEntry,
	getPluginFlagCollisions,
	getPluginIncompatibilities,
	getRegisteredPlugins,
	getVersionFromSource,
	isC8ctlPluginPackage,
	isPluginRegistered,
	readHostRequirement,
	removePluginFromRegistry,
} from "../framework/index.ts";
import {
	getPackageNameFromTarball,
	normalizePluginSourceSpec,
	npm,
	parseBetween,
} from "../utils/index.ts";

export { getInstalledPluginVersion, getVersionFromSource };

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
type ExecFileErrorWithStdout = Error & {
	status?: number;
	stdout?: Buffer | string;
};

function isExecFileError(error: unknown): error is ExecFileErrorWithStdout {
	return error instanceof Error && "stdout" in error;
}

function isAcceptedUrl(input: string): boolean {
	return /^(https?:\/\/|git(\+https|\+ssh)?:\/\/|file:\/\/?)/i.test(input);
}

function getTemplate(templateFileName: string): string {
	const templatePath = join(__dirname, "..", "templates", templateFileName);
	return readFileSync(templatePath, "utf-8");
}

function renderTemplate(
	templateFileName: string,
	replacements: Record<string, string> = {},
): string {
	let content = getTemplate(templateFileName);
	for (const [key, value] of Object.entries(replacements)) {
		content = content.replaceAll(`{{${key}}}`, value);
	}
	return content;
}

/**
 * Fail the command when a just-installed plugin declares an `engines.c8ctl`
 * this c8ctl does not satisfy (#523).
 *
 * Install time is the one moment the user is already thinking about plugin
 * versions, so this is where the mismatch has to be reported — the alternative
 * is what #523 describes: a successful "Plugin loaded successfully", then a
 * stack trace from a different command later on.
 *
 * The plugin is left installed and registered, because it *is* installed. What
 * this changes is that the command stops claiming success, so a script with
 * `set -e` stops here instead of building on a plugin that cannot run.
 *
 * Throws `SilentError` after rendering, which `handleCommandError` turns into a
 * bare non-zero exit — the caller can therefore run this inside its own
 * try/catch without the failure being relabelled as an npm/network problem.
 */
function assertHostCompatible({
	logger,
	pluginsDir,
	pluginName,
}: {
	logger: Logger;
	pluginsDir: string;
	pluginName: string;
}): void {
	const nodeModules = join(pluginsDir, "node_modules");
	// `c8 load plugin foo@1.2.3` passes the version spec through as the name, but
	// npm installs to `node_modules/foo`. Fall back to the name without its
	// version suffix so a versioned install is still checked. `@scope/pkg`
	// resolves directly and must not be mangled — only a suffix *after* the
	// first character counts as a version separator.
	const candidates = [pluginName];
	const specAt = pluginName.indexOf("@", 1);
	if (specAt > 0) candidates.push(pluginName.slice(0, specAt));

	const packageJsonPath = candidates
		.map((name) => join(resolvePackagePath(nodeModules, name), "package.json"))
		.find((path) => existsSync(path));
	if (packageJsonPath === undefined) {
		// Reachable whenever the name we were given does not lead to the install
		// directory npm actually used. Say so rather than silently reporting
		// success: the loader still catches it on the next invocation, so this is a
		// deferred check, not an absent one.
		logger.debug(
			`Skipping the host-compatibility check for '${pluginName}': no installed ` +
				`package.json under ${nodeModules}.`,
		);
		return;
	}

	let packageJson: unknown;
	try {
		packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
	} catch {
		// An unreadable package.json is not this check's business to report —
		// the loader will surface it on the next invocation.
		return;
	}

	const verdict = checkHostCompat({
		pluginName,
		declaredRange: readHostRequirement(packageJson),
		hostVersion: c8ctl.version,
	});
	if (
		verdict.status === "unverifiable" &&
		verdict.reason === "unreadable-range"
	) {
		logger.warn(verdict.message ?? "");
		return;
	}
	if (verdict.status !== "incompatible") return;

	const summary = `Plugin '${pluginName}' is not compatible with this c8ctl`;
	logger.error(summary);
	logger.info(verdict.message ?? "", { essential: true });
	logger.info(
		"The plugin is installed but none of its commands will run. Run 'c8ctl doctor plugin' to see this again.",
		{ essential: true },
	);
	throw new SilentError(summary);
}

/**
 * Load a plugin (npm install wrapper)
 * Supports either package name or --from flag with URL
 * Installs to global plugins directory
 */
export const loadPluginCommand = defineCommand(
	"load",
	"plugin",
	async (ctx, flags, args) => {
		const { logger } = ctx;
		const packageName = args.package;
		const fromUrl = flags.from;

		// Validate input
		if (fromUrl && packageName) {
			throw new Error(
				'Cannot specify both a positional argument and --from flag. Use either "c8 load plugin <name>" or "c8 load plugin --from <url>"',
			);
		}

		if (!packageName && !fromUrl) {
			throw new Error(
				"Package name or URL required. Usage: c8 load plugin <name> or c8 load plugin --from <url>",
			);
		}

		if (fromUrl && !isAcceptedUrl(fromUrl)) {
			throw new Error(
				"Invalid URL format. Accepted URL formats include file://, https://, git:// (see help for more)",
			);
		}

		if (packageName && isAcceptedUrl(packageName)) {
			throw new Error(
				"Package name cannot be a URL. If you want to load from a URL, use the --from flag. Usage: c8 load plugin --from <url>",
			);
		}

		// Get global plugins directory
		const pluginsDir = ensurePluginsDir();

		// The source URL may carry credentials (`https://user:pw@host/…`): every
		// message that can name it goes through this, including errors thrown
		// after npm succeeded and JSON-escaped spellings (Windows argument checks).
		const redactSource = (text: string): string => {
			if (!fromUrl) return text;
			const known = [fromUrl, toNpmInstallSpec(fromUrl)];
			const spellings = [
				...known,
				...known.map((u) => JSON.stringify(u).slice(1, -1)),
			];
			return redactUrlsInText(text, spellings);
		};

		try {
			let pluginName: string;
			let pluginSource: string;
			// Deferred until the host-compatibility check has had its say: a tick
			// on the line above an "incompatible" cross reads as two verdicts on
			// the same action.
			let successDetail: string;

			if (fromUrl) {
				// Snapshot existing plugins before installation so we can identify the new one
				const existingPluginNames = getInstalledPluginNames(pluginsDir);
				assertNoUnknownSourcePlugins(
					logger,
					pluginsDir,
					flags.force,
					undefined,
					// null when the source does not name its package: it may
					// replace any registered plugin (see the guard).
					getPackageNameFromSourceUrl(fromUrl),
				);

				// Install from URL (file://, https://, git://, etc.)
				const installSpec = toNpmInstallSpec(fromUrl);
				logger.info(`Loading plugin from: ${redactSource(fromUrl)}...`);
				try {
					npm({
						args: [
							"install",
							installSpec,
							"--prefix",
							pluginsDir,
							...STORE_NPM_FLAGS,
						],
						stdio: "inherit",
					});
				} catch (npmError) {
					const raw =
						npmError instanceof Error ? npmError.message : String(npmError);
					throw new Error(redactSource(raw));
				}

				// Extract package name from installed package
				pluginName = extractPackageNameFromUrl(
					fromUrl,
					pluginsDir,
					existingPluginNames,
				);
				pluginSource = fromUrl;

				// Validate plugin name
				if (!pluginName || pluginName.trim() === "") {
					logger.info(
						"Ensure the URL points to a valid npm package with a package.json file",
						{ essential: true },
					);
					throw new Error("Failed to extract plugin name from URL");
				}

				successDetail = redactSource(fromUrl);
			} else {
				// Install from npm registry by package name
				if (!packageName)
					throw new Error("unreachable: packageName is required");

				// The installed directory is the spec without a version or alias
				// target: `foo@1`, `@s/foo@1` and `alias@npm:real@1` -> `alias`.
				// A positional source that does not name its package (a path, an
				// archive or Git shorthand) may replace any registered plugin,
				// like an unnamed --from source.
				const named = packageNameOfSpec(packageName);
				assertNoUnknownSourcePlugins(
					logger,
					pluginsDir,
					flags.force,
					named ?? undefined,
					named,
				);
				logger.info(`Loading plugin: ${packageName}...`);
				npm({
					args: [
						"install",
						packageName,
						"--prefix",
						pluginsDir,
						...STORE_NPM_FLAGS,
					],
					stdio: "inherit",
				});

				pluginName = packageName;
				pluginSource = packageName;

				successDetail = packageName;
			}

			// Refuse a package that is not a c8ctl plugin: registering
			// it would leave an entry that `list` reports and `sync` cannot fix.
			assertIsC8ctlPlugin(pluginsDir, pluginName);

			// Add to plugin registry
			addPluginToRegistry(pluginName, pluginSource);
			logger.debug(`Added ${pluginName} to plugin registry`);

			// Before reporting success: a plugin this c8ctl is too old for will
			// never become available, and saying otherwise is how #523's failure
			// reached a later command as somebody else's stack trace. The registry
			// entry is written first on purpose — the package is on disk either
			// way, and `list`/`doctor plugin` should agree about that.
			assertHostCompatible({ logger, pluginsDir, pluginName });

			logger.success(
				fromUrl
					? "Plugin loaded successfully from URL"
					: "Plugin loaded successfully",
				successDetail,
			);
			// Note: Plugin will be available on next CLI invocation
			// We don't reload in the same process to avoid module cache issues
			logger.info("Plugin will be available on next command execution");
		} catch (error) {
			// Redact in place so the error keeps its type for handleCommandError.
			if (fromUrl && error instanceof Error) {
				error.message = redactSource(error.message);
				if (error.stack) error.stack = redactSource(error.stack);
			}
			handleCommandError(logger, "Failed to load plugin", error, [
				"Check that the plugin name/URL is correct and you have network access if loading from a remote source",
			]);
		}
	},
);

/**
 * Get package name from a valid plugin directory
 */
function getPackageName(pkgPath: string): string | null {
	const pkgJsonPath = join(pkgPath, "package.json");
	try {
		const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
		return pkgJson.name;
	} catch {
		return null;
	}
}

/**
 * Resolve an npm-install source spec into the argument npm should receive.
 *
 * Applies to every `npm install` source that may originate from a `file:` URL
 * — `load plugin --from`, plus the registry-sourced `sync`/`upgrade`/`downgrade`
 * paths, all of which can carry a stored `file://` source. A `file:` URL must
 * be converted to a native filesystem path before it is handed to
 * `npm install`. On Windows the temp dir often sits under an 8.3 short path
 * (e.g. `C:\Users\RUNNER~1\...`); `pathToFileURL` may percent-encode the `~` to
 * `%7E`, and npm passes that raw, still-encoded `file://` URL straight to
 * `fs.open`, which then ENOENTs on `…RUNNER%7E1…\package.json`.
 * `fileURLToPath` decodes the URL back into the real path npm can open, and
 * mirrors the decoding already done in `getPackageNameFromSourceUrl`. The scheme
 * is matched case-insensitively to mirror `isAcceptedUrl`, so an upper-cased
 * `FILE://` source is decoded rather than passed through raw. Non-file specs
 * (https:, git:, bare package names) are passed through unchanged.
 */
function toNpmInstallSpec(fromUrl: string): string {
	if (/^file:/i.test(fromUrl)) {
		try {
			return fileURLToPath(fromUrl);
		} catch {
			return fromUrl;
		}
	}
	return fromUrl;
}

/**
 * Try to read package name from source URL/path package.json
 */
function getPackageNameFromSourceUrl(url: string): string | null {
	const URL_SCHEME_PATTERN = /^[a-zA-Z]+:/;
	let sourcePath: string | null = null;
	try {
		if (/^file:/i.test(url)) {
			sourcePath = fileURLToPath(url);
		} else if (!URL_SCHEME_PATTERN.test(url)) {
			sourcePath = url;
		}
	} catch {
		sourcePath = null;
	}

	if (!sourcePath) return null;

	const packageName =
		getPackageName(sourcePath) ?? getPackageNameFromTarball(sourcePath);
	if (packageName && packageName.trim() !== "") {
		return packageName;
	}
	return null;
}

function listTopLevelDependencies(pluginsDir: string): string[] {
	const npmListArgs = [
		"list",
		"--depth",
		"0",
		"--json",
		"--prefix",
		pluginsDir,
		...STORE_NPM_FLAGS,
	];
	const parseDependencyNames = (value: string): string[] => {
		try {
			const parsed = JSON.parse(value);
			if (typeof parsed !== "object" || parsed === null) return [];
			const { dependencies } = parsed;
			if (!dependencies || typeof dependencies !== "object") return [];
			return Object.keys(dependencies);
		} catch {
			return [];
		}
	};

	try {
		const { stdout: output } = npm({ args: npmListArgs, stdout: true });
		return parseDependencyNames(output);
	} catch (error: unknown) {
		// npm list can return non-zero exit codes (e.g. unmet peer deps) and still print valid JSON to stdout
		if (!isExecFileError(error) || !error.stdout) return [];
		return parseDependencyNames(
			typeof error.stdout === "string"
				? error.stdout
				: error.stdout.toString("utf-8"),
		);
	}
}

function resolvePackagePath(
	nodeModulesPath: string,
	packageName: string,
): string {
	return join(nodeModulesPath, ...packageName.split("/"));
}

/**
 * Get the names of all valid c8ctl plugins currently in node_modules
 */
function getInstalledPluginNames(pluginsDir: string): Set<string> {
	const names = new Set<string>();
	const nodeModulesPath = join(pluginsDir, "node_modules");
	if (!existsSync(nodeModulesPath)) return names;

	for (const dependencyName of listTopLevelDependencies(pluginsDir)) {
		const pkgPath = resolvePackagePath(nodeModulesPath, dependencyName);
		if (!isC8ctlPluginPackage(pkgPath)) continue;
		const name = getPackageName(pkgPath);
		if (name) {
			names.add(name);
		}
	}

	return names;
}

/**
 * Whether the store manifest spec `spec` installs the source `url`. File specs
 * are compared as resolved paths (npm records them relative to the store);
 * other specs after `normalizePluginSourceSpec` (npm records hosted git
 * sources as `github:o/repo`).
 */
function specMatchesSource(
	spec: string,
	url: string,
	pluginsDir: string,
): boolean {
	const trimmed = spec.trim();
	if (/^file:/i.test(url)) {
		let sourcePath: string;
		try {
			sourcePath = resolve(fileURLToPath(url));
		} catch {
			return false;
		}
		const specPath = /^file:\/\//i.test(trimmed)
			? (() => {
					try {
						return fileURLToPath(trimmed);
					} catch {
						return null;
					}
				})()
			: resolve(pluginsDir, trimmed.replace(/^file:/i, ""));
		if (!specPath) return false;
		const real = (p: string) => {
			try {
				return realpathSync(p);
			} catch {
				return resolve(p);
			}
		};
		return real(specPath) === real(sourcePath);
	}
	return normalizePluginSourceSpec(trimmed) === normalizePluginSourceSpec(url);
}

/**
 * The message for a store package that is on disk but fails the is-a-plugin
 * predicate.
 */
function notAPluginMessage(name: string): string {
	return `${name} is not a c8ctl plugin: it needs a c8ctl-plugin.js (or .ts) and a "c8ctl" or "c8ctl-plugin" keyword in its package.json`;
}

/** Sync: a registered package that is on disk but is not a c8ctl plugin. */
class NotAPluginError extends Error {
	constructor(name: string) {
		super(
			`${notAPluginMessage(name)}. Remove it with "c8ctl unload plugin ${name}"`,
		);
		this.name = "NotAPluginError";
	}
}

/**
 * Throws when the package installed into the store as `name` is not a c8ctl
 * plugin. A package that is not registered is removed from the store again,
 * so it does not linger there unnoticed.
 */
function assertIsC8ctlPlugin(pluginsDir: string, name: string): void {
	// A versioned or aliased spec (`foo@1`, `alias@npm:real@1`) is installed
	// under its bare name.
	const dir = stripVersionSuffix(name);
	const pkgPath = join(pluginsDir, "node_modules", dir);
	if (isC8ctlPluginPackage(pkgPath)) return;
	// Any registration sharing this store directory (`foo`, `foo@1`, …) keeps
	// its package: never uninstall what a registered plugin points at.
	if (isPluginRegistered(name) || isStorePackageRegistered(dir)) {
		throw new Error(
			`${notAPluginMessage(dir)}. It replaced the installed package of the registered plugin '${dir}'; run 'c8ctl unload plugin ${dir}' to remove it`,
		);
	}
	// Everything the rejected package brought into the store must go with it:
	// the package itself and the hoisted dependencies no registered plugin needs.
	// A registered plugin may itself depend on the rejected package: npm then
	// keeps it in the store, and that is not a cleanup failure.
	const needed = storeDirsNeededByRegisteredPlugins(pluginsDir, undefined);
	const retained = needed.has(pkgPath);
	const leftoverCandidates = [
		...(retained ? [] : [pkgPath]),
		...storeOnlyDependencyDirs(pluginsDir, pkgPath, needed),
	];
	let uninstallFailure: string | undefined;
	if (existsSync(pkgPath)) {
		try {
			npm({
				args: ["uninstall", dir, "--prefix", pluginsDir, ...STORE_NPM_FLAGS],
				stdio: "pipe",
			});
		} catch (error) {
			uninstallFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const leftovers = leftoverCandidates.filter((p) => existsSync(p));
	if (uninstallFailure !== undefined || leftovers.length > 0) {
		const reason =
			uninstallFailure !== undefined
				? `"npm uninstall ${dir}" failed (${uninstallFailure.split("\n")[0]})`
				: `"npm uninstall ${dir}" did not remove it`;
		const left =
			leftovers.length > 0
				? ` Left in the plugin store: ${leftovers.join(", ")}`
				: "";
		throw new Error(
			`${notAPluginMessage(dir)}. It was not registered, but removing it from the plugin store failed: ${reason}.${left}`,
		);
	}
	if (retained) {
		throw new Error(
			`${notAPluginMessage(dir)}. It was not registered; it stays in the plugin store because a registered plugin depends on it`,
		);
	}
	throw new Error(`${notAPluginMessage(dir)}. It was not registered`);
}

/**
 * The hoisted store directories that `pkgPath` depends on (transitively) and
 * that neither a registered plugin nor its dependencies need: uninstalling
 * the package must remove them.
 */
function storeOnlyDependencyDirs(
	pluginsDir: string,
	pkgPath: string,
	needed: Set<string>,
): string[] {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	const result: string[] = [];
	const seen = new Set<string>([pkgPath]);
	const queue = [pkgPath];
	for (
		let current = queue.shift();
		current !== undefined;
		current = queue.shift()
	) {
		let manifest: unknown;
		try {
			manifest = JSON.parse(
				readFileSync(join(current, "package.json"), "utf-8"),
			);
		} catch {
			continue;
		}
		if (!isRecord(manifest)) continue;
		const names = new Set<string>();
		for (const field of ["dependencies", "optionalDependencies"]) {
			const deps = manifest[field];
			if (deps && typeof deps === "object") {
				for (const name of Object.keys(deps)) names.add(name);
			}
		}
		for (const name of names) {
			// A copy nested under the package goes with it; only hoisted ones
			// can be left behind.
			if (existsSync(join(current, "node_modules", ...name.split("/"))))
				continue;
			const depDir = join(nodeModulesPath, ...name.split("/"));
			if (seen.has(depDir) || !existsSync(depDir)) continue;
			seen.add(depDir);
			if (needed.has(depDir) || isStorePackageRegistered(name)) continue;
			result.push(depDir);
			queue.push(depDir);
		}
	}
	return result;
}

/**
 * Name the plugin that `load plugin --from <url>` installed.
 *
 * In order: the package.json at the source (a directory or a local tarball);
 * the store manifest entry whose spec is this source (#1283's dependency
 * check); the one plugin that appeared with this install and is not already
 * registered. It never guesses: when none of these names exactly one package,
 * it throws rather than write the source onto another plugin's registry entry
 * (#1274).
 */
function extractPackageNameFromUrl(
	url: string,
	pluginsDir: string,
	existingNames: Set<string>,
): string {
	const sourcePackageName = getPackageNameFromSourceUrl(url);
	if (sourcePackageName) {
		return sourcePackageName;
	}

	const nodeModulesPath = join(pluginsDir, "node_modules");
	const dependencyNames = existsSync(nodeModulesPath)
		? listTopLevelDependencies(pluginsDir)
		: [];

	const bySpec = dependencyNames.filter((name) => {
		const dep = storeDependencySpec(pluginsDir, name);
		return dep.kind === "spec" && specMatchesSource(dep.spec, url, pluginsDir);
	});
	if (bySpec.length === 1) return bySpec[0];

	const registeredEntries = getRegisteredPlugins();
	// A reload of a registered source: the entry that recorded this source.
	// Only when no store spec matched — if several did (e.g. the source now
	// serves a renamed package), the old entry must not win over the new one.
	if (bySpec.length === 0) {
		const bySource = registeredEntries.filter(
			(p) =>
				normalizePluginSourceSpec(p.source) === normalizePluginSourceSpec(url),
		);
		if (bySource.length === 1) return bySource[0].name;
	}

	const added = dependencyNames.filter((dependencyName) => {
		const pkgPath = resolvePackagePath(nodeModulesPath, dependencyName);
		const name = getPackageName(pkgPath);
		return (
			name !== null &&
			!existingNames.has(name) &&
			!isStorePackageRegistered(name) &&
			isC8ctlPluginPackage(pkgPath)
		);
	});
	if (added.length === 1) {
		return getPackageName(resolvePackagePath(nodeModulesPath, added[0])) ?? "";
	}

	throw new Error(
		`Could not determine which plugin ${url} installed, so it was not registered. ` +
			"npm already installed it into the plugin store; run 'c8ctl list plugins' to find the unregistered (limbo) entry, 'c8ctl unload plugin <name> --force' to remove it, then load it again",
	);
}

/**
 * Unload a plugin (npm uninstall wrapper)
 * Uninstalls from global plugins directory
 */
export const unloadPluginCommand = defineCommand(
	"unload",
	"plugin",
	async (ctx, flags, args) => {
		const { logger } = ctx;
		const spec = args.package;
		const force = flags.force;

		if (!spec) {
			throw new Error(
				"Package name required. Usage: c8ctl unload plugin <package-name>",
			);
		}

		// `load plugin foo@1.0.0` / `alias@npm:real` register the full spec;
		// the store directory is the bare (alias) name. That name becomes a
		// path under node_modules: reject traversal and anything else that is
		// not an npm package name.
		const packageName = stripVersionSuffix(spec);
		if (!NPM_PACKAGE_NAME.test(packageName)) {
			throw new Error(
				`Invalid plugin name "${spec}": expected an npm package name such as "my-plugin" or "@scope/my-plugin".`,
			);
		}

		const pluginsDir = ensurePluginsDir();
		// Registry keys for this store package: every registration (bare,
		// version-pinned or aliased) that shares its directory, since the
		// directory is removed and a leftover key would be reinstalled.
		const registryKeys = getRegisteredPlugins()
			.map((p) => p.name)
			.filter((n) => n === spec || stripVersionSuffix(n) === packageName);
		const isRegistered = registryKeys.length > 0;
		const isPresent = existsSync(join(pluginsDir, "node_modules", packageName));

		if (!isRegistered && !isPresent) {
			logger.info('Run "c8ctl list plugins" to see installed plugins', {
				essential: true,
			});
			throw new Error(
				`Plugin "${packageName}" is neither registered nor installed in the global plugins directory.`,
			);
		}

		// Limbo state: present in node_modules but not in the registry — requires --force
		if (!isRegistered && !force) {
			logger.info(
				`Use --force to remove it: c8ctl unload plugin ${packageName} --force`,
				{ essential: true },
			);
			throw new Error(
				`Plugin "${packageName}" is installed in node_modules but not in the registry (limbo state).`,
			);
		}

		const action = isRegistered ? "Unloading" : "Force-removing";
		// An unregistered plugin is removed by deleting its directory only:
		// npm uninstall reconciles the whole store and would prune or replace
		// other unregistered plugins too.
		const directRemoval = !isRegistered;
		if (directRemoval) {
			// Deleting the directory of a package another store package
			// depends on would break that package (e.g. a registered plugin).
			const keepReason = storeDependentOf(
				join(pluginsDir, "node_modules"),
				packageName,
			);
			if (keepReason !== undefined) {
				logger.info(
					`Unload the plugin that depends on it instead; npm removes ${packageName} when nothing needs it any more.`,
					{ essential: true },
				);
				throw new Error(
					`Not removing "${packageName}" from the plugin store: ${keepReason}.`,
				);
			}
		}
		if (!directRemoval)
			assertNoUnknownSourcePlugins(logger, pluginsDir, force, packageName);
		logger.info(`${action} plugin: ${packageName}...`);

		try {
			if (directRemoval) {
				throw new Error("unknown install source: removing the directory only");
			}
			npm({
				args: [
					"uninstall",
					packageName,
					"--prefix",
					pluginsDir,
					...STORE_NPM_FLAGS,
				],
				stdio: "inherit",
			});
			// Some npm versions report success but leave a package that the
			// store's package.json doesn't list (seen with npm 10.9 and 11.19
			// on Linux and Windows). Remove what npm left behind, unless
			// another store package depends on it (or we can't tell): when
			// unsure, keep it.
			const leftover = join(pluginsDir, "node_modules", packageName);
			if (existsSync(leftover)) {
				const keepReason = storeDependentOf(
					join(pluginsDir, "node_modules"),
					packageName,
				);
				if (keepReason !== undefined) {
					logger.warn(
						`npm uninstall left ${packageName} in the plugin store because ${keepReason}`,
					);
				} else {
					rmSync(leftover, { recursive: true, force: true });
					dropStoreManifestEntry(pluginsDir, packageName);
					logger.debug(
						`Removed the plugin directory npm uninstall left behind for "${packageName}"`,
					);
				}
			}
		} catch (uninstallError) {
			// npm uninstall may fail for untracked/extraneous packages; fall back to physical removal
			if (!directRemoval) {
				logger.warn(
					`npm uninstall failed for plugin "${packageName}", attempting manual removal from node_modules`,
				);
			}
			try {
				rmSync(join(pluginsDir, "node_modules", packageName), {
					recursive: true,
					force: true,
				});
				logger.debug(
					`Manually removed plugin directory for "${packageName}" from plugins directory`,
				);
				// A manifest entry would make the next npm install bring the
				// plugin back, unregistered and blocking the store again.
				if (directRemoval) dropStoreManifestEntry(pluginsDir, packageName);
			} catch (fsError) {
				const uninstallErrorDetails =
					uninstallError instanceof Error
						? uninstallError.message
						: String(uninstallError);
				const combinedError = new Error(
					`Manual removal failed after npm uninstall failed for plugin "${packageName}". npm uninstall error: ${uninstallErrorDetails}`,
					{ cause: fsError },
				);
				handleCommandError(
					logger,
					`Failed to remove plugin "${packageName}" from the global plugins directory.`,
					combinedError,
					[
						"Please verify file permissions for the plugins directory and try again with appropriate rights.",
					],
				);
			}
		}

		for (const key of registryKeys) {
			removePluginFromRegistry(key);
			logger.debug(`Removed ${key} from plugin registry`);
		}

		clearLoadedPlugins();
		if (isRegistered) {
			logger.success("Plugin unloaded successfully", packageName);
			logger.info("Plugin commands are no longer available");
		} else {
			logger.success(
				"Plugin installation removed from global plugins directory",
				packageName,
			);
			logger.info(
				"Plugin was not registered; no plugin commands were active to unload",
			);
		}
	},
);

/**
 * Scan a directory entry for c8ctl plugins and add to the set
 */
function addPluginIfFound(
	entry: string,
	nodeModulesPath: string,
	installedPlugins: Set<string>,
): void {
	if (entry.startsWith(".")) return;

	if (entry.startsWith("@")) {
		// Scoped package - scan subdirectories
		const scopePath = join(nodeModulesPath, entry);
		try {
			readdirSync(scopePath)
				.filter((pkg) => !pkg.startsWith("."))
				.forEach((scopedPkg) => {
					const packageNameWithScope = `${entry}/${scopedPkg}`;
					const packagePath = join(nodeModulesPath, entry, scopedPkg);
					if (isC8ctlPluginPackage(packagePath)) {
						installedPlugins.add(packageNameWithScope);
					}
				});
		} catch {
			// Skip packages that can't be read
		}
	} else {
		// Regular package
		const packagePath = join(nodeModulesPath, entry);
		if (isC8ctlPluginPackage(packagePath)) {
			installedPlugins.add(entry);
		}
	}
}

/** Archive file suffixes npm installs as a packed package. */
const ARCHIVE_SUFFIX = /\.(?:tgz|tzst|tar|tar\.gz|tar\.zst)$/i;

/**
 * The package a positional `load plugin` value names (`foo`, `@s/foo@1`,
 * `@s/pkg-1.2.3.tgz`, `alias@npm:real@1` -> `alias`), parsed with npm's own
 * spec parser (npm-package-arg), or null for a source npm resolves to a
 * package not known in advance (a path, `github:org/repo`, `org/repo`).
 * A bare archive filename (`pkg-1.2.3.tgz`) is a file to npm, so it is
 * unnamed too: its filename says nothing about the package inside.
 */
function packageNameOfSpec(spec: string): string | null {
	let parsed: npa.Result;
	try {
		parsed = npa(spec);
	} catch {
		return null;
	}
	if (
		parsed.name &&
		(parsed.type === "alias" ||
			parsed.type === "range" ||
			parsed.type === "version" ||
			parsed.type === "tag")
	) {
		return parsed.name;
	}
	return null;
}

/** A package found in the plugin store, at any depth. */
interface StorePackage {
	/** Its directory name (`foo` or `@scope/foo`). */
	name: string;
	dir: string;
	/** Parsed manifest, or undefined when it is missing or unreadable. */
	manifest: Record<string, unknown> | undefined;
	unreadable: boolean;
	/** A symlink (npm links a `file:` directory source instead of copying it). */
	symlink: boolean;
}

/**
 * Every package in the plugin store, including the ones npm nests inside
 * other packages (`node_modules/a/node_modules/b`). Symlinked packages are
 * listed but not descended into. Throws when a directory cannot be read.
 */
function walkStorePackages(nodeModulesPath: string): StorePackage[] {
	const found: StorePackage[] = [];
	const visit = (modulesDir: string, depth: number): void => {
		if (!existsSync(modulesDir)) return;
		// An incomplete scan is not safe to act on: fail instead.
		if (depth > 32)
			throw new Error(`the plugin store is nested too deep at ${modulesDir}`);
		const dirs: Array<{ name: string; dir: string }> = [];
		for (const entry of readdirSync(modulesDir)) {
			if (entry.startsWith(".")) continue;
			if (entry.startsWith("@")) {
				for (const sub of readdirSync(join(modulesDir, entry))) {
					dirs.push({
						name: `${entry}/${sub}`,
						dir: join(modulesDir, entry, sub),
					});
				}
			} else {
				dirs.push({ name: entry, dir: join(modulesDir, entry) });
			}
		}
		for (const { name, dir } of dirs) {
			let manifest: Record<string, unknown> | undefined;
			let unreadable = false;
			// A missing manifest counts as unreadable: its dependencies are unknown.
			try {
				const pkg: unknown = JSON.parse(
					readFileSync(join(dir, "package.json"), "utf-8").replace(
						/^\uFEFF/,
						"",
					),
				);
				if (typeof pkg === "object" && pkg !== null && !Array.isArray(pkg))
					manifest = Object.fromEntries(Object.entries(pkg));
				else unreadable = true;
			} catch {
				unreadable = true;
			}
			let symlink = false;
			try {
				symlink = lstatSync(dir).isSymbolicLink();
			} catch {
				symlink = true;
			}
			found.push({ name, dir, manifest, unreadable, symlink });
			if (!symlink) visit(join(dir, "node_modules"), depth + 1);
		}
	};
	visit(nodeModulesPath, 0);
	return found;
}

/**
 * Names a store package depends on: dependencies, optional dependencies and
 * peer dependencies (with `requiredOnly`, optional peers are left out: npm
 * does not install them for the package).
 */
function declaredDependencies(
	manifest: Record<string, unknown>,
	requiredOnly = false,
): string[] {
	const names: string[] = [];
	for (const field of [
		"optionalDependencies",
		"dependencies",
		"peerDependencies",
	]) {
		const deps: unknown = manifest[field];
		if (typeof deps === "object" && deps !== null && !Array.isArray(deps))
			names.push(...Object.keys(deps));
	}
	if (!requiredOnly) return names;
	const meta: unknown = manifest.peerDependenciesMeta;
	const isOptionalPeer = (name: string): boolean => {
		const deps: unknown = manifest.dependencies;
		const optDeps: unknown = manifest.optionalDependencies;
		for (const d of [deps, optDeps])
			if (typeof d === "object" && d !== null && Object.hasOwn(d, name))
				return false;
		if (typeof meta !== "object" || meta === null) return false;
		const entry: unknown = Reflect.get(meta, name);
		return (
			typeof entry === "object" &&
			entry !== null &&
			Reflect.get(entry, "optional") === true
		);
	};
	return names.filter((n) => !isOptionalPeer(n));
}

/**
 * Whether the store manifest makes npm install `name`: it lists it in
 * `dependencies` or `optionalDependencies` (a root peer or dev dependency
 * alone does not keep a package on every npm version and config).
 */
function storeManifestInstalls(pluginsDir: string, name: string): boolean {
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		if (typeof pkg !== "object" || pkg === null) return false;
		return ["dependencies", "optionalDependencies"].some((field) => {
			const deps: unknown = Reflect.get(pkg, field);
			return (
				typeof deps === "object" && deps !== null && Object.hasOwn(deps, name)
			);
		});
	} catch {
		return false;
	}
}

/**
 * Why `packageName` must stay in the store, or undefined if nothing needs it.
 * Reads the manifest of every store package, nested ones included (npm nests
 * a dependency when two packages need different versions of it). An
 * unreadable manifest or directory keeps the package: when unsure, keep it.
 */
function storeDependentOf(
	nodeModulesPath: string,
	packageName: string,
): string | undefined {
	let packages: StorePackage[];
	try {
		packages = walkStorePackages(nodeModulesPath);
	} catch {
		return "the plugin store could not be read";
	}
	const own = join(nodeModulesPath, ...packageName.split("/"));
	for (const pkg of packages) {
		// The package itself and what it ships inside are removed with it.
		if (pkg.dir === own || pkg.dir.startsWith(`${own}${sep}`)) continue;
		if (pkg.unreadable) return `the manifest of ${pkg.name} could not be read`;
		// Only a dependency that resolves to this copy needs it; a nested copy
		// of the same name serves the dependent instead.
		if (
			pkg.manifest &&
			declaredDependencies(pkg.manifest).includes(packageName) &&
			resolveStoreDependency(
				dirname(nodeModulesPath),
				pkg.dir,
				packageName,
				own,
			) === own
		)
			return `${pkg.name} depends on it`;
	}
	return undefined;
}

/**
 * The directory Node.js resolves `dependency` to from the package in `dir`:
 * the nearest `node_modules/<dependency>` up to the store root.
 */
function resolveStoreDependency(
	storeRoot: string,
	dir: string,
	dependency: string,
	fallbackTo?: string,
): string | undefined {
	let current = dir;
	for (;;) {
		const candidate = join(current, "node_modules", ...dependency.split("/"));
		// With `fallbackTo`, a nearer copy does not prove `fallbackTo` unused:
		// a copy Node.js cannot load falls back to an outer one, and so may a
		// subpath request (`dep/feature.js`) the nearer copy lacks. Which
		// subpaths a dependent requests is unknown, so keep looking for
		// `fallbackTo` past any nearer copy.
		if (
			existsSync(candidate) &&
			(fallbackTo === undefined || candidate === fallbackTo)
		)
			return candidate;
		if (current === storeRoot) return undefined;
		const parent = dirname(current);
		if (parent === current || !parent.startsWith(storeRoot)) return undefined;
		current = parent;
	}
}

/**
 * The version range `manifest` declares for `dependency`, if any.
 * `optionalDependencies` overrides `dependencies`, as in npm.
 */
function declaredRange(
	manifest: Record<string, unknown>,
	dependency: string,
	root = false,
): string | undefined {
	for (const field of [
		// npm installs the root's devDependencies too and loads those edges
		// last, so they win over the root's other specs.
		...(root ? ["devDependencies"] : []),
		"optionalDependencies",
		"dependencies",
		"peerDependencies",
	]) {
		const deps: unknown = manifest[field];
		if (typeof deps !== "object" || deps === null) continue;
		const range: unknown = Reflect.get(deps, dependency);
		if (typeof range === "string" && Object.hasOwn(deps, dependency))
			return range;
	}
	return undefined;
}

/**
 * Whether npm keeps the installed `manifest` for a request of `range`. For a
 * semver range, only an installed version that satisfies it is kept (npm
 * replaces any other, and may prune what it depended on). A spec that is not
 * a semver range (Git, file, tag) is matched by npm on its resolved source,
 * which the installed copy came from.
 */
function installedSatisfies(
	manifest: Record<string, unknown> | undefined,
	range: string | undefined,
): boolean {
	if (range === undefined) return true;
	// An npm alias (`npm:real@^2`) names the package and the range it must
	// satisfy: npm replaces a copy of another package or version.
	if (range.startsWith("npm:")) {
		const spec = range.slice(4);
		const at = spec.indexOf("@", 1);
		const realName = at === -1 ? spec : spec.slice(0, at);
		const realRange = at === -1 ? "*" : spec.slice(at + 1) || "*";
		if (manifest?.name !== realName) return false;
		if (semver.validRange(realRange) === null) return false;
		range = realRange;
	} else if (semver.validRange(range) === null) return true;
	const version: unknown = manifest?.version;
	if (typeof version !== "string" || !semver.valid(version)) return false;
	return semver.satisfies(version, range);
}

/**
 * The spec the store manifest requests for `name`, if any.
 */
function storeManifestRange(
	pluginsDir: string,
	name: string,
): string | undefined {
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		return isRecord(pkg) ? declaredRange(pkg, name, true) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether the store manifest declares `overrides` (any value but an empty
 * object). An unreadable manifest counts as declaring them.
 */
function storeManifestHasOverrides(pluginsDir: string): boolean {
	const path = join(pluginsDir, "package.json");
	if (!existsSync(path)) return false;
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(path, "utf-8").replace(/^\uFEFF/, ""),
		);
		if (!isRecord(pkg)) return true;
		const overrides = pkg.overrides;
		if (overrides === undefined) return false;
		return !(isRecord(overrides) && Object.keys(overrides).length === 0);
	} catch {
		return true;
	}
}

/**
 * Top-level store directories that registered plugins (other than `target`,
 * which the operation may replace or remove) need: their dependencies,
 * followed transitively the way Node.js resolves them. npm keeps those, so
 * they never block the store. Only plugins the store manifest lists count:
 * npm prunes the others, and what they depend on with them.
 */
function storeDirsNeededByRegisteredPlugins(
	pluginsDir: string,
	target: string | undefined,
): Set<string> {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	const needed = new Set<string>();
	let packages: StorePackage[];
	try {
		packages = walkStorePackages(nodeModulesPath);
	} catch {
		return needed;
	}
	// Root overrides can make npm replace any copy below, which this does not
	// model: follow nothing, so the guard stays closed.
	if (storeManifestHasOverrides(pluginsDir)) return needed;
	const byDir = new Map(packages.map((p) => [p.dir, p]));
	const queue: string[] = [];
	const targetDir =
		target === undefined
			? undefined
			: join(nodeModulesPath, ...target.split("/"));
	for (const name of scanInstalledPlugins(nodeModulesPath)) {
		if (name === target || !isStorePackageRegistered(name)) continue;
		if (!storeManifestInstalls(pluginsDir, name)) continue;
		// Fail safe: only a source positively known to install its
		// dependencies into the store (registry or archive) keeps them.
		const source = storeDependencySpec(pluginsDir, name);
		if (source.kind !== "spec" || !installsDependencies(source.spec)) continue;
		const dir = join(nodeModulesPath, ...name.split("/"));
		// npm replaces a plugin whose installed version the store manifest no
		// longer accepts; its current dependencies may then go.
		if (
			!installedSatisfies(
				byDir.get(dir)?.manifest,
				storeManifestRange(pluginsDir, name),
			)
		)
			continue;
		queue.push(dir);
	}
	// Copies whose dependencies are followed. A copy is queued only through
	// an edge whose range accepts it, whatever order edges are visited in.
	const queued = new Set<string>(queue);
	while (queue.length > 0) {
		const dir = queue.shift();
		if (dir === undefined) break;
		const pkg = byDir.get(dir);
		// npm links a directory source (`file:` dir, install-links=false) and
		// installs none of its dependencies into the store, so it keeps none of
		// them for it: a copy there may be pruned. Follow nothing from a link.
		if (!pkg || pkg.symlink) continue;
		const manifest = pkg.manifest;
		if (!manifest) continue;
		for (const dep of declaredDependencies(manifest, true)) {
			const resolved = resolveStoreDependency(pluginsDir, dir, dep);
			// What is reached only through the target may go with it.
			if (resolved === undefined || resolved === targetDir) continue;
			// A dependency whose source cannot be positively classified as
			// registry or archive is not known to be kept: it stays blocking.
			const range = declaredRange(manifest, dep);
			if (range !== undefined && !installsDependencies(range)) continue;
			needed.add(resolved);
			// npm replaces a copy the dependent's range rejects: the package
			// stays, but what the current copy depends on may go.
			if (
				!queued.has(resolved) &&
				installedSatisfies(
					byDir.get(resolved)?.manifest,
					declaredRange(manifest, dep),
				)
			) {
				queued.add(resolved);
				queue.push(resolved);
			}
		}
	}
	return needed;
}

/**
 * Scan node_modules for installed plugins
 */
function scanInstalledPlugins(nodeModulesPath: string): Set<string> {
	const installedPlugins = new Set<string>();

	if (!existsSync(nodeModulesPath)) {
		return installedPlugins;
	}

	try {
		const entries = readdirSync(nodeModulesPath);
		entries.forEach((entry) => {
			addPluginIfFound(entry, nodeModulesPath, installedPlugins);
		});
	} catch (error) {
		getLogger().debug("Error scanning global plugins directory:", error);
	}

	return installedPlugins;
}

/**
 * Check if plugin source points to URL/git-style location
 */
function isUrlSource(source: string): boolean {
	return (
		source.includes("://") ||
		source.startsWith("git+") ||
		// SSH scp-style Git source with any user (`deploy@host:org/x.git`).
		// npm alias specs (`name@npm:real`) also match, so callers check
		// parseNpmAliasSource first.
		/^[^@/:\s]+@[^:/@\s]+:/.test(source) ||
		source.startsWith("github:")
	);
}

/**
 * Resolve npm install target based on source type and version
 */
function resolveInstallTarget(
	source: string,
	packageName: string,
	version?: string,
): string {
	if (!version) {
		return latestInstallTarget(source);
	}

	// npm alias source (`alias@npm:real[@range]`): keep the alias and pin the
	// real package, so the install never fetches an unrelated `alias` package.
	// Checked before the URL test: an alias named `git` gives `git@npm:...`,
	// which would otherwise look like an SSH Git source.
	const alias = parseNpmAliasSource(source);
	if (alias) return `${alias.alias}@npm:${alias.real}@${version}`;
	if (isUrlSource(source)) return `${source.split("#")[0]}#${version}`;
	return `${stripVersionSuffix(packageName)}@${version}`;
}

/**
 * Unpinned form of a plugin source: the npm name, alias or URL without the
 * version or ref a `downgrade`/versioned `upgrade` pinned. Local (`file:`)
 * and other sources are returned unchanged. The registry name may itself be
 * version-qualified (`load plugin foo@0.9.0`), so the npm name comes from the
 * source with its version stripped, never from the registry name.
 */
function unpinnedSource(source: string): string {
	if (isLocalSource(source)) return source;
	const alias = parseNpmAliasSource(source);
	if (alias) return `${alias.alias}@npm:${alias.real}`;
	if (isUrlSource(source)) return source.split("#")[0];
	const bare = stripVersionSuffix(source);
	return NPM_PACKAGE_NAME.test(bare) ? bare : source;
}

/**
 * Install target for a plain `upgrade plugin <name>`: the latest release
 * (or the default ref of a URL source), never a version pinned earlier.
 */
function latestInstallTarget(source: string): string {
	if (isLocalSource(source)) return source;
	const base = unpinnedSource(source);
	if (parseNpmAliasSource(base) || NPM_PACKAGE_NAME.test(base)) {
		return `${base}@latest`;
	}
	return base;
}

/**
 * Local sources (`file:` specs, paths, tarballs such as `my-plugin.tgz`) are
 * reinstalled as stored: they have no registry version to move to.
 */
function isLocalSource(source: string): boolean {
	// URL/Git sources are never local, even when a ref ends in `.tgz`.
	if (parseNpmAliasSource(source) || isUrlSource(source)) return false;
	return (
		source.startsWith("file:") ||
		/^(\.{1,2}|~)?[\\/]/.test(source) ||
		/^[a-z]:[\\/]/i.test(source) ||
		ARCHIVE_SUFFIX.test(source)
	);
}

/**
 * Flags for every npm command run on the plugin store. They include every
 * dependency type explicitly so a user's npm config (`omit=dev`,
 * `omit=optional`, `production=true`, `NODE_ENV=production`) can never make
 * npm prune plugins the store manifest lists in those fields: `--include`
 * takes precedence over `--omit`. `--legacy-peer-deps=false` overrides a
 * user's `legacy-peer-deps=true`, under which npm ignores peerDependencies
 * entirely and could prune plugins kept only as required peers.
 */
const STORE_NPM_FLAGS = [
	"--include=prod",
	"--include=dev",
	"--include=optional",
	"--include=peer",
	"--legacy-peer-deps=false",
];

/**
 * npm package-name check, following validate-npm-package-name's rules for
 * legacy names: an optional `@scope/` then a name, each URL-safe
 * (`encodeURIComponent` leaves it unchanged), and the whole name not starting
 * with `.` or `_` (so `@scope/_plugin` and `@scope/.plugin` are valid). The
 * segments `.` and `..` are rejected too: the name becomes a path under
 * node_modules, so traversal must never pass.
 */
const NPM_PACKAGE_NAME = {
	test(name: string): boolean {
		if (!name || name.trim() !== name) return false;
		if (name.startsWith(".") || name.startsWith("_")) return false;
		const m = /^(?:@([^/]+)\/)?([^/]+)$/.exec(name);
		if (!m) return false;
		const segments = [m[1], m[2]].filter((x): x is string => x !== undefined);
		return segments.every(
			(seg) =>
				seg !== "." &&
				seg !== ".." &&
				seg.toLowerCase() !== "node_modules" &&
				encodeURIComponent(seg) === seg,
		);
	},
};

/**
 * Parse an npm alias spec `alias@npm:real[@range]` (either side may be scoped).
 */
function parseNpmAliasSource(
	source: string,
): { alias: string; real: string } | null {
	const idx = source.indexOf("@npm:", 1);
	if (idx <= 0) return null;
	const alias = source.slice(0, idx);
	if (!NPM_PACKAGE_NAME.test(alias)) return null;
	const rest = source.slice(idx + "@npm:".length);
	const real = stripVersionSuffix(rest);
	return real ? { alias, real } : null;
}

/**
 * Strip an `@version` / `@npm:...` suffix from a package spec, keeping a
 * leading scope: `foo@1.2.3` -> `foo`, `@s/foo@1` -> `@s/foo`.
 */
function stripVersionSuffix(spec: string): string {
	const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
	return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * Whether a store package is already registered, also under a version-pinned
 * or aliased registration (`load plugin foo@1.2.3` registers `foo@1.2.3`).
 */
function isStorePackageRegistered(packageName: string): boolean {
	if (isPluginRegistered(packageName)) return true;
	return getRegisteredPlugins().some(
		(p) => stripVersionSuffix(p.name) === packageName,
	);
}

/**
 * npm source to record for a store package: its directory name, or an alias
 * spec `dir@npm:real` when package.json names a different package.
 */
function storePackageSource(pluginsDir: string, packageName: string): string {
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(
				join(
					pluginsDir,
					"node_modules",
					...packageName.split("/"),
					"package.json",
				),
				"utf-8",
			).replace(/^\uFEFF/, ""),
		);
		const name =
			typeof pkg === "object" && pkg !== null && "name" in pkg
				? pkg.name
				: undefined;
		if (typeof name === "string" && name.length > 0 && name !== packageName)
			return `${packageName}@npm:${name}`;
	} catch {
		// fall back to the directory name
	}
	return packageName;
}

/**
 * The dependency spec under which the plugin store installed a package, read
 * from `<pluginsDir>/package.json`. When several dependency fields list the
 * package, a non-registry spec wins (fail closed): npm's field precedence
 * differs between fields and versions, so a local spec in any field means the
 * plugin may be local. `unknown` when the manifest is missing, malformed or
 * unreadable, or does not list the package: its source cannot be known.
 */
function storeDependencySpec(
	pluginsDir: string,
	packageName: string,
): { kind: "spec"; spec: string } | { kind: "unknown" } {
	let pkg: unknown;
	try {
		pkg = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
	} catch {
		return { kind: "unknown" };
	}
	if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg))
		return { kind: "unknown" };
	let first: string | undefined;
	for (const field of [
		"optionalDependencies",
		"dependencies",
		"devDependencies",
		"peerDependencies",
	]) {
		const deps: unknown = Reflect.get(pkg, field);
		if (typeof deps !== "object" || deps === null) continue;
		const spec: unknown = Reflect.get(deps, packageName);
		if (typeof spec !== "string") continue;
		if (!isRegistrySpec(spec)) return { kind: "spec", spec };
		first ??= spec;
	}
	return first === undefined
		? { kind: "unknown" }
		: { kind: "spec", spec: first };
}

/**
 * Whether an npm dependency spec resolves through the npm registry: a version,
 * range or dist-tag, or an `npm:` alias. File, directory, tarball, URL and git
 * specs are not.
 */
function isRegistrySpec(spec: string): boolean {
	const s = spec.trim();
	if (/^npm:/i.test(s)) return true;
	if (s.includes(":") || s.includes("/") || s.includes("\\")) return false;
	// npm treats a spec starting with "." (".", "..", ".local-plugin") as a path.
	if (s.startsWith(".")) return false;
	if (ARCHIVE_SUFFIX.test(s)) return false;
	// Versions, ranges, and dist-tags (URI-safe punctuation like "next!" or "canary(1)").
	return /^[\w.^~<>=|*+!'()\s-]*$/.test(s);
}

/**
 * Whether npm installs a package from `spec` as a copy in the store, together
 * with its dependencies: a registry spec or an archive (a `.tgz`/`.tzst`/
 * `.tar`/`.tar.gz`/`.tar.zst` file or URL). Anything else (a directory, Git, an unrecognised
 * shape) is not positively classified, so the store guard treats it as
 * unregistered (fail safe).
 */
function installsDependencies(spec: string): boolean {
	if (isRegistrySpec(spec)) return true;
	const s = spec.trim();
	if (/^git(?:\+[a-z]+)?:|^(?:github|gitlab|bitbucket|gist):/i.test(s))
		return false;
	if (!ARCHIVE_SUFFIX.test(s)) return false;
	// A URL has no whitespace and its path ends before `?`/`#`; a filesystem
	// path may contain spaces (`file:../plugin builds/qa-a.tgz`).
	if (/^https?:\/\//i.test(s)) return /^https?:\/\/[^\s#?]+$/i.test(s);
	return /^(?:file:|\.{0,2}\/)[^#?]+$/i.test(s);
}

/**
 * Adopt a limbo plugin (#1049): one present in the plugin store
 * (`plugins/node_modules`) but missing from the registry (`plugins.json`).
 * Startup loading scans the store, so such a plugin works; registering it with
 * its npm source lets the registry-driven verbs (upgrade, downgrade, sync)
 * manage it. Returns true when the plugin was adopted.
 */
function adoptLimboPlugin(
	logger: Logger,
	pluginsDir: string,
	packageName: string,
): boolean {
	if (isStorePackageRegistered(packageName)) return false;
	// Same detection as startup loading/sync: only a real c8ctl plugin
	// (with a c8ctl-plugin marker file) found by scanning the store is adopted,
	// so transitive deps and traversal names like "../foo" are never registered.
	if (!scanInstalledPlugins(join(pluginsDir, "node_modules")).has(packageName))
		return false;
	// A plugin the store installed from a file, tarball, URL or git source
	// must keep that source: adopting it under its bare name would make
	// upgrade/downgrade/sync install the npm package of the same name.
	const dep = storeDependencySpec(pluginsDir, packageName);
	if (dep.kind === "unknown") {
		logger.warn(
			`Plugin ${packageName} is not in the registry and its install source is unknown (store manifest ${join(pluginsDir, "package.json")} is missing, unreadable, malformed or does not list it); not adopting it. Run "c8ctl load plugin" with its source to register it again.`,
		);
		return false;
	}
	if (!isRegistrySpec(dep.spec)) {
		logger.warn(
			`Plugin ${packageName} is not in the registry and was installed from a non-registry source; not adopting it. To register it again, run "c8ctl unload plugin ${packageName} --force", then "c8ctl load plugin --from <source>".`,
		);
		return false;
	}
	addPluginToRegistry(packageName, storePackageSource(pluginsDir, packageName));
	logger.info(`Adopted unregistered plugin ${packageName} into the registry`, {
		essential: true,
	});
	return true;
}

/**
 * Remove `name` from every dependency field of the store manifest. Best
 * effort: a missing or malformed manifest is left as is.
 */
function dropStoreManifestEntry(pluginsDir: string, name: string): void {
	const manifestPath = join(pluginsDir, "package.json");
	try {
		const raw = readFileSync(manifestPath, "utf-8").replace(/^\uFEFF/, "");
		const pkg: unknown = JSON.parse(raw);
		if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) return;
		let changed = false;
		for (const field of [
			"dependencies",
			"optionalDependencies",
			"devDependencies",
			"peerDependencies",
			"peerDependenciesMeta",
		]) {
			const deps: unknown = Reflect.get(pkg, field);
			if (typeof deps !== "object" || deps === null) continue;
			if (Object.hasOwn(deps, name)) {
				Reflect.deleteProperty(deps, name);
				changed = true;
			}
		}
		if (changed)
			writeFileSync(manifestPath, `${JSON.stringify(pkg, null, 2)}\n`);
	} catch {
		// leave the manifest as is
	}
}

/**
 * The store directories npm keeps whichever registered plugin an unnamed
 * source replaces: those still needed when any single one of them goes.
 */
function neededWhicheverPluginIsReplaced(pluginsDir: string): Set<string> {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	let needed: Set<string> | undefined;
	for (const name of scanInstalledPlugins(nodeModulesPath)) {
		if (!isStorePackageRegistered(name)) continue;
		const keptWithout = storeDirsNeededByRegisteredPlugins(pluginsDir, name);
		needed =
			needed === undefined
				? keptWithout
				: new Set([...needed].filter((dir) => keptWithout.has(dir)));
	}
	return needed ?? new Set();
}

/**
 * Refuse to modify the shared plugin store while it holds unregistered
 * (limbo) plugins: an npm install or uninstall reconciles the whole store and
 * could remove or replace them. `target` is the plugin the operation
 * installs, replaces or removes: it is never itself blocking. With `force`
 * the operation goes ahead after a warning. A plugin that a registered
 * plugin depends on does not block: npm keeps it. Dependencies of `target`, or
 * of `replaces` (a plugin the operation may replace), do not count. A
 * `replaces` of null means the source does not name its package, so it may
 * replace any registered plugin: a dependency stays exempt only when npm
 * keeps it whichever registered plugin is replaced (another one needs it).
 */
function assertNoUnknownSourcePlugins(
	logger: Logger,
	pluginsDir: string,
	force: boolean | undefined,
	target?: string,
	replaces: string | null | undefined = target,
): void {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	const installed = scanInstalledPlugins(nodeModulesPath);
	let blocking = [...installed].filter(
		(name) => name !== target && !isStorePackageRegistered(name),
	);
	if (blocking.length > 0) {
		// A dependency of a registered plugin is one npm needs and keeps.
		const needed =
			replaces === null
				? neededWhicheverPluginIsReplaced(pluginsDir)
				: storeDirsNeededByRegisteredPlugins(pluginsDir, replaces);
		blocking = blocking.filter(
			(name) => !needed.has(join(nodeModulesPath, ...name.split("/"))),
		);
	}
	if (blocking.length === 0) return;
	const list = blocking.join(", ");
	if (force) {
		logger.warn(
			`Modifying the plugin store although it holds unregistered plugin(s) ${list} (--force): npm may remove or replace them.`,
		);
		return;
	}
	logger.info(
		`Register each one with "c8ctl load plugin <name>" (or "c8ctl load plugin --from <source>"), remove it with "c8ctl unload plugin <name> --force", or pass --force to proceed anyway.`,
		{ essential: true },
	);
	throw new Error(
		`Not modifying the plugin store: it holds unregistered plugin(s) ${list}, which npm could remove or replace.`,
	);
}

/**
 * List installed plugins
 */
export const listPluginsCommand = defineCommand(
	"list",
	"plugin",
	async (ctx, _flags, _args) => {
		const { logger } = ctx;

		try {
			// `--between` filters on the install date, the only date a plugin has.
			let range: { from?: string; to?: string } | null = null;
			if (ctx.between) {
				if (
					ctx.dateField &&
					!["installedat", "installed at"].includes(ctx.dateField.toLowerCase())
				) {
					throw new Error(
						`Invalid --dateField '${ctx.dateField}' for plugins. Valid: installedAt`,
					);
				}
				range = parseBetween(ctx.between);
				if (!range) {
					throw new Error(
						"Invalid --between value. Expected format: <from>..<to> (e.g. 2024-01-01..2024-12-31, ISO 8601 datetimes, or open-ended: ..2024-12-31 or 2024-01-01..)",
					);
				}
			}

			// Get plugins from registry (local source of truth)
			const registeredPlugins = getRegisteredPlugins();

			// Check global plugins directory
			const pluginsDir = ensurePluginsDir();
			const nodeModulesPath = join(pluginsDir, "node_modules");
			// Immutable snapshot: several registrations (`foo`, `foo@1.0.0`)
			// may share one store directory, so it must not shrink while rows
			// are built. Limbo entries are tracked separately.
			const installedPlugins: ReadonlySet<string> =
				scanInstalledPlugins(nodeModulesPath);
			const registeredStoreNames = new Set<string>();

			// Build unified list with status
			const plugins: Array<{
				Name: string;
				Version: string;
				Status: string;
				Source: string;
				"Installed At": string;
			}> = [];
			// Install timestamps (ms) for filtering and chronological sorting.
			const installedAtMs = new Map<string, number>();

			// Registered packages on disk that are not c8ctl plugins:
			// sync cannot fix them, so they get their own advice.
			const notPlugins: string[] = [];

			// Add registered plugins
			for (const plugin of registeredPlugins) {
				// A pinned or aliased registration (`foo@1`, `alias@npm:real@1`)
				// is installed under its bare name.
				const storeName = stripVersionSuffix(plugin.name);
				const isInstalled = installedPlugins.has(storeName);
				const onDiskNotPlugin =
					!isInstalled && existsSync(join(nodeModulesPath, storeName));
				if (onDiskNotPlugin) notPlugins.push(plugin.name);
				const installStatus = isInstalled
					? "✓ Installed"
					: onDiskNotPlugin
						? "⚠ Not a c8ctl plugin"
						: "⚠ Not installed";
				const installedVersion = isInstalled
					? getInstalledPluginVersion(nodeModulesPath, storeName)
					: null;
				const sourceVersion = getVersionFromSource(plugin.source, plugin.name);
				installedAtMs.set(plugin.name, new Date(plugin.installedAt).getTime());

				plugins.push({
					Name: plugin.name,
					Version: installedVersion ?? sourceVersion ?? "Unknown",
					Status: installStatus,
					Source: plugin.source,
					"Installed At": new Date(plugin.installedAt).toLocaleString(),
				});

				registeredStoreNames.add(storeName);
			}

			// Add any plugins installed but not in registry
			for (const name of installedPlugins) {
				if (registeredStoreNames.has(name)) continue;
				plugins.push({
					Name: name,
					Version:
						getInstalledPluginVersion(nodeModulesPath, name) ?? "Unknown",
					Status: "⚠ Not in registry (limbo)",
					Source: "Unknown",
					"Installed At": "Unknown",
				});
			}

			if (plugins.length === 0) {
				logger.info("No c8ctl plugins installed", { essential: true });
				return;
			}

			let rows = plugins;
			if (range) {
				const from = range.from ? new Date(range.from).getTime() : -Infinity;
				const to = range.to ? new Date(range.to).getTime() : Infinity;
				rows = rows.filter((p) => {
					const at = installedAtMs.get(p.Name);
					return at !== undefined && at >= from && at <= to;
				});
			}
			const sortKey = ctx.sortBy?.toLowerCase().replace(/\s+/g, "");
			if (sortKey === "installedat") {
				const dir = ctx.sortOrder === "desc" ? -1 : 1;
				rows = [...rows].sort((a, b) => {
					const va = installedAtMs.get(a.Name);
					const vb = installedAtMs.get(b.Name);
					if (va === undefined) return 1;
					if (vb === undefined) return -1;
					return (va - vb) * dir;
				});
			} else {
				rows = sortTableData(rows, ctx.sortBy, logger, ctx.sortOrder);
			}
			if (!ctx.all && ctx.limit !== undefined) {
				rows = rows.slice(0, ctx.limit);
			}

			// Check if there are sync issues
			const needsSync = plugins.some(
				(p) =>
					p.Status !== "✓ Installed" && p.Status !== "⚠ Not a c8ctl plugin",
			);

			logger.table(rows);

			if (needsSync) {
				logger.info("");
				logger.info(
					'Some plugins are out of sync. Run "c8ctl sync plugins" to synchronize your plugins',
				);
			}

			for (const name of notPlugins) {
				logger.info("");
				logger.info(
					`${notAPluginMessage(name)}. Remove it with "c8ctl unload plugin ${name}"`,
				);
			}

			// Surface load-time plugin collisions inline (#363). The full
			// breakdown lives in `c8ctl doctor plugin`; we only summarise
			// here so users notice from the verb they reach for first.
			// Emitted via `logger.warn` (stderr) so the JSON shape of
			// `list plugin --json` (a plain array) stays unchanged.
			const collisions = getPluginCollisions();
			if (collisions.length > 0) {
				const commandCollisions = collisions.filter(
					(c) => c.kind === "command-name",
				).length;
				const nameCollisions = collisions.filter(
					(c) => c.kind === "plugin-name",
				).length;
				const parts: string[] = [];
				if (commandCollisions > 0) {
					parts.push(
						`${commandCollisions} command-name collision${commandCollisions === 1 ? "" : "s"}`,
					);
				}
				if (nameCollisions > 0) {
					parts.push(
						`${nameCollisions} plugin-name collision${nameCollisions === 1 ? "" : "s"}`,
					);
				}
				logger.warn(
					`${parts.join(", ")} detected at load time. Run "c8ctl doctor plugin" for details.`,
				);
			}
		} catch (error) {
			handleCommandError(logger, "Failed to list plugins", error);
		}
	},
);

/**
 * Sync plugins - synchronize registry with actual installations
 * Registry has precedence - plugins are installed to global directory
 */
export const syncPluginsCommand = defineCommand(
	"sync",
	"plugin",
	async (ctx, flags, _args) => {
		const { logger } = ctx;

		// Get global plugins directory
		const pluginsDir = ensurePluginsDir();
		const nodeModulesPath = join(pluginsDir, "node_modules");

		logger.info("Starting plugin synchronization...");
		logger.info("");

		// Adopt limbo plugins (installed in the store, missing from the
		// registry) so they are synced like any registered plugin (#1049)
		for (const name of scanInstalledPlugins(nodeModulesPath)) {
			adoptLimboPlugin(logger, pluginsDir, name);
		}
		assertNoUnknownSourcePlugins(logger, pluginsDir, flags.force);

		// Get registered plugins (local source of truth)
		const registeredPlugins = getRegisteredPlugins();

		if (registeredPlugins.length === 0) {
			logger.info("No plugins registered. Nothing to sync.");
			return;
		}

		logger.info(`Found ${registeredPlugins.length} registered plugin(s):`);
		for (const plugin of registeredPlugins) {
			logger.info(`  - ${plugin.name} (${plugin.source})`);
		}
		logger.info("");

		let syncedCount = 0;
		let failedCount = 0;
		const failures: Array<{ plugin: string; error: string }> = [];

		// Process each registered plugin
		for (const plugin of registeredPlugins) {
			logger.info(`Syncing ${plugin.name}...`);

			try {
				// Check if plugin is installed in global directory
				const packageDir = join(
					nodeModulesPath,
					stripVersionSuffix(plugin.name),
				);
				const isInstalled = existsSync(packageDir);

				if (isInstalled) {
					logger.info(
						`  ✓ ${plugin.name} is already installed, attempting rebuild...`,
					);

					// Try npm rebuild first
					try {
						npm({
							args: [
								"rebuild",
								plugin.name,
								"--prefix",
								pluginsDir,
								...STORE_NPM_FLAGS,
							],
							stdio: "pipe",
						});
						if (!isC8ctlPluginPackage(packageDir)) {
							throw new NotAPluginError(plugin.name);
						}
						logger.success(`  ✓ ${plugin.name} rebuilt successfully`);
						syncedCount++;
						continue;
					} catch (rebuildError) {
						if (rebuildError instanceof NotAPluginError) throw rebuildError;
						logger.info(`  ⚠ Rebuild failed, attempting fresh install...`);
					}
				} else {
					logger.info(`  ⚠ ${plugin.name} not found, installing...`);
				}

				// Fresh install
				try {
					// The reinstall replaces this plugin: it is never itself blocking.
					assertNoUnknownSourcePlugins(
						logger,
						pluginsDir,
						flags.force,
						stripVersionSuffix(plugin.name),
					);
					npm({
						args: [
							"install",
							toNpmInstallSpec(plugin.source),
							"--prefix",
							pluginsDir,
							...STORE_NPM_FLAGS,
						],
						stdio: "inherit",
					});
					if (!isC8ctlPluginPackage(packageDir)) {
						throw new NotAPluginError(plugin.name);
					}
					logger.success(`  ✓ ${plugin.name} installed successfully`);
					syncedCount++;
				} catch (installError) {
					logger.error(`  ✗ Failed to install ${plugin.name}`);
					failedCount++;
					failures.push({
						plugin: plugin.name,
						error:
							installError instanceof Error
								? installError.message
								: String(installError),
					});
				}
			} catch (error) {
				logger.error(`  ✗ Failed to sync ${plugin.name}`);
				failedCount++;
				failures.push({
					plugin: plugin.name,
					error: error instanceof Error ? error.message : String(error),
				});
			}

			logger.info("");
		}

		// Summary
		logger.info("Synchronization complete:");
		logger.info(`  ✓ Synced: ${syncedCount} plugin(s)`);

		if (failedCount > 0) {
			logger.info(`  ✗ Failed: ${failedCount} plugin(s)`, { essential: true });
			logger.info("", { essential: true });
			logger.info("Failed plugins:", { essential: true });
			for (const failure of failures) {
				logger.error(`  - ${failure.plugin}: ${failure.error}`);
			}
			logger.info("", { essential: true });
			const syncError = new Error(
				failures.map((f) => `${f.plugin}: ${f.error}`).join("; "),
			);
			handleCommandError(
				logger,
				`Failed to sync ${failedCount} plugin(s)`,
				syncError,
				[
					'Check network connectivity and verify plugin sources are accessible. You may need to remove failed plugins from the registry with "c8ctl unload plugin <name>"',
				],
			);
		}

		logger.success("All plugins synced successfully!");
	},
);

/**
 * Upgrade a plugin to the latest version or a specific version
 */
export const upgradePluginCommand = defineCommand(
	"upgrade",
	"plugin",
	async (ctx, flags, args) => {
		const { logger } = ctx;
		const packageName = args.package;
		const version = args.version;

		if (!packageName) {
			throw new Error(
				"Package name required. Usage: c8ctl upgrade plugin <package-name> [version]",
			);
		}

		const pluginsDir = ensurePluginsDir();

		// A limbo plugin (in the store, not in the registry) is adopted (#1049)
		adoptLimboPlugin(logger, pluginsDir, packageName);

		// Check if plugin is registered
		if (!isPluginRegistered(packageName)) {
			logger.info('Run "c8ctl list plugins" to see installed plugins', {
				essential: true,
			});
			throw new Error(`Plugin "${packageName}" is not registered.`);
		}
		assertNoUnknownSourcePlugins(
			logger,
			pluginsDir,
			flags.force,
			stripVersionSuffix(packageName),
		);

		const pluginEntry = getPluginEntry(packageName);

		const source = pluginEntry?.source ?? packageName;

		// Versioned upgrade needs to respect source type
		// File-based plugins do not have a version selector in npm install syntax
		if (version && /^file:/i.test(source)) {
			logger.info(`Plugin source is: ${source}`, { essential: true });
			logger.info(
				'Use "c8ctl load plugin --from <file-url>" after checking out the desired plugin version in your local source directory',
				{ essential: true },
			);
			throw new Error(
				`Cannot upgrade file-based plugin "${packageName}" to a specific version.`,
			);
		}

		const installTarget = resolveInstallTarget(source, packageName, version);

		try {
			logger.info(
				`Upgrading plugin: ${packageName} to ${version || "latest"}...`,
			);

			// Uninstall current version
			npm({
				args: [
					"uninstall",
					packageName,
					"--prefix",
					pluginsDir,
					...STORE_NPM_FLAGS,
				],
				stdio: "pipe",
			});

			// Install new version while respecting source type
			npm({
				args: [
					"install",
					toNpmInstallSpec(installTarget),
					"--prefix",
					pluginsDir,
					...STORE_NPM_FLAGS,
				],
				stdio: "inherit",
			});

			// Record the source: the pinned target for a versioned upgrade,
			// the unpinned base otherwise, so an earlier pin is dropped.
			addPluginToRegistry(
				packageName,
				version ? installTarget : unpinnedSource(source),
			);

			// Clear plugin cache
			clearLoadedPlugins();

			// An upgrade can land on a release that raised its host floor — the
			// same check as in `load plugin`, reported before success for the same
			// reason.
			assertHostCompatible({ logger, pluginsDir, pluginName: packageName });

			logger.success("Plugin upgraded successfully", packageName);
			logger.info("Plugin will be available on next command execution");
		} catch (error) {
			handleCommandError(logger, "Failed to upgrade plugin", error, [
				"Check network connectivity and verify the package/version exists",
			]);
		}
	},
);

/**
 * Downgrade a plugin to a specific version
 */
export const downgradePluginCommand = defineCommand(
	"downgrade",
	"plugin",
	async (ctx, flags, args) => {
		const { logger } = ctx;
		const packageName = args.package;
		const version = args.version;

		if (!packageName || !version) {
			throw new Error(
				"Package name and version required. Usage: c8ctl downgrade plugin <package-name> <version>",
			);
		}

		const pluginsDir = ensurePluginsDir();

		// A limbo plugin (in the store, not in the registry) is adopted (#1049)
		adoptLimboPlugin(logger, pluginsDir, packageName);

		// Check if plugin is registered
		if (!isPluginRegistered(packageName)) {
			logger.info('Run "c8ctl list plugins" to see installed plugins', {
				essential: true,
			});
			throw new Error(`Plugin "${packageName}" is not registered.`);
		}
		assertNoUnknownSourcePlugins(
			logger,
			pluginsDir,
			flags.force,
			stripVersionSuffix(packageName),
		);

		const pluginEntry = getPluginEntry(packageName);

		const source = pluginEntry?.source ?? packageName;

		// Downgrade needs to respect the plugin source
		// File-based plugins do not have a version selector in npm install syntax
		if (/^file:/i.test(source)) {
			logger.info(`Plugin source is: ${source}`, { essential: true });
			logger.info(
				'Use "c8ctl load plugin --from <file-url>" after checking out the desired plugin version in your local source directory',
				{ essential: true },
			);
			throw new Error(
				`Cannot downgrade file-based plugin "${packageName}" by version.`,
			);
		}

		const installTarget = resolveInstallTarget(source, packageName, version);

		try {
			logger.info(
				`Downgrading plugin: ${packageName} to version ${version}...`,
			);

			// Uninstall current version
			npm({
				args: [
					"uninstall",
					packageName,
					"--prefix",
					pluginsDir,
					...STORE_NPM_FLAGS,
				],
				stdio: "pipe",
			});

			// Install specific version while respecting source type
			npm({
				args: [
					"install",
					toNpmInstallSpec(installTarget),
					"--prefix",
					pluginsDir,
					...STORE_NPM_FLAGS,
				],
				stdio: "inherit",
			});

			// Update registry with new source
			addPluginToRegistry(packageName, installTarget);

			// Clear plugin cache
			clearLoadedPlugins();

			// Deliberately pinning an older release is the likeliest way to land on
			// one built for an older c8ctl, so this is the highest-yield place for
			// the check — same contract as `load` and `upgrade`.
			assertHostCompatible({ logger, pluginsDir, pluginName: packageName });

			logger.success("Plugin downgraded successfully", packageName);
			logger.info("Plugin will be available on next command execution");
		} catch (error) {
			handleCommandError(logger, "Failed to downgrade plugin", error, [
				"Check network connectivity and verify the version exists",
			]);
		}
	},
);

/**
 * Initialize a new plugin project with TypeScript template
 */
export const initPluginCommand = defineCommand(
	"init",
	"plugin",
	async (ctx, _flags, args) => {
		const { logger } = ctx;
		const { mkdirSync, writeFileSync } = await import("node:fs");

		const rawName = args.name || "myplugin";
		// Convention over configuration: plugin name is the suffix after 'c8ctl-plugin-'
		const pluginName = rawName.startsWith("c8ctl-plugin-")
			? rawName.slice("c8ctl-plugin-".length)
			: rawName;

		if (!pluginName) {
			logger.info("Example: c8ctl init plugin myplugin", { essential: true });
			throw new Error(
				'Plugin name cannot be empty. Provide a name suffix after "c8ctl-plugin-".',
			);
		}

		const dirName = `c8ctl-plugin-${pluginName}`;

		// The scaffold's package.json uses `pluginName` as its npm package name.
		// Its generated directory name is longer, but remains below filesystem
		// component limits because this suffix is ASCII and capped at 214 chars.
		const { builtinModules } = await import("node:module");
		const reservedNames = new Set(["node_modules", "favicon.ico"]);
		const invalidPackageName =
			!/^[a-z0-9][a-z0-9._-]*$/.test(pluginName) ||
			pluginName.length > 214 ||
			reservedNames.has(pluginName) ||
			builtinModules.includes(pluginName);
		if (invalidPackageName) {
			logger.info("Example: c8ctl init plugin my-plugin", { essential: true });
			throw new Error(
				`Invalid plugin name "${rawName}": "${pluginName}" is not a valid npm package name. Use only lowercase letters, digits, "-", "." and "_", start with a letter or digit, and avoid reserved names such as "node_modules" or Node.js built-in module names.`,
			);
		}

		const pluginDir = resolve(process.cwd(), dirName);

		// Check if directory already exists
		if (existsSync(pluginDir)) {
			logger.info("Choose a different name or remove the existing directory", {
				essential: true,
			});
			throw new Error(`Directory "${dirName}" already exists.`);
		}

		try {
			logger.info(`Creating plugin: ${dirName}...`);

			const templateVars = { PLUGIN_NAME: pluginName, PLUGIN_DIR: dirName };

			// Create plugin directory
			mkdirSync(pluginDir, { recursive: true });

			// Create package.json
			writeFileSync(
				join(pluginDir, "package.json"),
				renderTemplate("package.json", templateVars),
			);

			// Create tsconfig.json
			writeFileSync(
				join(pluginDir, "tsconfig.json"),
				getTemplate("tsconfig.json.template"),
			);

			// Create src directory
			mkdirSync(join(pluginDir, "src"), { recursive: true });

			// Create root c8ctl-plugin.js entry point
			writeFileSync(
				join(pluginDir, "c8ctl-plugin.js"),
				getTemplate("c8ctl-plugin.js"),
			);

			// Create c8ctl-plugin.ts
			writeFileSync(
				join(pluginDir, "src", "c8ctl-plugin.ts"),
				renderTemplate("c8ctl-plugin.ts", templateVars),
			);

			// Create README.md
			const readme = renderTemplate("README.md", templateVars);

			writeFileSync(join(pluginDir, "README.md"), readme);

			// Create AGENTS.md
			const agents = getTemplate("AGENTS.md");

			writeFileSync(join(pluginDir, "AGENTS.md"), agents);

			// Create .gitignore (stored as 'gitignore' to survive npm publish)
			writeFileSync(join(pluginDir, ".gitignore"), getTemplate("gitignore"));

			logger.success("Plugin scaffolding created successfully!");
			const nextSteps = renderTemplate(
				"init-plugin-next-steps.txt",
				templateVars,
			);
			for (const line of nextSteps.split("\n")) {
				logger.info(line);
			}
		} catch (error) {
			handleCommandError(logger, "Failed to create plugin", error);
		}
	},
);

/**
 * Doctor — surface plugin-loading collisions detected at startup
 * (#363). The loader applies first-registration-wins for both
 * plugin-name collisions (two packages sharing `package.json#name`)
 * and command-name collisions (two plugins exporting the same
 * command). Both are logged at warn level when they happen, but a
 * user who didn't see those warnings has no way to discover what was
 * dropped. `c8ctl doctor plugin` re-renders that diagnostic on
 * demand.
 *
 * The output is two sections:
 *   1. Loaded plugins, with the command names that survived
 *      duplicate-name rejection.
 *   2. Detected collisions, with kind, winner, loser, and (for
 *      command-name collisions) the affected command.
 *
 * Exit code is always 0 — the doctor reports state, it doesn't
 * enforce policy. Returning non-zero would interfere with scripted
 * use (e.g. piping into `jq` under `--json`).
 */
export const doctorPluginCommand = defineCommand(
	"doctor",
	"plugin",
	async (ctx, _flags, _args) => {
		const { logger } = ctx;
		// The text report is the command's answer, so --quiet keeps it.
		const say = (message: string) => logger.info(message, { essential: true });

		const loaded = getLoadedPluginSummaries();
		const collisions = getPluginCollisions();
		const incompatible = getPluginIncompatibilities();
		const flagCollisions = getPluginFlagCollisions();

		if (logger.mode === "json") {
			logger.json({ loaded, collisions, incompatible, flagCollisions });
			return;
		}

		if (loaded.length === 0) {
			say("No plugins loaded.");
		} else {
			say(`Loaded plugins (${loaded.length}):`);
			logger.table(
				loaded.map((p) => ({
					Plugin: p.name,
					Commands: p.commands.length === 0 ? "(none)" : p.commands.join(", "),
					Requires: p.requires ?? "—",
				})),
			);
		}

		if (incompatible.length > 0) {
			say("");
			say(`Incompatible with this c8ctl (${incompatible.length}):`);
			logger.table(
				incompatible.map((i) => ({
					Plugin: i.plugin,
					Version: i.pluginVersion,
					Requires: i.required,
					Running: i.running,
				})),
			);
			say("");
			say(
				"These plugins are installed and still listed in help, but their commands refuse to run: " +
					"the c8ctl they declare (engines.c8ctl) is not the one you have. If one of their command " +
					"names appears above under a different plugin, that plugin has taken it over and it works.",
			);
			say(
				`To resolve: upgrade c8ctl with ${upgradeCommand("latest")} Or install a plugin ` +
					"release that supports this version. See docs/plugins.md for the requirement contract.",
			);
		}

		// Author-facing: a plugin flag named like a c8ctl global can never be
		// delivered to the plugin. Reported here once, on demand, instead of on
		// every invocation of the plugin command.
		if (flagCollisions.length > 0) {
			say("");
			say(
				`Plugin flags that collide with c8ctl global flags (${flagCollisions.length}):`,
			);
			logger.table(
				flagCollisions.map((c) => ({
					Plugin: c.plugin,
					Command: c.command,
					Flag:
						c.kind === "short" ? `--${c.flag} (-${c.short})` : `--${c.flag}`,
					Effect:
						c.kind === "short"
							? `-${c.short} is a c8ctl alias and is ignored; --${c.flag} still works`
							: "reserved by c8ctl; never passed to the plugin (read it from ctx)",
				})),
			);
			say(
				"To resolve, in the plugin: rename a reserved flag; change or drop a reserved short alias. A required flag with a reserved name makes the command unusable.",
			);
		}

		if (collisions.length === 0) {
			say("");
			say(
				flagCollisions.length > 0
					? "No plugin name or command collisions detected."
					: "No plugin collisions detected.",
			);
			return;
		}

		say("");
		say(`Detected collisions (${collisions.length}):`);
		logger.table(
			collisions.map((c) => ({
				Kind: c.kind,
				Winner: c.winner,
				Loser: c.loser,
				Command: c.command ?? "—",
			})),
		);
		say("");
		say(
			"Resolution policy: first-registration-wins. The losing plugin's command (or the entire losing plugin, for plugin-name collisions) was dropped at load time.",
		);
		say(
			"To resolve: uninstall one of the colliding plugins, or ask the plugin author to rename. See docs/plugin-collisions.md for the full policy.",
		);
	},
);
