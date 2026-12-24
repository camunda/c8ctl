/**
 * The plugin command manifest (#1660).
 *
 * Help and shell completion list the commands every plugin contributes. To
 * list them, a run used to evaluate every plugin, and plugins may create a
 * client when they load, so it loaded the SDK too. The manifest records what
 * the plugins contributed the last time a run loaded them, keyed by a
 * fingerprint of the installed plugins, so `c8ctl help` and
 * `c8ctl completion <shell>` can answer from it without evaluating any plugin
 * or the SDK.
 *
 * The fingerprint is the c8ctl version and, for each default and installed
 * plugin package, its path and the size and modification time of its
 * `package.json` and plugin module. Installing, upgrading or removing a plugin
 * changes it, and so does upgrading c8ctl. A manifest is only written when
 * loading the plugins printed no warning and no plugin failed to load, so a run whose help would carry
 * plugin load diagnostics keeps loading the plugins and shows them.
 *
 * A plugin whose command set depends on its context (a profile's stored
 * settings, the working directory) declares `metadata.dynamicCommands: true`
 * (#1671). Its commands are not recorded; the manifest lists its name, and a
 * run answering from the manifest loads that plugin alone. The fingerprint
 * deliberately does not cover profile contents or the working directory,
 * which would make the manifest miss for everyone.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { c8ctl, getPluginsDir, getUserDataDir } from "../../core/index.ts";
import {
	findDefaultPluginsDir,
	getDynamicPluginNames,
	getPluginCollisions,
	getPluginCommandsInfo,
	type PluginCommandInfo,
	pluginLoadFailures,
	pluginLoadWarnings,
} from "./plugin-loader.ts";

/** The manifest's file name, in the user data directory. */
export const PLUGIN_MANIFEST_FILE = "plugin-manifest.json";

const MANIFEST_VERSION = 2;

interface PluginManifest {
	manifestVersion: number;
	fingerprint: string;
	commands: PluginCommandInfo[];
	/** Plugins that opted out of the manifest; a run loads them (#1671). */
	dynamicPlugins: string[];
}

/** What a fresh manifest describes. */
export interface FreshPluginManifest {
	/** The cached commands of every plugin that did not opt out. */
	commands: PluginCommandInfo[];
	/** The plugins to load because they opted out (#1671). */
	dynamicPlugins: string[];
}

function manifestPath(): string {
	return join(getUserDataDir(), PLUGIN_MANIFEST_FILE);
}

