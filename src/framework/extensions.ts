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

/** Options of an extension's command catalog. */
export interface ExtensionCatalogOptions {
	/**
	 * Include operator-audience operations (`x-cli.audience: operator`, or
	 * `x-mcp.exclude` without `x-cli`). Without it they are hidden, as in
	 * d8ctl: an invocation opts in with `--operator`.
	 */
	operator?: boolean;
}

/** The command catalog of an extension (namespace = its name). */
export function extensionCatalog(
	extension: InstalledExtension,
	options: ExtensionCatalogOptions = {},
): ApiCatalog {
	const name = extension.manifest.name;
	const key = `${name}${options.operator ? "+operator" : ""}`;
	let catalog = catalogs.get(key);
	if (!catalog) {
		catalog = createApiCatalog({
			namespace: name,
			operations: options.operator
				? extension.operations
				: extension.operations.filter((op) => !isOperatorOperation(op)),
			// `--operator` is the opt-in switch: a parameter or body field of
			// that name becomes `--query-operator` / `--body-operator`.
			reservedFlags: ["operator"],
			// The spec's own API versions, never Camunda's.
			...(extension.manifest.apiTitle && {
				versionProduct: extension.manifest.apiTitle,
			}),
		});
		catalogs.set(key, catalog);
	}
	return catalog;
}

function isOperatorOperation(op: InstalledExtension["operations"][number]) {
	return op.cli?.audience === "operator";
}

/** The `--operator` switch every extension command accepts. */
export const EXTENSION_OPERATOR_FLAG: FlagDef = {
	type: "boolean",
	description:
		"Show and run operator-audience operations (hidden and refused without it)",
};

/**
 * The flags of an extension's commands: `--body`, every query parameter of
 * any of its operations (operator ones included), and `--operator`.
 */
export function extensionFlags(
	extension: InstalledExtension,
): Record<string, FlagDef> {
	return {
		...apiCatalogFlags(extensionCatalog(extension, { operator: true })),
		operator: EXTENSION_OPERATOR_FLAG,
	};
}

/**
 * The flags shell completions offer for an extension: those of its public
 * operations only (operator-only query parameters stay hidden, as do their
 * operation ids in descriptions), plus `--operator`.
 */
export function extensionCompletionFlags(
	extension: InstalledExtension,
): Record<string, FlagDef> {
	return {
		...apiCatalogFlags(extensionCatalog(extension)),
		operator: EXTENSION_OPERATOR_FLAG,
	};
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
