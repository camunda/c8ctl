/**
 * Plugin management commands
 */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import {
	c8ctl,
	ensurePluginsDir,
	getLogger,
	handleCommandError,
	type Logger,
	SilentError,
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
	isPluginRegistered,
	readHostRequirement,
	removePluginFromRegistry,
} from "../framework/index.ts";
import { npm } from "../utils/index.ts";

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
				assertNoUnknownSourcePlugins(pluginsDir);

				// Install from URL (file://, https://, git://, etc.)
				logger.info(`Loading plugin from: ${fromUrl}...`);
				npm({
					args: [
						"install",
						toNpmInstallSpec(fromUrl),
						"--prefix",
						pluginsDir,
						...STORE_NPM_FLAGS,
					],
					stdio: "inherit",
				});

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

				successDetail = fromUrl;
			} else {
				// Install from npm registry by package name
				if (!packageName)
					throw new Error("unreachable: packageName is required");

				// The installed directory is the spec without a version or alias
				// target: `foo@1`, `@s/foo@1` and `alias@npm:real@1` -> `alias`.
				assertNoUnknownSourcePlugins(
					pluginsDir,
					stripVersionSuffix(packageName),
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
			handleCommandError(logger, "Failed to load plugin", error, [
				"Check that the plugin name/URL is correct and you have network access if loading from a remote source",
			]);
		}
	},
);

/**
 * Check if a package has a c8ctl plugin file
 */
function hasPluginFile(packagePath: string): boolean {
	return (
		existsSync(join(packagePath, "c8ctl-plugin.js")) ||
		existsSync(join(packagePath, "c8ctl-plugin.ts"))
	);
}

/**
 * Check if a package is a valid c8ctl plugin
 */
function isValidPlugin(pkgPath: string): boolean {
	const pkgJsonPath = join(pkgPath, "package.json");
	if (!existsSync(pkgJsonPath)) return false;

	try {
		const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
		return hasPluginFile(pkgPath) && pkgJson.keywords?.includes("c8ctl");
	} catch {
		return false;
	}
}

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

	const packageName = getPackageName(sourcePath);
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
		if (!isValidPlugin(pkgPath)) continue;
		const name = getPackageName(pkgPath);
		if (name) {
			names.add(name);
		}
	}

	return names;
}

/**
 * Extract package name from URL or installed package
 * Tries to read package.json from installed package, falls back to URL parsing.
 * When existingNames is provided, prefers a newly installed plugin not in that set.
 */
function extractPackageNameFromUrl(
	url: string,
	pluginsDir: string,
	existingNames?: Set<string>,
): string {
	const sourcePackageName = getPackageNameFromSourceUrl(url);
	if (sourcePackageName) {
		return sourcePackageName;
	}

	// Try to scan node_modules to find the package by reading package.json
	try {
		const nodeModulesPath = join(pluginsDir, "node_modules");
		if (existsSync(nodeModulesPath)) {
			const dependencyNames = listTopLevelDependencies(pluginsDir);

			if (existingNames) {
				// Prefer the newly installed plugin (not present before install)
				for (const dependencyName of dependencyNames) {
					const pkgPath = resolvePackagePath(nodeModulesPath, dependencyName);
					const name = getPackageName(pkgPath);
					if (name && !existingNames.has(name) && isValidPlugin(pkgPath)) {
						return name;
					}
				}
			}

			// Fallback: return the first valid plugin found
			for (const dependencyName of dependencyNames) {
				const pkgPath = resolvePackagePath(nodeModulesPath, dependencyName);
				if (!isValidPlugin(pkgPath)) continue;
				const name = getPackageName(pkgPath);
				if (name) return name;
			}
		}
	} catch (_error) {
		// Fall through to URL-based name extraction
	}

	// Fallback: extract from URL pattern
	const match = url.match(/\/([^/]+?)(\.git)?$/);
	return match ? match[1] : url.replace(/[^a-zA-Z0-9-_@/]/g, "-");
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
		// An unregistered plugin the manifest does not vouch for is removed by
		// deleting its directory only: npm uninstall reconciles the whole store
		// and would prune other unknown-source plugins too.
		const directRemoval =
			!isRegistered &&
			storeDependencySpec(pluginsDir, packageName).kind === "unknown";
		if (!directRemoval) assertNoUnknownSourcePlugins(pluginsDir, packageName);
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
					if (hasPluginFile(packagePath)) {
						installedPlugins.add(packageNameWithScope);
					}
				});
		} catch {
			// Skip packages that can't be read
		}
	} else {
		// Regular package
		const packagePath = join(nodeModulesPath, entry);
		if (hasPluginFile(packagePath)) {
			installedPlugins.add(entry);
		}
	}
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
		source.startsWith("git@") ||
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
		return source;
	}

	// npm alias source (`alias@npm:real[@range]`): keep the alias and pin the
	// real package, so the install never fetches an unrelated `alias` package.
	// Checked before the URL test: an alias named `git` gives `git@npm:...`,
	// which would otherwise look like an SSH Git source.
	const alias = parseNpmAliasSource(source);
	if (alias) return `${alias.alias}@npm:${alias.real}@${version}`;
	if (isUrlSource(source)) return `${source.split("#")[0]}#${version}`;
	return `${packageName}@${version}`;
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

