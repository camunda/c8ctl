/**
 * The installed runtime extensions of this invocation: loaded once at
 * startup (after plugins) from the extension cache, and read by dispatch,
 * help and completion. Loading reads the cache only, never the network.
 */

import type { C8ctlContext } from "../core/index.ts";
import { type InstalledExtension, loadExtensions } from "../services/index.ts";
import { type ApiCatalog, createApiCatalog } from "../utils/index.ts";
import {
	apiCatalogFlags,
	COMMAND_REGISTRY,
	type FlagDef,
	VERB_ALIASES,
} from "./command-registry.ts";
import { getPluginCommandNames } from "./plugins/plugin-loader.ts";
import { helpTopicNames } from "./ui/help-topics.ts";

let installed: readonly InstalledExtension[] = [];
const catalogs = new Map<string, ApiCatalog>();

/** Load the installed extensions (call once, after the plugins). */
export function loadInstalledExtensions(ctx: C8ctlContext): void {
	installed = loadExtensions(ctx);
	catalogs.clear();
}

/** The installed extensions, sorted by name. */
export function installedExtensions(): readonly InstalledExtension[] {
	return installed;
}

/**
 * Command words an extension name must not take: built-in verbs and their
 * aliases, plugin commands, and the help words.
 */
export function reservedExtensionNames(): string[] {
	return [
		...Object.keys(COMMAND_REGISTRY),
		...Object.keys(VERB_ALIASES),
		...getPluginCommandNames(),
		"help",
		"menu",
		// Help topics (`c8ctl help env`, `c8ctl help profiles`, …).
		...helpTopicNames(),
	];
}

/**
 * The installed extension a verb names, unless a built-in or plugin
 * command already owns the word (those always win).
 */
export function findInstalledExtension(
	verb: string,
): InstalledExtension | undefined {
	if (reservedExtensionNames().includes(verb)) return undefined;
	return installed.find((e) => e.manifest.name === verb);
}

/** The command catalog of an extension (namespace = its name). */
export function extensionCatalog(extension: InstalledExtension): ApiCatalog {
	const name = extension.manifest.name;
	let catalog = catalogs.get(name);
	if (!catalog) {
		catalog = createApiCatalog({
			namespace: name,
			operations: extension.operations,
			// The spec's own API versions, never Camunda's.
			...(extension.manifest.apiTitle && {
				versionProduct: extension.manifest.apiTitle,
			}),
		});
		catalogs.set(name, catalog);
	}
	return catalog;
}

/** The flags of an extension's commands: `--body` and every query parameter. */
export function extensionFlags(
	extension: InstalledExtension,
): Record<string, FlagDef> {
	return apiCatalogFlags(extensionCatalog(extension));
}

/**
 * A stamp of the installed extensions' commands, so installed shell
 * completions are refreshed when an extension is added, updated or removed.
 */
export function extensionsStamp(): string {
	return installed
		.map(
			(e) =>
				`${e.manifest.name}@${e.manifest.sha256.slice(0, 12)}${e.manifest.operator ? "+operator" : ""}`,
		)
		.join(",");
}