/** `size:mtime` of a file, or `-` when it does not exist. */
function fileStamp(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.size}:${stat.mtimeMs}`;
	} catch {
		return "-";
	}
}

/**
 * Whether a plugin package is a symlink (a locally linked plugin). Its
 * module may re-export files the fingerprint cannot see, so its commands
 * are never served from the manifest.
 */
function isLinked(dir: string): boolean {
	try {
		return lstatSync(dir).isSymbolicLink();
	} catch {
		return false;
	}
}

/** The stamps of one plugin package directory. */
function packageStamp(dir: string): string {
	return [
		dir,
		fileStamp(join(dir, "package.json")),
		fileStamp(join(dir, "c8ctl-plugin.js")),
		fileStamp(join(dir, "c8ctl-plugin.ts")),
	].join("|");
}

function sortedEntries(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((entry) => !entry.startsWith("."))
			.sort();
	} catch {
		return [];
	}
}

/**
 * The fingerprint of the plugins a run would load: c8ctl's version, the
 * profile and tenant plugins can read while loading, and a stamp of every default and installed plugin package. Reads directories
 * and file stats only; evaluates nothing. `undefined` when an installed
 * plugin is linked (a symlink), whose dependencies the stamps cannot track:
 * such a run never reuses or writes a manifest.
 */
export function pluginFingerprint(): string | undefined {
	// Plugins may read the profile and tenant while they load and export
	// different commands for each, so the context is part of the fingerprint.
	const parts = [
		`c8ctl@${c8ctl.version}`,
		JSON.stringify({
			invocationProfile: c8ctl.invocationProfile ?? null,
			activeProfile: c8ctl.activeProfile ?? null,
			activeTenant: c8ctl.activeTenant ?? null,
		}),
		// The cluster configuration plugins can read from the environment
		// (e.g. CAMUNDA_DEFAULT_TENANT_ID), hashed so no secret is stored.
		`env:${environmentDigest()}`,
	];
	const defaults = findDefaultPluginsDir();
	if (defaults) {
		for (const entry of sortedEntries(defaults)) {
			parts.push(packageStamp(join(defaults, entry)));
		}
	}
	const nodeModules = join(getPluginsDir(), "node_modules");
	for (const entry of sortedEntries(nodeModules)) {
		if (entry.startsWith("@")) {
			for (const scoped of sortedEntries(join(nodeModules, entry))) {
				if (isLinked(join(nodeModules, entry, scoped))) return undefined;
				parts.push(packageStamp(join(nodeModules, entry, scoped)));
			}
		} else {
			if (isLinked(join(nodeModules, entry))) return undefined;
			parts.push(packageStamp(join(nodeModules, entry)));
		}
	}
	return parts.join("\n");
}

/** A digest of the CAMUNDA_* and ZEEBE_* environment variables. */
function environmentDigest(): string {
	const entries = Object.entries(process.env)
		.filter(([key]) => key.startsWith("CAMUNDA_") || key.startsWith("ZEEBE_"))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function isPluginManifest(value: unknown): value is PluginManifest {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "manifestVersion") === MANIFEST_VERSION &&
		typeof Reflect.get(value, "fingerprint") === "string" &&
		Array.isArray(Reflect.get(value, "commands")) &&
		Array.isArray(Reflect.get(value, "dynamicPlugins")) &&
		Reflect.get(value, "dynamicPlugins").every(
			(name: unknown) => typeof name === "string",
		)
	);
}

function readManifest(): PluginManifest | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(manifestPath(), "utf-8"));
		if (isPluginManifest(parsed)) return parsed;
	} catch {
		/* no manifest, or an unreadable one: load the plugins */
	}
	return undefined;
}

/**
 * The plugin commands from the manifest, when it matches the installed
 * plugins; `undefined` when there is none or it is stale.
 */
export function readFreshPluginManifest(): FreshPluginManifest | undefined {
	const fingerprint = pluginFingerprint();
	if (fingerprint === undefined) return undefined;
	const manifest = readManifest();
	if (!manifest || manifest.fingerprint !== fingerprint) {
		return undefined;
	}
	return {
		commands: manifest.commands,
		dynamicPlugins: manifest.dynamicPlugins,
	};
}

/**
 * True when a dynamic plugin won a command name from another plugin (a
 * silent takeover from a host-incompatible plugin, #523). Neither
 * declaration is cached then, so when the dynamic plugin later stops
 * exporting the name the warm path could not bring back the other plugin's
 * command: such a load records no manifest and every run loads in full.
 */
function dynamicPluginWonCommand(): boolean {
	const dynamic = new Set(getDynamicPluginNames());
	if (dynamic.size === 0) return false;
	return getPluginCollisions().some(
		(c) => c.kind === "command-name" && dynamic.has(c.winner),
	);
}

/**
 * Record the loaded plugins' commands in the manifest, after
 * `loadInstalledPlugins()`. `fingerprint` is the one taken before the
 * plugins loaded; when the plugins changed since (an install or upgrade
 * landed during the load), nothing is written and an earlier manifest is
 * removed, so the commands loaded are never stored under the new
 * fingerprint. Skipped when loading printed a warning (help
 * must keep showing it) and when the manifest is already up to date. Best
 * effort: a data directory that cannot be written only loses the fast path.
 */
export function savePluginManifest(fingerprint: string | undefined): void {
	if (
		pluginLoadWarnings() > 0 ||
		pluginLoadFailures() > 0 ||
		dynamicPluginWonCommand() ||
		pluginFingerprint() !== fingerprint
	) {
		// An incomplete, noisy or raced load must not leave an earlier manifest in
		// place for later runs to reuse.
		try {
			rmSync(manifestPath(), { force: true });
		} catch {
			/* best effort */
		}
		return;
	}
	if (fingerprint === undefined) return;
	try {
		const manifest: PluginManifest = {
			manifestVersion: MANIFEST_VERSION,
			fingerprint,
			commands: getPluginCommandsInfo({ cacheableOnly: true }),
			dynamicPlugins: getDynamicPluginNames(),
		};
		const content = `${JSON.stringify(manifest, null, 2)}\n`;
		const path = manifestPath();
		if (existsSync(path) && readFileSync(path, "utf-8") === content) return;
		mkdirSync(getUserDataDir(), { recursive: true });
		const temp = `${path}.${process.pid}.partial`;
		writeFileSync(temp, content, { mode: 0o600 });
		renameSync(temp, path);
	} catch {
		/* best effort */
	}
}
