/**
 * `sync plugin` command
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	ensurePluginsDir,
	handleCommandError,
	redactText,
} from "../../core/index.ts";
import {
	defineCommand,
	getRegisteredPlugins,
	isC8ctlPluginPackage,
} from "../../framework/index.ts";
import { npm } from "../../utils/index.ts";
import {
	adoptLimboPlugin,
	assertNoUnknownSourcePlugins,
	NotAPluginError,
	pluginSourceUrlSpellings,
	STORE_NPM_FLAGS,
	scanInstalledPlugins,
	storeSourceUrlSpellings,
	stripVersionSuffix,
	toNpmInstallSpec,
} from "../helpers/plugin-helpers.ts";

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
			logger.info(
				`  - ${plugin.name} (${redactText(plugin.source, { knownUrls: pluginSourceUrlSpellings(plugin.source) })})`,
			);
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
						undefined,
						["install", toNpmInstallSpec(plugin.source)],
					);
					npm({
						args: [
							"install",
							toNpmInstallSpec(plugin.source),
							"--prefix",
							pluginsDir,
							...STORE_NPM_FLAGS,
						],
						filterOutput: (text) =>
							redactText(text, {
								knownUrls: storeSourceUrlSpellings(plugin.source),
							}),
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
						error: redactText(
							installError instanceof Error
								? installError.message
								: String(installError),
							{ knownUrls: pluginSourceUrlSpellings(plugin.source) },
						),
					});
				}
			} catch (error) {
				logger.error(`  ✗ Failed to sync ${plugin.name}`);
				failedCount++;
				failures.push({
					plugin: plugin.name,
					error: redactText(
						error instanceof Error ? error.message : String(error),
						{ knownUrls: pluginSourceUrlSpellings(plugin.source) },
					),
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
