import {
	ensurePluginsDir,
	handleCommandError,
	redactText,
} from "../../core/index.ts";
import { addPluginToRegistry, defineCommand } from "../../framework/index.ts";
import { npm } from "../../utils/index.ts";
import {
	assertHostCompatible,
	assertIsC8ctlPlugin,
	assertNoUnknownSourcePlugins,
	extractPackageNameFromUrl,
	getInstalledPluginNames,
	getPackageNameFromSourceUrl,
	isAcceptedUrl,
	localInstallNameOfSpec,
	localSourceUrlOfSpec,
	packageNameOfSpec,
	pluginSourceUrlSpellings,
	STORE_NPM_FLAGS,
	toNpmInstallSpec,
} from "../helpers/plugin-helpers.ts";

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
		const safeSource = (text: string): string => {
			if (!fromUrl) return text;
			const known = [fromUrl, toNpmInstallSpec(fromUrl)];
			const spellings = [
				...known,
				...known.map((u) => JSON.stringify(u).slice(1, -1)),
			];
			return redactText(text, { knownUrls: spellings });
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
					["install", toNpmInstallSpec(fromUrl)],
				);

				// Install from URL (file://, https://, git://, etc.)
				const installSpec = toNpmInstallSpec(fromUrl);
				logger.info(`Loading plugin from: ${safeSource(fromUrl)}...`);
				try {
					npm({
						args: [
							"install",
							installSpec,
							"--prefix",
							pluginsDir,
							...STORE_NPM_FLAGS,
						],
						filterOutput: (text) =>
							redactText(text, {
								knownUrls: pluginSourceUrlSpellings(fromUrl),
							}),
					});
				} catch (npmError) {
					const raw =
						npmError instanceof Error ? npmError.message : String(npmError);
					throw new Error(safeSource(raw));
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

				successDetail = safeSource(fromUrl);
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
					["install", packageName],
				);
				// npm installs an unnamed source under the name in its package.json,
				// so find that package afterwards, as for --from.
				const existingPluginNames =
					named === null ? getInstalledPluginNames(pluginsDir) : undefined;
				logger.info(`Loading plugin: ${packageName}...`);
				npm({
					args: [
						"install",
						packageName,
						"--prefix",
						pluginsDir,
						...STORE_NPM_FLAGS,
					],
					filterOutput: (text) =>
						redactText(text, {
							knownUrls: pluginSourceUrlSpellings(packageName),
						}),
				});

				if (named === null && existingPluginNames) {
					// A local path is matched and recorded as an absolute file URL,
					// the form --from takes: npm's lockfile records it as `file:`,
					// a Windows path like C:\\x would otherwise read as a URL scheme,
					// and sync then works from any directory.
					// Classified as npm does, so Git shorthand like `org/repo` stays
					// Git even when a directory of that name exists.
					const localUrl = localSourceUrlOfSpec(packageName);
					// A named local spec (`alias@file:./dir`) is installed under
					// its explicit name, whatever its manifest says; keep the name
					// in the recorded source so sync installs it the same way.
					const explicitName = localInstallNameOfSpec(packageName);
					const source =
						explicitName && localUrl
							? `${explicitName}@${localUrl}`
							: (localUrl ?? packageName);
					pluginName =
						explicitName ??
						extractPackageNameFromUrl(source, pluginsDir, existingPluginNames);
					if (!pluginName || pluginName.trim() === "") {
						throw new Error(
							`Could not determine which package npm installed for ${packageName}. Use "c8 load plugin --from <url>"`,
						);
					}
					pluginSource = source;
				} else {
					pluginName = packageName;
					pluginSource = packageName;
				}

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
				error.message = safeSource(error.message);
				if (error.stack) error.stack = safeSource(error.stack);
			}
			handleCommandError(logger, "Failed to load plugin", error, [
				"Check that the plugin name/URL is correct and you have network access if loading from a remote source",
			]);
		}
	},
);
