/**
 * `unload plugin` command
 */

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensurePluginsDir, handleCommandError } from "../../core/index.ts";
import {
	clearLoadedPlugins,
	defineCommand,
	getRegisteredPlugins,
	removePluginFromRegistry,
} from "../../framework/index.ts";
import { npm } from "../../utils/index.ts";
import {
	assertNoUnknownSourcePlugins,
	dropStoreManifestEntry,
	NPM_PACKAGE_NAME,
	STORE_NPM_FLAGS,
	storeDependentOf,
	stripVersionSuffix,
} from "../helpers/plugin-helpers.ts";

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
				stream: "stderr",
			});
			throw new Error(
				`Plugin "${packageName}" is neither registered nor installed in the global plugins directory.`,
			);
		}

		// Limbo state: present in node_modules but not in the registry — requires --force
		if (!isRegistered && !force) {
			logger.info(
				`Use --force to remove it: c8ctl unload plugin ${packageName} --force`,
				{ essential: true, stream: "stderr" },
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
					{ essential: true, stream: "stderr" },
				);
				throw new Error(
					`Not removing "${packageName}" from the plugin store: ${keepReason}.`,
				);
			}
		}
		if (!directRemoval)
			assertNoUnknownSourcePlugins(
				logger,
				pluginsDir,
				force,
				packageName,
				undefined,
				["uninstall", packageName],
			);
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
