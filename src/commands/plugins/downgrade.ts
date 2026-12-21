/**
 * `downgrade plugin` command
 */

import {
	ensurePluginsDir,
	handleCommandError,
	redactText,
} from "../../core/index.ts";
import {
	addPluginToRegistry,
	clearLoadedPlugins,
	defineCommand,
	getPluginEntry,
	isPluginRegistered,
} from "../../framework/index.ts";
import { npm } from "../../utils/index.ts";
import {
	adoptLimboPlugin,
	assertHostCompatible,
	assertNoUnknownSourcePlugins,
	isFileSource,
	pluginSourceUrlSpellings,
	resolveInstallTarget,
	STORE_NPM_FLAGS,
	storeSourceUrlSpellings,
	stripVersionSuffix,
	toNpmInstallSpec,
} from "../helpers/plugin-helpers.ts";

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
				stream: "stderr",
			});
			throw new Error(`Plugin "${packageName}" is not registered.`);
		}

		const pluginEntry = getPluginEntry(packageName);

		const source = pluginEntry?.source ?? packageName;

		// Downgrade needs to respect the plugin source
		// File-based plugins do not have a version selector in npm install syntax
		if (isFileSource(source)) {
			logger.info(
				`Plugin source is: ${redactText(source, { knownUrls: pluginSourceUrlSpellings(source) })}`,
				{
					essential: true,
					stream: "stderr",
				},
			);
			logger.info(
				'Use "c8ctl load plugin --from <file-url>" after checking out the desired plugin version in your local source directory',
				{ essential: true, stream: "stderr" },
			);
			throw new Error(
				`Cannot downgrade file-based plugin "${packageName}" by version.`,
			);
		}

		const installTarget = resolveInstallTarget(source, packageName, version);

		// npm's dry run of the install decides which store copies it keeps.
		assertNoUnknownSourcePlugins(
			logger,
			pluginsDir,
			flags.force,
			stripVersionSuffix(packageName),
			undefined,
			["install", toNpmInstallSpec(installTarget)],
		);

		try {
			logger.info(
				`Downgrading plugin: ${packageName} to version ${version}...`,
			);

			// One in-place install, the operation the guard's dry run planned:
			// a separate uninstall first could prune or re-hoist copies that
			// plan keeps.
			// Install specific version while respecting source type
			try {
				npm({
					args: [
						"install",
						toNpmInstallSpec(installTarget),
						"--prefix",
						pluginsDir,
						...STORE_NPM_FLAGS,
					],
					filterOutput: (text) =>
						redactText(text, {
							knownUrls: storeSourceUrlSpellings(installTarget),
						}),
				});
			} catch (npmError) {
				// npm's `Command failed: npm install <source>` quotes the raw
				// registered source, which may carry credentials.
				throw new Error(
					redactText(
						npmError instanceof Error ? npmError.message : String(npmError),
						{ knownUrls: storeSourceUrlSpellings(installTarget) },
					),
				);
			}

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