const NPM_PACKAGE_NAME =
	/^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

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
	if (/\.(tgz|tzst|tar|tar\.gz|tar\.zst)$/i.test(s)) return false;
	// Versions, ranges, and dist-tags (URI-safe punctuation like "next!" or "canary(1)").
	return /^[\w.^~<>=|*+!'()\s-]*$/.test(s);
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
			`Plugin ${packageName} is not in the registry and was installed from a non-registry source; not adopting it. Run "c8ctl load plugin --from <source>" to register it again.`,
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
 * Top-level store packages that are (transitive) dependencies of the given
 * known packages. Each dependency is resolved like Node does, relative to the
 * package that needs it (its own `node_modules`, then each enclosing one), so
 * a dependency satisfied by a nested copy never exempts an unrelated
 * top-level package of the same name. A dependency is only followed when the
 * resolved package's version satisfies the requested semver range: npm
 * replaces a copy that does not satisfy it, so a mismatched, unversioned or
 * non-semver (alias, file, git, URL) dependency fails closed. npm keeps the
 * packages reached this way as long as the package needing them stays, so
 * callers must pass only roots that survive the store mutation.
 */
function hoistedDependencies(
	pluginsDir: string,
	roots: readonly string[],
	excluded?: string,
): Set<string> {
	const nodeModules = join(pluginsDir, "node_modules");
	const topLevel = new Set<string>();
	// The mutation target may change or disappear, so nothing reached only
	// through it (even transitively) is kept for sure: never follow it.
	const excludedDir =
		excluded === undefined
			? undefined
			: join(nodeModules, ...excluded.split("/"));
	const visited = new Set<string>();
	const queue = roots.map((name) => join(nodeModules, ...name.split("/")));
	while (queue.length > 0) {
		const dir = queue.pop();
		if (dir === undefined) break;
		if (visited.has(dir)) continue;
		visited.add(dir);
		let pkg: unknown;
		try {
			pkg = JSON.parse(
				readFileSync(join(dir, "package.json"), "utf-8").replace(/^\uFEFF/, ""),
			);
		} catch {
			continue;
		}
		if (typeof pkg !== "object" || pkg === null) continue;
		// npm picks one spec when a name appears in several fields (optional
		// wins over regular), so a copy is only kept for sure when it satisfies
		// every spec listed for it.
		const specs = new Map<string, unknown[]>();
		const peerMeta: unknown = Reflect.get(pkg, "peerDependenciesMeta");
		for (const field of [
			"dependencies",
			"optionalDependencies",
			"peerDependencies",
		]) {
			const deps: unknown = Reflect.get(pkg, field);
			if (typeof deps !== "object" || deps === null) continue;
			for (const [dep, range] of Object.entries(deps)) {
				// npm leaves a package needed only by an optional peer edge
				// extraneous, so such an edge never keeps it in the store.
				if (field === "peerDependencies" && isOptionalPeer(peerMeta, dep))
					continue;
				const list = specs.get(dep) ?? [];
				list.push(range);
				specs.set(dep, list);
			}
		}
		for (const [dep, ranges] of specs) {
			if (!NPM_PACKAGE_NAME.test(dep)) continue;
			const resolved = resolveStoreDependency(nodeModules, dir, dep);
			if (resolved === undefined || resolved === excludedDir) continue;
			if (!ranges.every((range) => satisfiesDependency(resolved, range)))
				continue;
			if (resolved === join(nodeModules, ...dep.split("/"))) topLevel.add(dep);
			queue.push(resolved);
		}
	}
	return topLevel;
}

/** Whether `peerDependenciesMeta` marks `dep` as an optional peer. */
function isOptionalPeer(peerMeta: unknown, dep: string): boolean {
	if (typeof peerMeta !== "object" || peerMeta === null) return false;
	const meta: unknown = Reflect.get(peerMeta, dep);
	return (
		typeof meta === "object" &&
		meta !== null &&
		Reflect.get(meta, "optional") === true
	);
}

/**
 * Whether the installed store package `name` matches the spec the store
 * manifest requests for it (a semver range, or an `npm:real@range` alias whose
 * installed package is `real`). npm replaces a copy that does not match, so
 * anything that cannot be checked (dist-tag, file, git, URL) is false.
 */
function storeRootMatchesSpec(pluginsDir: string, name: string): boolean {
	const specs = storeRootSpecs(pluginsDir, name);
	// npm picks one field's spec when several list the package (and the
	// precedence differs between fields and versions), so the installed copy
	// is only kept for sure when it matches every listed spec.
	return (
		specs !== undefined &&
		specs.length > 0 &&
		specs.every((spec) => storeRootMatchesOneSpec(pluginsDir, name, spec))
	);
}

/**
 * Every spec the store manifest lists for `name` in a field that keeps it
 * installed. An optional peer edge does not (npm leaves a package needed only
 * by one extraneous), so it is skipped. `undefined` when the manifest is
 * missing, malformed or unreadable.
 */
function storeRootSpecs(
	pluginsDir: string,
	name: string,
): string[] | undefined {
	let pkg: unknown;
	try {
		pkg = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
	} catch {
		return undefined;
	}
	if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg))
		return undefined;
	const peerMeta: unknown = Reflect.get(pkg, "peerDependenciesMeta");
	const specs: string[] = [];
	for (const field of [
		"optionalDependencies",
		"dependencies",
		"devDependencies",
		"peerDependencies",
	]) {
		const deps: unknown = Reflect.get(pkg, field);
		if (typeof deps !== "object" || deps === null) continue;
		const spec: unknown = Reflect.get(deps, name);
		if (spec === undefined) continue;
		if (field === "peerDependencies" && isOptionalPeer(peerMeta, name))
			continue;
		// A non-string spec cannot be checked: fail closed.
		if (typeof spec !== "string") return [];
		specs.push(spec);
	}
	return specs;
}

