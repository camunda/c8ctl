/**
 * `list plugin` command
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	ensurePluginsDir,
	handleCommandError,
	redactText,
	sortTableData,
} from "../../core/index.ts";
import {
	defineCommand,
	getInstalledPluginVersion,
	getPluginCollisions,
	getRegisteredPlugins,
	getVersionFromSource,
} from "../../framework/index.ts";
import { parseBetween } from "../../utils/index.ts";
import {
	notAPluginMessage,
	pluginSourceUrlSpellings,
	scanInstalledPlugins,
	stripVersionSuffix,
} from "../helpers/plugin-helpers.ts";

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
				const knownUrls = pluginSourceUrlSpellings(plugin.source);
				// The version parsed from a source can be the whole source URL
				// (`alias@https://…?auth=…`), so it is redacted like Source.
				const rawSourceVersion = getVersionFromSource(
					plugin.source,
					plugin.name,
				);
				const sourceVersion =
					rawSourceVersion === null || rawSourceVersion === undefined
						? rawSourceVersion
						: redactText(rawSourceVersion, {
								knownUrls: [
									...knownUrls,
									...pluginSourceUrlSpellings(rawSourceVersion),
								],
							});
				installedAtMs.set(plugin.name, new Date(plugin.installedAt).getTime());

				plugins.push({
					Name: plugin.name,
					Version: installedVersion ?? sourceVersion ?? "Unknown",
					Status: installStatus,
					Source: redactText(plugin.source, { knownUrls }),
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
