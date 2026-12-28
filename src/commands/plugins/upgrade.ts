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
	unpinnedSource,
} from "../helpers/plugin-helpers.ts";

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
				stream: "stderr",
			});
			throw new Error(`Plugin "${packageName}" is not registered.`);
		}

		const pluginEntry = getPluginEntry(packageName);

		const source = pluginEntry?.source ?? packageName;

		// Versioned upgrade needs to respect source type
		// File-based plugins do not have a version selector in npm install syntax
		if (version && isFileSource(source)) {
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
				`Cannot upgrade file-based plugin "${packageName}" to a specific version.`,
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
				`Upgrading plugin: ${packageName} to ${version || "latest"}...`,
			);

			// One in-place install, the operation the guard's dry run planned:
			// a separate uninstall first could prune or re-hoist copies that
			// plan keeps.
			// Install new version while respecting source type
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