/** Whether the installed store package `name` matches one manifest `spec`. */
function storeRootMatchesOneSpec(
	pluginsDir: string,
	name: string,
	spec: string,
): boolean {
	if (!isRegistrySpec(spec)) return false;
	const dir = join(pluginsDir, "node_modules", ...name.split("/"));
	let range = spec.trim();
	const alias = /^npm:(.+)$/i.exec(range);
	if (alias) {
		const target = alias[1];
		const real = stripVersionSuffix(target);
		range = target.slice(real.length + 1) || "*";
		try {
			const pkg: unknown = JSON.parse(
				readFileSync(join(dir, "package.json"), "utf-8").replace(/^\uFEFF/, ""),
			);
			if (
				typeof pkg !== "object" ||
				pkg === null ||
				Reflect.get(pkg, "name") !== real
			)
				return false;
		} catch {
			return false;
		}
	}
	return satisfiesDependency(dir, range === "" ? "*" : range);
}

/**
 * Whether the package in `dir` satisfies the semver `range` it was requested
 * with. Anything that cannot be checked (non-semver spec, unreadable or
 * missing version) is false: the caller fails closed.
 */
function satisfiesDependency(dir: string, range: unknown): boolean {
	if (
		typeof range !== "string" ||
		semver.validRange(range, { loose: true }) === null
	)
		return false;
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(dir, "package.json"), "utf-8").replace(/^\uFEFF/, ""),
		);
		const version =
			typeof pkg === "object" && pkg !== null
				? Reflect.get(pkg, "version")
				: undefined;
		return (
			typeof version === "string" &&
			semver.valid(version, { loose: true }) !== null &&
			// Same check as npm's dependency validator: loose, no prerelease
			// inclusion.
			semver.satisfies(version, range, { loose: true })
		);
	} catch {
		return false;
	}
}

/**
 * Directory a package at `fromDir` would load `dep` from: the nearest
 * `node_modules/<dep>` walking up from `fromDir`, never above the store's
 * top-level `node_modules`.
 */
function resolveStoreDependency(
	nodeModules: string,
	fromDir: string,
	dep: string,
): string | undefined {
	let dir = fromDir;
	for (;;) {
		const candidate =
			dir === nodeModules
				? join(dir, ...dep.split("/"))
				: join(dir, "node_modules", ...dep.split("/"));
		if (existsSync(join(candidate, "package.json"))) return candidate;
		if (dir === nodeModules) return undefined;
		const parent = dirname(dir);
		if (parent === dir || !parent.startsWith(nodeModules)) return undefined;
		dir = parent;
	}
}

/**
 * Fail before an npm install modifies the shared plugin store while it holds
 * unregistered plugins of unknown source: npm prunes store packages that the
 * manifest does not list, so installing another plugin could delete them.
 * `target` is the plugin the operation installs, replaces or removes: it is
 * never itself blocking, and its dependencies are not exempt, since npm may
 * remove them with it (e.g. when an upgrade's reinstall fails).
 */
function assertNoUnknownSourcePlugins(
	pluginsDir: string,
	target?: string,
): void {
	const except = target;
	const installed = scanInstalledPlugins(join(pluginsDir, "node_modules"));
	// Only a plugin the store manifest lists, installed at a version matching
	// its spec, survives npm's install unchanged, so only those keep their
	// dependencies; registration in plugins.json is not enough.
	const hoisted = hoistedDependencies(
		pluginsDir,
		[...installed].filter(
			(name) => name !== target && storeRootMatchesSpec(pluginsDir, name),
		),
		target,
	);
	const unknown = [...installed].filter(
		(name) =>
			name !== except &&
			!hoisted.has(name) &&
			!isStorePackageRegistered(name) &&
			storeDependencySpec(pluginsDir, name).kind === "unknown",
	);
	if (unknown.length > 0) {
		throw new Error(
			`Not modifying the plugin store: unregistered plugin(s) ${unknown.join(", ")} have an unknown install source and npm could remove them. Remove them first with "c8ctl unload plugin <name> --force", then load them again from their source.`,
		);
	}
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
			// Get plugins from registry (local source of truth)
			const registeredPlugins = getRegisteredPlugins();

			// Check global plugins directory
			const pluginsDir = ensurePluginsDir();
			const nodeModulesPath = join(pluginsDir, "node_modules");
			const installedPlugins = scanInstalledPlugins(nodeModulesPath);

			// Build unified list with status
			const plugins: Array<{
				Name: string;
				Version: string;
				Status: string;
				Source: string;
				"Installed At": string;
			}> = [];

			// Add registered plugins
			for (const plugin of registeredPlugins) {
				const isInstalled = installedPlugins.has(plugin.name);
				const installStatus = isInstalled ? "✓ Installed" : "⚠ Not installed";
				const installedVersion = isInstalled
					? getInstalledPluginVersion(nodeModulesPath, plugin.name)
					: null;
				const sourceVersion = getVersionFromSource(plugin.source, plugin.name);

				plugins.push({
					Name: plugin.name,
					Version: installedVersion ?? sourceVersion ?? "Unknown",
					Status: installStatus,
					Source: plugin.source,
					"Installed At": new Date(plugin.installedAt).toLocaleString(),
				});

				installedPlugins.delete(plugin.name);
			}

			// Add any plugins installed but not in registry
			for (const name of installedPlugins) {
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

			// Check if there are sync issues
			const needsSync = plugins.some((p) => p.Status !== "✓ Installed");

			logger.table(plugins);

			if (needsSync) {
				logger.info("");
				logger.info(
					'Some plugins are out of sync. Run "c8ctl sync plugins" to synchronize your plugins',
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
	async (ctx, _flags, _args) => {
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
		assertNoUnknownSourcePlugins(pluginsDir);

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
				const packageDir = join(nodeModulesPath, plugin.name);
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
						logger.success(`  ✓ ${plugin.name} rebuilt successfully`);
						syncedCount++;
						continue;
					} catch (_rebuildError) {
						logger.info(`  ⚠ Rebuild failed, attempting fresh install...`);
					}
				} else {
					logger.info(`  ⚠ ${plugin.name} not found, installing...`);
				}

				// Fresh install
				try {
					// The reinstall may change what this plugin depends on, so its
					// dependencies are no longer exempt from the store guard.
					assertNoUnknownSourcePlugins(
						pluginsDir,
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
	async (ctx, _flags, args) => {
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
		assertNoUnknownSourcePlugins(pluginsDir, stripVersionSuffix(packageName));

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

			// Update registry with new source if version was specified
			if (version) {
				addPluginToRegistry(packageName, installTarget);
			}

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
	async (ctx, _flags, args) => {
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
		assertNoUnknownSourcePlugins(pluginsDir, stripVersionSuffix(packageName));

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
		const { resolve } = await import("node:path");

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
				"To resolve: upgrade c8ctl with 'npm install -g @camunda8/cli@latest', or install a plugin " +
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
