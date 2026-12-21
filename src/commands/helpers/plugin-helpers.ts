/**
 * Shared helpers for the plugin management commands in
 * `src/commands/plugins/` (command-private, per the `commands/helpers/` rule).
 */

import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import npa from "npm-package-arg";
import semver from "semver";
import {
	c8ctl,
	getLogger,
	isRecord,
	type Logger,
	SilentError,
	sanitizeTerminalText,
} from "../../core/index.ts";
import {
	addPluginToRegistry,
	checkHostCompat,
	getRegisteredPlugins,
	isC8ctlPluginPackage,
	isPluginRegistered,
	readHostRequirement,
} from "../../framework/index.ts";
import {
	getPackageNameFromTarball,
	normalizePluginSourceSpec,
	npm,
} from "../../utils/index.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export type ExecFileErrorWithStdout = Error & {
	status?: number;
	stdout?: Buffer | string;
};

export function isExecFileError(
	error: unknown,
): error is ExecFileErrorWithStdout {
	return error instanceof Error && "stdout" in error;
}

export function isAcceptedUrl(input: string): boolean {
	return /^(https?:\/\/|git(\+https|\+ssh)?:\/\/|file:\/\/?)/i.test(input);
}

export function getTemplate(templateFileName: string): string {
	const templatePath = join(
		__dirname,
		"..",
		"..",
		"templates",
		templateFileName,
	);
	return readFileSync(templatePath, "utf-8");
}

export function renderTemplate(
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
export function assertHostCompatible({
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
 * Get package name from a valid plugin directory
 */
export function getPackageName(pkgPath: string): string | null {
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
export function toNpmInstallSpec(fromUrl: string): string {
	// A named local spec (`alias@file:///…`) keeps its alias; only the URL part
	// is decoded, since npm re-escapes `%` and would look for a literal `%20`.
	const named = /^((?:@[^/@\s]+\/)?[^/@\s:]+)@(file:.*)$/i.exec(fromUrl);
	if (named?.[1] && named[2]) {
		const decoded = toNpmInstallSpec(named[2]);
		return decoded === named[2] ? fromUrl : `${named[1]}@${decoded}`;
	}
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
export function getPackageNameFromSourceUrl(url: string): string | null {
	const URL_SCHEME_PATTERN = /^[a-zA-Z]+:/;
	let sourcePath: string | null = null;
	try {
		if (/^file:/i.test(url)) {
			sourcePath = fileURLToPath(url);
		} else if (!URL_SCHEME_PATTERN.test(url)) {
			// Only a spec npm reads as a file or directory: Git shorthand like
			// `org/repo` must not be read from a same-named local directory.
			const local = localSourceUrlOfSpec(url);
			sourcePath = local ? fileURLToPath(local) : null;
		}
	} catch {
		sourcePath = null;
	}

	if (!sourcePath) return null;

	const packageName =
		getPackageName(sourcePath) ?? getPackageNameFromTarball(sourcePath);
	if (packageName && packageName.trim() !== "") {
		return packageName;
	}
	return null;
}

export function listTopLevelDependencies(pluginsDir: string): string[] {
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

export function resolvePackagePath(
	nodeModulesPath: string,
	packageName: string,
): string {
	return join(nodeModulesPath, ...packageName.split("/"));
}

/**
 * Get the names of all valid c8ctl plugins currently in node_modules
 */
export function getInstalledPluginNames(pluginsDir: string): Set<string> {
	const names = new Set<string>();
	const nodeModulesPath = join(pluginsDir, "node_modules");
	if (!existsSync(nodeModulesPath)) return names;

	for (const dependencyName of listTopLevelDependencies(pluginsDir)) {
		const pkgPath = resolvePackagePath(nodeModulesPath, dependencyName);
		if (!isC8ctlPluginPackage(pkgPath)) continue;
		const name = getPackageName(pkgPath);
		if (name) {
			names.add(name);
		}
	}

	return names;
}

/**
 * Whether the store manifest spec `spec` installs the source `url`. File specs
 * are compared as resolved paths (npm records them relative to the store);
 * other specs after `normalizePluginSourceSpec` (npm records hosted git
 * sources as `github:o/repo`).
 */
export function specMatchesSource(
	spec: string,
	url: string,
	pluginsDir: string,
): boolean {
	const trimmed = spec.trim();
	if (/^file:/i.test(url)) {
		let sourcePath: string;
		try {
			sourcePath = resolve(fileURLToPath(url));
		} catch {
			return false;
		}
		const specPath = /^file:\/\//i.test(trimmed)
			? (() => {
					try {
						return fileURLToPath(trimmed);
					} catch {
						return null;
					}
				})()
			: resolve(pluginsDir, trimmed.replace(/^file:/i, ""));
		if (!specPath) return false;
		const real = (p: string) => {
			try {
				return realpathSync(p);
			} catch {
				return resolve(p);
			}
		};
		return real(specPath) === real(sourcePath);
	}
	return normalizePluginSourceSpec(trimmed) === normalizePluginSourceSpec(url);
}

/**
 * The message for a store package that is on disk but fails the is-a-plugin
 * predicate.
 */
export function notAPluginMessage(name: string): string {
	return `${name} is not a c8ctl plugin: it needs a c8ctl-plugin.js and a "c8ctl" or "c8ctl-plugin" keyword in its package.json (a c8ctl-plugin.ts only loads from a plugin directory: Node.js does not strip types in node_modules)`;
}

/** Sync: a registered package that is on disk but is not a c8ctl plugin. */
export class NotAPluginError extends Error {
	constructor(name: string) {
		super(
			`${notAPluginMessage(name)}. Remove it with "c8ctl unload plugin ${name}"`,
		);
		this.name = "NotAPluginError";
	}
}

/**
 * Throws when the package installed into the store as `name` is not a c8ctl
 * plugin. A package that is not registered is removed from the store again,
 * so it does not linger there unnoticed.
 */
export function assertIsC8ctlPlugin(pluginsDir: string, name: string): void {
	// A versioned or aliased spec (`foo@1`, `alias@npm:real@1`) is installed
	// under its bare name.
	const dir = stripVersionSuffix(name);
	const pkgPath = join(pluginsDir, "node_modules", dir);
	if (isC8ctlPluginPackage(pkgPath)) return;
	// Any registration sharing this store directory (`foo`, `foo@1`, …) keeps
	// its package: never uninstall what a registered plugin points at.
	if (isPluginRegistered(name) || isStorePackageRegistered(dir)) {
		throw new Error(
			`${notAPluginMessage(dir)}. It replaced the installed package of the registered plugin '${dir}'; run 'c8ctl unload plugin ${dir}' to remove it`,
		);
	}
	// Everything the rejected package brought into the store must go with it:
	// the package itself and the hoisted dependencies no registered plugin needs.
	// A registered plugin may itself depend on the rejected package: npm then
	// keeps it in the store, and that is not a cleanup failure.
	const needed = storeDirsNeededByRegisteredPlugins(pluginsDir, undefined);
	const retained = needed.has(pkgPath);
	const leftoverCandidates = [
		...(retained ? [] : [pkgPath]),
		...storeOnlyDependencyDirs(pluginsDir, pkgPath, needed),
	];
	let uninstallFailure: string | undefined;
	if (existsSync(pkgPath)) {
		try {
			npm({
				args: ["uninstall", dir, "--prefix", pluginsDir, ...STORE_NPM_FLAGS],
				stdio: "pipe",
			});
		} catch (error) {
			uninstallFailure = error instanceof Error ? error.message : String(error);
		}
	}
	const leftovers = leftoverCandidates.filter((p) => existsSync(p));
	if (uninstallFailure !== undefined || leftovers.length > 0) {
		const reason =
			uninstallFailure !== undefined
				? `"npm uninstall ${dir}" failed (${uninstallFailure.split("\n")[0]})`
				: `"npm uninstall ${dir}" did not remove it`;
		const left =
			leftovers.length > 0
				? ` Left in the plugin store: ${leftovers.join(", ")}`
				: "";
		throw new Error(
			`${notAPluginMessage(dir)}. It was not registered, but removing it from the plugin store failed: ${reason}.${left}`,
		);
	}
	if (retained) {
		throw new Error(
			`${notAPluginMessage(dir)}. It was not registered; it stays in the plugin store because a registered plugin depends on it`,
		);
	}
	throw new Error(`${notAPluginMessage(dir)}. It was not registered`);
}

/**
 * The hoisted store directories that `pkgPath` depends on (transitively) and
 * that neither a registered plugin nor its dependencies need: uninstalling
 * the package must remove them.
 */
export function storeOnlyDependencyDirs(
	pluginsDir: string,
	pkgPath: string,
	needed: Set<string>,
): string[] {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	const result: string[] = [];
	const seen = new Set<string>([pkgPath]);
	const queue = [pkgPath];
	for (
		let current = queue.shift();
		current !== undefined;
		current = queue.shift()
	) {
		let manifest: unknown;
		try {
			manifest = JSON.parse(
				readFileSync(join(current, "package.json"), "utf-8"),
			);
		} catch {
			continue;
		}
		if (!isRecord(manifest)) continue;
		const names = new Set<string>();
		for (const field of ["dependencies", "optionalDependencies"]) {
			const deps = manifest[field];
			if (deps && typeof deps === "object") {
				for (const name of Object.keys(deps)) names.add(name);
			}
		}
		for (const name of names) {
			// A copy nested under the package goes with it; only hoisted ones
			// can be left behind.
			if (existsSync(join(current, "node_modules", ...name.split("/"))))
				continue;
			const depDir = join(nodeModulesPath, ...name.split("/"));
			if (seen.has(depDir) || !existsSync(depDir)) continue;
			seen.add(depDir);
			if (needed.has(depDir) || isStorePackageRegistered(name)) continue;
			result.push(depDir);
			queue.push(depDir);
		}
	}
	return result;
}

/**
 * Name the plugin that `load plugin --from <url>` installed.
 *
 * In order: the package.json at the source (a directory or a local tarball);
 * the store manifest entry whose spec is this source (#1283's dependency
 * check); the one plugin that appeared with this install and is not already
 * registered. It never guesses: when none of these names exactly one package,
 * it throws rather than write the source onto another plugin's registry entry
 * (#1274).
 */
export function extractPackageNameFromUrl(
	url: string,
	pluginsDir: string,
	existingNames: Set<string>,
): string {
	const sourcePackageName = getPackageNameFromSourceUrl(url);
	if (sourcePackageName) {
		return sourcePackageName;
	}

	const nodeModulesPath = join(pluginsDir, "node_modules");
	const dependencyNames = existsSync(nodeModulesPath)
		? listTopLevelDependencies(pluginsDir)
		: [];

	const bySpec = dependencyNames.filter((name) => {
		const dep = storeDependencySpec(pluginsDir, name);
		return dep.kind === "spec" && specMatchesSource(dep.spec, url, pluginsDir);
	});
	if (bySpec.length === 1) return bySpec[0];

	const registeredEntries = getRegisteredPlugins();
	// A reload of a registered source: the entry that recorded this source.
	// Only when no store spec matched — if several did (e.g. the source now
	// serves a renamed package), the old entry must not win over the new one.
	if (bySpec.length === 0) {
		const bySource = registeredEntries.filter(
			(p) =>
				normalizePluginSourceSpec(p.source) === normalizePluginSourceSpec(url),
		);
		if (bySource.length === 1) return bySource[0].name;
	}

	const added = dependencyNames.filter((dependencyName) => {
		const pkgPath = resolvePackagePath(nodeModulesPath, dependencyName);
		const name = getPackageName(pkgPath);
		return (
			name !== null &&
			!existingNames.has(name) &&
			!isStorePackageRegistered(name) &&
			isC8ctlPluginPackage(pkgPath)
		);
	});
	if (added.length === 1) {
		return getPackageName(resolvePackagePath(nodeModulesPath, added[0])) ?? "";
	}

	throw new Error(
		`Could not determine which plugin ${url} installed, so it was not registered. ` +
			"npm already installed it into the plugin store; run 'c8ctl list plugins' to find the unregistered (limbo) entry, 'c8ctl unload plugin <name> --force' to remove it, then load it again",
	);
}

/**
 * Scan a directory entry for c8ctl plugins and add to the set
 */
export function addPluginIfFound(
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
					if (isC8ctlPluginPackage(packagePath)) {
						installedPlugins.add(packageNameWithScope);
					}
				});
		} catch {
			// Skip packages that can't be read
		}
	} else {
		// Regular package
		const packagePath = join(nodeModulesPath, entry);
		if (isC8ctlPluginPackage(packagePath)) {
			installedPlugins.add(entry);
		}
	}
}

/** Archive file suffixes npm installs as a packed package. */
const ARCHIVE_SUFFIX = /\.(?:tgz|tzst|tar|tar\.gz|tar\.zst)$/i;

/**
 * The package a positional `load plugin` value names (`foo`, `@s/foo@1`,
 * `@s/pkg-1.2.3.tgz`, `alias@npm:real@1` -> `alias`), parsed with npm's own
 * spec parser (npm-package-arg), or null for a source npm resolves to a
 * package not known in advance (a path, `github:org/repo`, `org/repo`).
 * A bare archive filename (`pkg-1.2.3.tgz`) is a file to npm, so it is
 * unnamed too: its filename says nothing about the package inside.
 */
export function packageNameOfSpec(spec: string): string | null {
	// npm versions classify archive suffixes differently (newer ones also read
	// `.tzst`/`.tar.zst` as files): an unscoped name with one is unnamed for
	// every npm. A scoped spec is a registry name whatever its suffix.
	if (!spec.startsWith("@") && ARCHIVE_SUFFIX.test(spec)) return null;
	let parsed: npa.Result;
	try {
		parsed = npa(spec);
	} catch {
		return null;
	}
	if (
		parsed.name &&
		(parsed.type === "alias" ||
			parsed.type === "range" ||
			parsed.type === "version" ||
			parsed.type === "tag")
	) {
		return parsed.name;
	}
	return null;
}

/**
 * The absolute `file:` URL of a positional `load plugin` value npm reads as a
 * local file or directory (`./dir`, `file:./dir`, `pkg-1.0.0.tgz`, `C:\\x`),
 * or null for any other source. Classified by npm-package-arg, as npm does,
 * so Git shorthand (`org/repo`) stays a Git source even when a directory of
 * that name exists.
 */
export function localSourceUrlOfSpec(spec: string): string | null {
	let parsed: npa.Result;
	try {
		parsed = npa(spec);
	} catch {
		return null;
	}
	if (
		(parsed.type === "file" || parsed.type === "directory") &&
		parsed.fetchSpec
	) {
		return pathToFileURL(resolve(parsed.fetchSpec)).href;
	}
	return null;
}

/**
 * The explicit install name of a named non-registry spec (`alias@file:./dir`,
 * `alias@./pkg.tgz`, `alias@github:org/repo`, `alias@https://host/p.tgz`):
 * npm installs it under that name, not its manifest's. Null for an unnamed
 * spec or a registry spec.
 */
export function localInstallNameOfSpec(spec: string): string | null {
	let parsed: npa.Result;
	try {
		parsed = npa(spec);
	} catch {
		return null;
	}
	if (
		(parsed.type === "file" ||
			parsed.type === "directory" ||
			parsed.type === "git" ||
			parsed.type === "remote") &&
		parsed.name
	) {
		return parsed.name;
	}
	return null;
}

/** A package found in the plugin store, at any depth. */
export interface StorePackage {
	/** Its directory name (`foo` or `@scope/foo`). */
	name: string;
	dir: string;
	/** Parsed manifest, or undefined when it is missing or unreadable. */
	manifest: Record<string, unknown> | undefined;
	unreadable: boolean;
	/** A symlink (npm links a `file:` directory source instead of copying it). */
	symlink: boolean;
}

/**
 * Every package in the plugin store, including the ones npm nests inside
 * other packages (`node_modules/a/node_modules/b`). Symlinked packages are
 * listed but not descended into. Throws when a directory cannot be read.
 */
export function walkStorePackages(nodeModulesPath: string): StorePackage[] {
	const found: StorePackage[] = [];
	const visit = (modulesDir: string, depth: number): void => {
		if (!existsSync(modulesDir)) return;
		// An incomplete scan is not safe to act on: fail instead.
		if (depth > 32)
			throw new Error(`the plugin store is nested too deep at ${modulesDir}`);
		const dirs: Array<{ name: string; dir: string }> = [];
		for (const entry of readdirSync(modulesDir)) {
			if (entry.startsWith(".")) continue;
			if (entry.startsWith("@")) {
				for (const sub of readdirSync(join(modulesDir, entry))) {
					dirs.push({
						name: `${entry}/${sub}`,
						dir: join(modulesDir, entry, sub),
					});
				}
			} else {
				dirs.push({ name: entry, dir: join(modulesDir, entry) });
			}
		}
		for (const { name, dir } of dirs) {
			let manifest: Record<string, unknown> | undefined;
			let unreadable = false;
			// A missing manifest counts as unreadable: its dependencies are unknown.
			try {
				const pkg: unknown = JSON.parse(
					readFileSync(join(dir, "package.json"), "utf-8").replace(
						/^\uFEFF/,
						"",
					),
				);
				if (typeof pkg === "object" && pkg !== null && !Array.isArray(pkg))
					manifest = Object.fromEntries(Object.entries(pkg));
				else unreadable = true;
			} catch {
				unreadable = true;
			}
			let symlink = false;
			try {
				symlink = lstatSync(dir).isSymbolicLink();
			} catch {
				symlink = true;
			}
			found.push({ name, dir, manifest, unreadable, symlink });
			if (!symlink) visit(join(dir, "node_modules"), depth + 1);
		}
	};
	visit(nodeModulesPath, 0);
	return found;
}

/**
 * Names a store package depends on: dependencies, optional dependencies and
 * peer dependencies (with `requiredOnly`, optional peers are left out: npm
 * does not install them for the package).
 */
export function declaredDependencies(
	manifest: Record<string, unknown>,
	requiredOnly = false,
): string[] {
	const names: string[] = [];
	for (const field of [
		"optionalDependencies",
		"dependencies",
		"peerDependencies",
	]) {
		const deps: unknown = manifest[field];
		if (typeof deps === "object" && deps !== null && !Array.isArray(deps))
			names.push(...Object.keys(deps));
	}
	if (!requiredOnly) return names;
	const meta: unknown = manifest.peerDependenciesMeta;
	const isOptionalPeer = (name: string): boolean => {
		const deps: unknown = manifest.dependencies;
		const optDeps: unknown = manifest.optionalDependencies;
		for (const d of [deps, optDeps])
			if (typeof d === "object" && d !== null && Object.hasOwn(d, name))
				return false;
		if (typeof meta !== "object" || meta === null) return false;
		const entry: unknown = Reflect.get(meta, name);
		return (
			typeof entry === "object" &&
			entry !== null &&
			Reflect.get(entry, "optional") === true
		);
	};
	return names.filter((n) => !isOptionalPeer(n));
}

/**
 * Whether the store manifest makes npm install `name`: it lists it in
 * `dependencies` or `optionalDependencies` (a root peer or dev dependency
 * alone does not keep a package on every npm version and config).
 */
export function storeManifestInstalls(
	pluginsDir: string,
	name: string,
): boolean {
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		if (typeof pkg !== "object" || pkg === null) return false;
		return ["dependencies", "optionalDependencies"].some((field) => {
			const deps: unknown = Reflect.get(pkg, field);
			return (
				typeof deps === "object" && deps !== null && Object.hasOwn(deps, name)
			);
		});
	} catch {
		return false;
	}
}

/**
 * Why `packageName` must stay in the store, or undefined if nothing needs it.
 * Reads the manifest of every store package, nested ones included (npm nests
 * a dependency when two packages need different versions of it). An
 * unreadable manifest or directory keeps the package: when unsure, keep it.
 */
export function storeDependentOf(
	nodeModulesPath: string,
	packageName: string,
): string | undefined {
	let packages: StorePackage[];
	try {
		packages = walkStorePackages(nodeModulesPath);
	} catch {
		return "the plugin store could not be read";
	}
	const own = join(nodeModulesPath, ...packageName.split("/"));
	for (const pkg of packages) {
		// The package itself and what it ships inside are removed with it.
		if (pkg.dir === own || pkg.dir.startsWith(`${own}${sep}`)) continue;
		if (pkg.unreadable) return `the manifest of ${pkg.name} could not be read`;
		// Only a dependency that resolves to this copy needs it; a nested copy
		// of the same name serves the dependent instead.
		if (
			pkg.manifest &&
			declaredDependencies(pkg.manifest).includes(packageName) &&
			resolveStoreDependency(
				dirname(nodeModulesPath),
				pkg.dir,
				packageName,
				own,
			) === own
		)
			return `${pkg.name} depends on it`;
	}
	return undefined;
}

/**
 * The directory Node.js resolves `dependency` to from the package in `dir`:
 * the nearest `node_modules/<dependency>` up to the store root.
 */
export function resolveStoreDependency(
	storeRoot: string,
	dir: string,
	dependency: string,
	fallbackTo?: string,
): string | undefined {
	let current = dir;
	for (;;) {
		const candidate = join(current, "node_modules", ...dependency.split("/"));
		// With `fallbackTo`, a nearer copy does not prove `fallbackTo` unused:
		// a copy Node.js cannot load falls back to an outer one, and so may a
		// subpath request (`dep/feature.js`) the nearer copy lacks. Which
		// subpaths a dependent requests is unknown, so keep looking for
		// `fallbackTo` past any nearer copy.
		if (
			existsSync(candidate) &&
			(fallbackTo === undefined || candidate === fallbackTo)
		)
			return candidate;
		if (current === storeRoot) return undefined;
		const parent = dirname(current);
		if (parent === current || !parent.startsWith(storeRoot)) return undefined;
		current = parent;
	}
}

/**
 * The version range `manifest` declares for `dependency`, if any.
 * `optionalDependencies` overrides `dependencies`, as in npm.
 */
export function declaredRange(
	manifest: Record<string, unknown>,
	dependency: string,
	root = false,
): string | undefined {
	for (const field of [
		// npm installs the root's devDependencies too and loads those edges
		// last, so they win over the root's other specs.
		...(root ? ["devDependencies"] : []),
		"optionalDependencies",
		"dependencies",
		"peerDependencies",
	]) {
		const deps: unknown = manifest[field];
		if (typeof deps !== "object" || deps === null) continue;
		const range: unknown = Reflect.get(deps, dependency);
		if (typeof range === "string" && Object.hasOwn(deps, dependency))
			return range;
	}
	return undefined;
}

/**
 * Whether npm keeps the installed `manifest` for a request of `range`. For a
 * semver range, only an installed version that satisfies it is kept (npm
 * replaces any other, and may prune what it depended on). A spec that is not
 * a semver range (Git, file, tag) is matched by npm on its resolved source,
 * which the installed copy came from.
 */
export function installedSatisfies(
	manifest: Record<string, unknown> | undefined,
	range: string | undefined,
): boolean {
	if (range === undefined) return true;
	// An npm alias (`npm:real@^2`) names the package and the range it must
	// satisfy: npm replaces a copy of another package or version.
	if (/^npm:/i.test(range.trim())) {
		// Parsed with npm's own spec parser: `npm:real@next` is an alias to a
		// dist-tag, which npm matches like any tag (on the copy it locked),
		// not as a semver range.
		const sub = aliasTarget(range);
		if (!sub?.name || manifest?.name !== sub.name) return false;
		if (sub.type === "tag") return true;
		if (sub.type !== "range" && sub.type !== "version") return false;
		range = sub.fetchSpec ?? "*";
		if (semver.validRange(range) === null) return false;
	} else if (semver.validRange(range) === null) return true;
	const version: unknown = manifest?.version;
	if (typeof version !== "string" || !semver.valid(version)) return false;
	return semver.satisfies(version, range);
}

/**
 * What an `npm:` alias spec (`npm:real@next`) points at, parsed with npm's
 * own spec parser; undefined when it is not a valid alias.
 */
function aliasTarget(spec: string): npa.Result | undefined {
	const s = spec.trim();
	if (!/^npm:/i.test(s)) return undefined;
	try {
		const target = npa(s.slice(4));
		return target.registry === true ? target : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The spec the store manifest requests for `name`, if any.
 */
export function storeManifestRange(
	pluginsDir: string,
	name: string,
): string | undefined {
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		return isRecord(pkg) ? declaredRange(pkg, name, true) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether the store manifest declares `overrides` (any value but an empty
 * object). An unreadable manifest counts as declaring them.
 */
export function storeManifestHasOverrides(pluginsDir: string): boolean {
	const path = join(pluginsDir, "package.json");
	if (!existsSync(path)) return false;
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(path, "utf-8").replace(/^\uFEFF/, ""),
		);
		if (!isRecord(pkg)) return true;
		const overrides = pkg.overrides;
		if (overrides === undefined) return false;
		return !(isRecord(overrides) && Object.keys(overrides).length === 0);
	} catch {
		return true;
	}
}

/**
 * Top-level store directories that registered plugins (other than `target`,
 * which the operation may replace or remove) need: their dependencies,
 * followed transitively the way Node.js resolves them. npm keeps those, so
 * they never block the store. Only plugins the store manifest lists count:
 * npm prunes the others, and what they depend on with them.
 */
export function storeDirsNeededByRegisteredPlugins(
	pluginsDir: string,
	target: string | undefined,
): Set<string> {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	const needed = new Set<string>();
	// Copies some dependent declares with a spec npm may not keep them for
	// (a directory, Git, a dist-tag it re-fetches, an unfitting optional).
	// Each spec is classified on its own and the strictest wins: one such
	// edge keeps the copy blocking, whatever other dependents declare.
	const vetoed = new Set<string>();
	let packages: StorePackage[];
	try {
		packages = walkStorePackages(nodeModulesPath);
	} catch {
		return needed;
	}
	// Root overrides can make npm replace any copy below, which this does not
	// model: follow nothing, so the guard stays closed.
	if (storeManifestHasOverrides(pluginsDir)) return needed;
	const byDir = new Map(packages.map((p) => [p.dir, p]));
	const lockPackages = readStoreLockPackages(pluginsDir);
	// npm re-fetches a copy that a dist-tag request finds locked from another
	// source (Git, a local archive): what that copy depends on may go.
	const keptForRequest = (dir: string, range: string | undefined): boolean => {
		if (range === undefined || lockPackages === undefined) return true;
		const r = range.trim();
		if (/^npm:/i.test(r)) {
			const sub = aliasTarget(r);
			if (sub === undefined) return false;
			if (sub.type !== "tag") return true;
		} else {
			if (!isRegistrySpec(r) || semver.validRange(r) !== null) return true;
		}
		// A dist-tag request, plain or behind an alias: only a copy locked
		// from a registry tarball answers it.
		const locked = lockPackages[relative(pluginsDir, dir).split(sep).join("/")];
		return isRecord(locked) && lockedFromRegistryTarball(locked);
	};
	const queue: string[] = [];
	const targetDir =
		target === undefined
			? undefined
			: join(nodeModulesPath, ...target.split("/"));
	const roots = [
		...scanInstalledPlugins(nodeModulesPath),
		...registeredDotScopedRoots(pluginsDir, nodeModulesPath),
	];
	for (const name of roots) {
		if (name === target || !isStorePackageRegistered(name)) continue;
		if (!storeManifestInstalls(pluginsDir, name)) continue;
		// Fail safe: only a source positively known to install its
		// dependencies into the store (registry or archive) keeps them.
		const source = storeDependencySpec(pluginsDir, name);
		if (source.kind !== "spec" || !installsDependencies(source.spec)) continue;
		const dir = join(nodeModulesPath, ...name.split("/"));
		// npm replaces a plugin whose installed version the store manifest no
		// longer accepts; its current dependencies may then go.
		const rootRange = storeManifestRange(pluginsDir, name);
		if (
			!installedSatisfies(byDir.get(dir)?.manifest, rootRange) ||
			!keptForRequest(dir, rootRange)
		)
			continue;
		queue.push(dir);
	}
	// Copies whose dependencies are followed. A copy is queued only through
	// an edge whose range accepts it, whatever order edges are visited in.
	const queued = new Set<string>(queue);
	while (queue.length > 0) {
		const dir = queue.shift();
		if (dir === undefined) break;
		const pkg = byDir.get(dir);
		// npm links a directory source (`file:` dir, install-links=false) and
		// installs none of its dependencies into the store, so it keeps none of
		// them for it: a copy there may be pruned. Follow nothing from a link.
		if (!pkg || pkg.symlink) continue;
		const manifest = pkg.manifest;
		if (!manifest) continue;
		for (const dep of declaredDependencies(manifest, true)) {
			const resolved = resolveStoreDependency(pluginsDir, dir, dep);
			// What is reached only through the target may go with it.
			if (resolved === undefined || resolved === targetDir) continue;
			// A dependency whose source cannot be positively classified as
			// registry or archive is not known to be kept: it stays blocking.
			const range = declaredRange(manifest, dep);
			if (range !== undefined && !installsDependencies(range)) {
				vetoed.add(resolved);
				continue;
			}
			// npm prunes an optional dependency that does not fit this
			// platform (a store moved from another OS or CPU): nothing keeps it.
			if (
				isOptionalDependency(manifest, dep) &&
				!fitsPlatform(byDir.get(resolved)?.manifest)
			) {
				vetoed.add(resolved);
				continue;
			}
			// A dist-tag request finding a copy locked from Git or a local
			// archive makes npm fetch the registry copy in its place: the
			// installed copy is replaced, so nothing keeps it.
			if (!keptForRequest(resolved, range)) {
				vetoed.add(resolved);
				continue;
			}
			needed.add(resolved);
			// npm replaces a copy the dependent's range rejects: the package
			// stays, but what the current copy depends on may go.
			if (
				!queued.has(resolved) &&
				installedSatisfies(
					byDir.get(resolved)?.manifest,
					declaredRange(manifest, dep),
				)
			) {
				queued.add(resolved);
				queue.push(resolved);
			}
		}
	}
	for (const dir of vetoed) needed.delete(dir);
	return needed;
}

/**
 * Registered plugins with a scoped, dot-prefixed name (`@scope/.plugin`, a
 * valid npm name). The general scan skips dot entries: npm also uses them for
 * retired copies (`@scope/.plugin-<hash>`), and the loader does not load them.
 * They count here only as roots whose dependencies npm keeps, and only when
 * npm will keep them too: the store manifest lists the name, the installed
 * manifest has that name, and the store lockfile records that copy. Without
 * the lockfile, npm's disk scan skips dot entries and may resolve the
 * dependencies again, so they stay blocking. Every store command passes
 * `--package-lock=true` (`STORE_NPM_FLAGS`), so a user's `package-lock=false`
 * cannot make npm ignore that lockfile. npm 10 and 11 prefer
 * `npm-shrinkwrap.json` over it, so a shrinkwrap keeps every root blocking.
 */
function registeredDotScopedRoots(
	pluginsDir: string,
	nodeModulesPath: string,
): string[] {
	let lockPackages: Record<string, unknown>;
	let storeDeps: string[];
	// npm 10 and 11 build from `npm-shrinkwrap.json` when present, whatever
	// `package-lock.json` records: fail closed rather than guess.
	if (existsSync(join(pluginsDir, "npm-shrinkwrap.json"))) return [];
	try {
		const lock: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package-lock.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		if (!isRecord(lock) || !isRecord(lock.packages)) return [];
		lockPackages = lock.packages;
		const pkg: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		if (!isRecord(pkg)) return [];
		storeDeps = [pkg.dependencies, pkg.optionalDependencies].flatMap((d) =>
			isRecord(d) ? Object.keys(d) : [],
		);
	} catch {
		return [];
	}
	const roots: string[] = [];
	for (const name of storeDeps) {
		if (!/^@[^/]+\/\./.test(name)) continue;
		const dir = join(nodeModulesPath, ...name.split("/"));
		if (!isC8ctlPluginPackage(dir)) continue;
		let manifest: unknown;
		try {
			manifest = JSON.parse(
				readFileSync(join(dir, "package.json"), "utf-8").replace(/^\uFEFF/, ""),
			);
		} catch {
			continue;
		}
		if (!isRecord(manifest)) continue;
		const locked = lockPackages[`node_modules/${name}`];
		if (
			!isRecord(locked) ||
			locked.link === true ||
			typeof manifest.version !== "string" ||
			locked.version !== manifest.version
		)
			continue;
		// npm keeps this copy only if it still answers the store's request:
		// a semver range the installed version satisfies, or, for any other
		// spec (tarball, file, git, URL), a lock entry resolved from exactly
		// that spec. Otherwise npm fetches the new source, replaces the copy
		// and may prune what it depended on.
		const storeRange = storeManifestRange(pluginsDir, name);
		if (storeRange !== undefined) {
			// A registry spec (range, version, dist-tag such as `next`, or
			// `npm:` alias): npm accepts the registry copy it locked, so a tag
			// is not compared with the locked tarball URL.
			if (isRegistrySpec(storeRange)) {
				if (!installedSatisfies(manifest, storeRange)) continue;
				if (!tagLockedRemotely(storeRange, locked)) continue;
			} else if (locked.resolved !== storeRange) continue;
		}
		// An npm alias (`@scope/.plugin@npm:real@1`) installs a manifest named
		// after the real package. Accept a differing name only when the store
		// spec is such an alias and the lock entry names the same package; a
		// retired copy whose name merely differs stays out.
		if (manifest.name !== name) {
			const range = storeManifestRange(pluginsDir, name);
			const aliased =
				range?.startsWith("npm:") === true &&
				installedSatisfies(manifest, range) &&
				typeof manifest.name === "string" &&
				locked.name === manifest.name;
			if (!aliased) continue;
		}
		// npm rebuilds this copy from its lock entry, so it keeps only the
		// dependencies the entry records: every one the installed manifest
		// declares must be there, or the guard would exempt a package npm
		// may prune.
		if (!lockMatchesDisk(pluginsDir, lockPackages, dir, manifest, locked))
			continue;
		roots.push(name);
	}
	return roots;
}

/** The `packages` map of the store lockfile, or undefined without one. */
function readStoreLockPackages(
	pluginsDir: string,
): Record<string, unknown> | undefined {
	if (existsSync(join(pluginsDir, "npm-shrinkwrap.json"))) return undefined;
	try {
		const lock: unknown = JSON.parse(
			readFileSync(join(pluginsDir, "package-lock.json"), "utf-8").replace(
				/^\uFEFF/,
				"",
			),
		);
		return isRecord(lock) && isRecord(lock.packages)
			? lock.packages
			: undefined;
	} catch {
		return undefined;
	}
}

function readManifest(dir: string): Record<string, unknown> | undefined {
	try {
		const pkg: unknown = JSON.parse(
			readFileSync(join(dir, "package.json"), "utf-8").replace(/^\uFEFF/, ""),
		);
		return isRecord(pkg) ? pkg : undefined;
	} catch {
		return undefined;
	}
}

/** A path with symlinks resolved where it exists (npm reports real paths). */
function canonicalPath(path: string): string {
	try {
		return realpathSync(resolve(path));
	} catch {
		return resolve(path);
	}
}

/** Whether `manifest` lists `dep` in its `optionalDependencies`. */
function isOptionalDependency(
	manifest: Record<string, unknown>,
	dep: string,
): boolean {
	const opt = manifest.optionalDependencies;
	return isRecord(opt) && Object.hasOwn(opt, dep);
}

/**
 * Whether npm installs a package with this manifest on the current platform:
 * its `os` and `cpu` lists (with `!` exclusions, as npm reads them) accept
 * `process.platform` and `process.arch`. An unreadable manifest fits (the
 * caller then treats the copy as kept, as before).
 */
export function fitsPlatform(
	manifest: Record<string, unknown> | undefined,
	platform: string = process.platform,
	arch: string = process.arch,
): boolean {
	if (manifest === undefined) return true;
	const accepts = (list: unknown, value: string): boolean => {
		if (typeof list === "string") list = [list];
		if (!Array.isArray(list) || list.length === 0) return true;
		const entries = list.filter((e): e is string => typeof e === "string");
		if (entries.includes(`!${value}`)) return false;
		const positives = entries.filter((e) => !e.startsWith("!"));
		if (positives.length === 0) return true;
		return positives.includes(value) || positives.includes("any");
	};
	return accepts(manifest.os, platform) && accepts(manifest.cpu, arch);
}

/**
 * The store directories npm itself would remove or replace when it runs
 * `planned` (e.g. `["install", "foo@2"]`) on the store: its `--dry-run`,
 * which resolves the tree (hoisting included) without touching the disk.
 * `"unknown"` when npm cannot plan the operation (offline, an unreachable
 * source, a transient network error that may clear before the real
 * operation runs), when the report cannot be captured or read, or when npm
 * plans removals or replacements without saying which (npm 10's count-only
 * report): the caller must assume any copy may go.
 */
export function npmPlannedRemovals(
	pluginsDir: string,
	planned: readonly string[],
): Set<string> | "unknown" {
	let stdout: string;
	// npm 10's `--dry-run` still rewrites the hidden lockfile
	// (`node_modules/.package-lock.json`) with the planned tree. Restore it
	// so a plan leaves the store byte-for-byte as it was.
	const hiddenLock = join(pluginsDir, "node_modules", ".package-lock.json");
	let hiddenLockBefore: Buffer | undefined;
	let hiddenLockTimes: { atime: Date; mtime: Date } | undefined;
	try {
		hiddenLockBefore = readFileSync(hiddenLock);
		const st = statSync(hiddenLock);
		hiddenLockTimes = { atime: st.atime, mtime: st.mtime };
	} catch (error) {
		// Only a missing file is absence. Any other read error (an unreadable
		// lockfile) would make the restore below delete an existing file, so
		// fail closed without running npm.
		if (!isRecord(error) || error.code !== "ENOENT") return "unknown";
		hiddenLockBefore = undefined;
	}
	try {
		stdout = npm({
			args: [
				...planned,
				"--prefix",
				pluginsDir,
				...STORE_NPM_FLAGS,
				"--dry-run",
				"--json",
				"--ignore-scripts",
			],
			stdout: true,
		}).stdout;
	} catch {
		// A failed plan says nothing reliable about the real operation: a
		// transient error (ECONNRESET) can clear before it runs, and a capture
		// failure (the report outgrew the buffer) does not affect inherited
		// stdio. Fail closed.
		return "unknown";
	} finally {
		try {
			if (hiddenLockBefore === undefined) rmSync(hiddenLock, { force: true });
			else if (
				!existsSync(hiddenLock) ||
				!readFileSync(hiddenLock).equals(hiddenLockBefore)
			)
				writeFileSync(hiddenLock, hiddenLockBefore);
			// Restore the timestamps even when the bytes match: npm trusts the
			// hidden lockfile only while it is newer than the package folders,
			// so a fresh mtime would make an already-stale lockfile look fresh.
			if (hiddenLockTimes !== undefined)
				utimesSync(hiddenLock, hiddenLockTimes.atime, hiddenLockTimes.mtime);
		} catch {
			// Best effort: npm rebuilds a stale hidden lockfile from disk.
		}
	}
	// npm succeeded, so the real operation can too: a report that is missing
	// (`loglevel=silent` suppresses it) or unreadable cannot confirm any copy
	// survives.
	let report: unknown;
	try {
		const start = stdout.indexOf("{");
		report = JSON.parse(start < 0 ? stdout : stdout.slice(start));
	} catch {
		return "unknown";
	}
	if (!isRecord(report)) return "unknown";
	// npm 10 reports only counts (`removed: 1`, `changed: 1`), not which
	// packages: a count with no path list cannot confirm any copy survives.
	for (const [list, count] of [
		["remove", "removed"],
		["change", "changed"],
	] as const) {
		if (Array.isArray(report[list])) continue;
		const n = report[count];
		if (n === undefined || n === 0) continue;
		return "unknown";
	}
	const removed = new Set<string>();
	const addPath = (entry: unknown): void => {
		if (isRecord(entry) && typeof entry.path === "string")
			removed.add(canonicalPath(entry.path));
	};
	if (Array.isArray(report.remove)) for (const e of report.remove) addPath(e);
	if (Array.isArray(report.change))
		for (const e of report.change) if (isRecord(e)) addPath(e.from);
	return removed;
}

/**
 * Whether npm, rebuilding the tree from its lockfile, keeps every package the
 * disk walk follows from `rootDir`: at each hop, every dependency the
 * installed manifest declares must be recorded by the lock entry, resolve in
 * the lockfile to the same location it resolves to on disk, and be locked at
 * the installed version. Anything else (a nested lock location missing on
 * disk, a transitive dependency the lock omits) fails closed.
 */
function lockMatchesDisk(
	pluginsDir: string,
	lockPackages: Record<string, unknown>,
	rootDir: string,
	rootManifest: Record<string, unknown>,
	rootLocked: Record<string, unknown>,
): boolean {
	const lockKey = (dir: string): string =>
		relative(pluginsDir, dir).split(sep).join("/");
	const lockResolve = (from: string, dep: string): string | undefined => {
		let current = from;
		for (;;) {
			const candidate = `${current}/node_modules/${dep}`;
			if (isRecord(lockPackages[candidate])) return candidate;
			const at = current.lastIndexOf("/node_modules/");
			if (at < 0) {
				const top = `node_modules/${dep}`;
				return isRecord(lockPackages[top]) ? top : undefined;
			}
			current = current.slice(0, at);
		}
	};
	const visited = new Set<string>();
	const queue: Array<{
		dir: string;
		manifest: Record<string, unknown>;
		locked: Record<string, unknown>;
	}> = [{ dir: rootDir, manifest: rootManifest, locked: rootLocked }];
	while (queue.length > 0) {
		const item = queue.shift();
		if (item === undefined) break;
		if (visited.has(item.dir)) continue;
		visited.add(item.dir);
		const lockedDeps = new Map<string, unknown>();
		for (const d of [
			item.locked.peerDependencies,
			item.locked.dependencies,
			item.locked.optionalDependencies,
		])
			if (isRecord(d))
				for (const [k, v] of Object.entries(d)) lockedDeps.set(k, v);
		const optionalDeps = item.manifest.optionalDependencies;
		for (const dep of declaredDependencies(item.manifest, true)) {
			if (!lockedDeps.has(dep)) return false;
			const request = lockedDeps.get(dep);
			const onDisk = resolveStoreDependency(pluginsDir, item.dir, dep);
			const key = lockResolve(lockKey(item.dir), dep);
			if (onDisk === undefined) {
				// npm leaves an optional dependency off disk when it does not
				// fit this platform (e.g. `fsevents` on Linux): nothing to keep
				// on that branch, so skip it and check the rest.
				const lockedOptional =
					key === undefined ||
					(isRecord(lockPackages[key]) &&
						Reflect.get(lockPackages[key], "optional") === true);
				if (
					isRecord(optionalDeps) &&
					Object.hasOwn(optionalDeps, dep) &&
					lockedOptional
				)
					continue;
				return false;
			}
			if (
				isOptionalDependency(item.manifest, dep) &&
				!fitsPlatform(readManifest(onDisk))
			)
				// npm prunes it on this platform: nothing to keep on that branch.
				continue;
			if (key === undefined || key !== lockKey(onDisk)) return false;
			const locked = lockPackages[key];
			if (!isRecord(locked) || locked.link === true) return false;
			let manifest: unknown;
			try {
				manifest = JSON.parse(
					readFileSync(join(onDisk, "package.json"), "utf-8").replace(
						/^\uFEFF/,
						"",
					),
				);
			} catch {
				return false;
			}
			if (
				!isRecord(manifest) ||
				typeof manifest.version !== "string" ||
				locked.version !== manifest.version ||
				// npm re-resolves a copy that misses the request the lock
				// records, and may prune what that copy depended on.
				(typeof request === "string" &&
					(!installedSatisfies(manifest, request) ||
						// Only a registry request is answered by a registry
						// tarball; a literal remote request is checked against
						// its exact source below.
						(isRegistrySpec(request) && !tagLockedRemotely(request, locked))))
			)
				return false;
			// npm also checks an archive, URL, Git or path request against the
			// source the copy was locked from, and replaces a copy from another
			// source. Accept only a remote request locked from exactly that
			// source; a local path resolves relative to the requesting package
			// and the lockfile differently, so it fails closed.
			if (typeof request === "string" && !isRegistrySpec(request)) {
				const remote = /^[a-z][a-z0-9+.-]*:\/\//i.test(request.trim());
				if (!remote || locked.resolved !== request.trim()) return false;
			}
			queue.push({ dir: onDisk, manifest, locked });
		}
	}
	return true;
}

/**
 * Scan node_modules for installed plugins
 */
export function scanInstalledPlugins(nodeModulesPath: string): Set<string> {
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
export function isUrlSource(source: string): boolean {
	return (
		source.includes("://") ||
		source.startsWith("git+") ||
		// SSH scp-style Git source with any user (`deploy@host:org/x.git`).
		// npm alias specs (`name@npm:real`) also match, so callers check
		// parseNpmAliasSource first.
		/^[^@/:\s]+@[^:/@\s]+:/.test(source) ||
		source.startsWith("github:") ||
		isGitOrRemoteSpec(source)
	);
}

/**
 * A Git or remote spec, named or not (`user/foo-js`, `foo@bar/foo`,
 * `@s/alias@github:org/repo`, `alias@https://host/p.tgz`), classified as
 * npm does.
 */
function isGitOrRemoteSpec(source: string): boolean {
	try {
		const parsed = npa(source);
		return parsed.type === "git" || parsed.type === "remote";
	} catch {
		return false;
	}
}

/**
 * Whether a plugin source is a local file source: a `file:` URL or a named
 * local spec (`alias@file:…`, `@scope/alias@file:…`). Such sources have no
 * version selector, so versioned upgrades and downgrades must reject them.
 */
export function isFileSource(source: string): boolean {
	return /^(?:(?:@[^/@\s]+\/)?[^/@\s]+@)?file:/i.test(source);
}

/**
 * Resolve npm install target based on source type and version
 */
export function resolveInstallTarget(
	source: string,
	packageName: string,
	version?: string,
): string {
	if (!version) {
		return latestInstallTarget(source);
	}

	// npm alias source (`alias@npm:real[@range]`): keep the alias and pin the
	// real package, so the install never fetches an unrelated `alias` package.
	// Checked before the URL test: an alias named `git` gives `git@npm:...`,
	// which would otherwise look like an SSH Git source.
	const alias = parseNpmAliasSource(source);
	if (alias) return `${alias.alias}@npm:${alias.real}@${version}`;
	if (isUrlSource(source)) return `${source.split("#")[0]}#${version}`;
	return `${stripVersionSuffix(packageName)}@${version}`;
}

/**
 * Unpinned form of a plugin source: the npm name, alias or URL without the
 * version or ref a `downgrade`/versioned `upgrade` pinned. Local (`file:`)
 * and other sources are returned unchanged. The registry name may itself be
 * version-qualified (`load plugin foo@0.9.0`), so the npm name comes from the
 * source with its version stripped, never from the registry name.
 */
export function unpinnedSource(source: string): string {
	if (isLocalSource(source)) return source;
	const alias = parseNpmAliasSource(source);
	if (alias) return `${alias.alias}@npm:${alias.real}`;
	if (isUrlSource(source)) return source.split("#")[0];
	const bare = stripVersionSuffix(source);
	return NPM_PACKAGE_NAME.test(bare) ? bare : source;
}

/**
 * Install target for a plain `upgrade plugin <name>`: the latest release
 * (or the default ref of a URL source), never a version pinned earlier.
 */
export function latestInstallTarget(source: string): string {
	if (isLocalSource(source)) return source;
	const base = unpinnedSource(source);
	if (parseNpmAliasSource(base) || NPM_PACKAGE_NAME.test(base)) {
		return `${base}@latest`;
	}
	return base;
}

/**
 * Local sources (`file:` specs, paths, tarballs such as `my-plugin.tgz`) are
 * reinstalled as stored: they have no registry version to move to.
 */
export function isLocalSource(source: string): boolean {
	// URL/Git sources are never local, even when a ref ends in `.tgz`.
	if (parseNpmAliasSource(source) || isUrlSource(source)) return false;
	return (
		source.startsWith("file:") ||
		/^(\.{1,2}|~)?[\\/]/.test(source) ||
		/^[a-z]:[\\/]/i.test(source) ||
		ARCHIVE_SUFFIX.test(source)
	);
}

/**
 * Flags for every npm command run on the plugin store. They include every
 * dependency type explicitly so a user's npm config (`omit=dev`,
 * `omit=optional`, `production=true`, `NODE_ENV=production`) can never make
 * npm prune plugins the store manifest lists in those fields: `--include`
 * takes precedence over `--omit`. `--legacy-peer-deps=false` overrides a
 * user's `legacy-peer-deps=true`, under which npm ignores peerDependencies
 * entirely and could prune plugins kept only as required peers.
 * `--package-lock=true` overrides a user's `package-lock=false`, under which
 * npm ignores the store lockfile the store guard relies on.
 */
export const STORE_NPM_FLAGS = [
	"--include=prod",
	"--include=dev",
	"--include=optional",
	"--include=peer",
	"--legacy-peer-deps=false",
	"--package-lock=true",
];

/**
 * npm package-name check, following validate-npm-package-name's rules for
 * legacy names: an optional `@scope/` then a name, each URL-safe
 * (`encodeURIComponent` leaves it unchanged), and the whole name not starting
 * with `.` or `_` (so `@scope/_plugin` and `@scope/.plugin` are valid). The
 * segments `.` and `..` are rejected too: the name becomes a path under
 * node_modules, so traversal must never pass.
 */
export const NPM_PACKAGE_NAME = {
	test(name: string): boolean {
		if (!name || name.trim() !== name) return false;
		if (name.startsWith(".") || name.startsWith("_")) return false;
		const m = /^(?:@([^/]+)\/)?([^/]+)$/.exec(name);
		if (!m) return false;
		const segments = [m[1], m[2]].filter((x): x is string => x !== undefined);
		return segments.every(
			(seg) =>
				seg !== "." &&
				seg !== ".." &&
				seg.toLowerCase() !== "node_modules" &&
				encodeURIComponent(seg) === seg,
		);
	},
};

/**
 * Parse an npm alias spec `alias@npm:real[@range]` (either side may be scoped).
 */
export function parseNpmAliasSource(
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
export function stripVersionSuffix(spec: string): string {
	const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
	return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * Whether a store package is already registered, also under a version-pinned
 * or aliased registration (`load plugin foo@1.2.3` registers `foo@1.2.3`).
 */
export function isStorePackageRegistered(packageName: string): boolean {
	if (isPluginRegistered(packageName)) return true;
	return getRegisteredPlugins().some(
		(p) => stripVersionSuffix(p.name) === packageName,
	);
}

/**
 * npm source to record for a store package: its directory name, or an alias
 * spec `dir@npm:real` when package.json names a different package.
 */
export function storePackageSource(
	pluginsDir: string,
	packageName: string,
): string {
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
export function storeDependencySpec(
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
 * npm keeps a copy for a dist-tag request (`next`) only when its lock entry
 * was resolved from a remote source; it does not compare that URL with the
 * tag. A tag whose entry has no `resolved` value or a local archive is
 * re-fetched, so it fails closed. Ranges and versions pass through.
 */
function tagLockedRemotely(
	spec: string,
	locked: Record<string, unknown>,
): boolean {
	const s = spec.trim();
	if (/^npm:/i.test(s) || s === "" || semver.validRange(s) !== null)
		return true;
	// Only a registry tarball answers a tag: a copy locked from Git (any
	// `git+…://` URL, which a scheme regex would take for remote) or a local
	// archive is re-fetched from the registry.
	return lockedFromRegistryTarball(locked);
}

/**
 * Whether a lock entry was resolved from a remote (http/https) archive, as
 * npm records a registry copy. Classified by npm-package-arg, so a Git URL
 * (`git+https://…`, `git+ssh://…`) or a local file is not.
 */
function lockedFromRegistryTarball(locked: Record<string, unknown>): boolean {
	const resolved = locked.resolved;
	if (typeof resolved !== "string" || resolved.trim() === "") return false;
	try {
		const parsed = npa(resolved.trim());
		return (
			parsed.type === "remote" && /^https?:\/\//i.test(parsed.fetchSpec ?? "")
		);
	} catch {
		return false;
	}
}

/**
 * Whether an npm dependency spec resolves through the npm registry: a version,
 * range or dist-tag, or an `npm:` alias. File, directory, tarball, URL and git
 * specs are not.
 */
export function isRegistrySpec(spec: string): boolean {
	const s = spec.trim();
	if (/^npm:/i.test(s)) return true;
	if (s.includes(":") || s.includes("/") || s.includes("\\")) return false;
	// npm treats a spec starting with "." (".", "..", ".local-plugin") as a path.
	if (s.startsWith(".")) return false;
	if (ARCHIVE_SUFFIX.test(s)) return false;
	// Versions, ranges, and dist-tags (URI-safe punctuation like "next!" or "canary(1)").
	return /^[\w.^~<>=|*+!'()\s-]*$/.test(s);
}

/**
 * Whether npm installs a package from `spec` as a copy in the store, together
 * with its dependencies: a registry spec or an archive (a `.tgz`/`.tzst`/
 * `.tar`/`.tar.gz`/`.tar.zst` file or URL). Anything else (a directory, Git, an unrecognised
 * shape) is not positively classified, so the store guard treats it as
 * unregistered (fail safe).
 */
function installsDependencies(spec: string): boolean {
	if (isRegistrySpec(spec)) return true;
	const s = spec.trim();
	if (/^git(?:\+[a-z]+)?:|^(?:github|gitlab|bitbucket|gist):/i.test(s))
		return false;
	if (!ARCHIVE_SUFFIX.test(s)) return false;
	// A URL has no whitespace and its path ends before `?`/`#`; a filesystem
	// path may contain spaces (`file:../plugin builds/qa-a.tgz`).
	if (/^https?:\/\//i.test(s)) return /^https?:\/\/[^\s#?]+$/i.test(s);
	return /^(?:file:|\.{0,2}\/)[^#?]+$/i.test(s);
}

/**
 * Adopt a limbo plugin (#1049): one present in the plugin store
 * (`plugins/node_modules`) but missing from the registry (`plugins.json`).
 * Startup loading scans the store, so such a plugin works; registering it with
 * its npm source lets the registry-driven verbs (upgrade, downgrade, sync)
 * manage it. Returns true when the plugin was adopted.
 */
export function adoptLimboPlugin(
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
			`Plugin ${packageName} is not in the registry and was installed from a non-registry source; not adopting it. To register it again, run "c8ctl unload plugin ${packageName} --force", then "c8ctl load plugin --from <source>".`,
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
 * Remove `name` from every dependency field of the store manifest. Best
 * effort: a missing or malformed manifest is left as is.
 */
export function dropStoreManifestEntry(pluginsDir: string, name: string): void {
	const manifestPath = join(pluginsDir, "package.json");
	try {
		const raw = readFileSync(manifestPath, "utf-8").replace(/^\uFEFF/, "");
		const pkg: unknown = JSON.parse(raw);
		if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) return;
		let changed = false;
		for (const field of [
			"dependencies",
			"optionalDependencies",
			"devDependencies",
			"peerDependencies",
			"peerDependenciesMeta",
		]) {
			const deps: unknown = Reflect.get(pkg, field);
			if (typeof deps !== "object" || deps === null) continue;
			if (Object.hasOwn(deps, name)) {
				Reflect.deleteProperty(deps, name);
				changed = true;
			}
		}
		if (changed)
			writeFileSync(manifestPath, `${JSON.stringify(pkg, null, 2)}\n`);
	} catch {
		// leave the manifest as is
	}
}

/**
 * Refuse to modify the shared plugin store while it holds unregistered
 * (limbo) plugins: an npm install or uninstall reconciles the whole store and
 * could remove or replace them. `target` is the plugin the operation
 * installs, replaces or removes: it is never itself blocking. With `force`
 * the operation goes ahead after a warning. A plugin that a registered
 * plugin depends on does not block: npm keeps it. Dependencies of `target`, or
 * of `replaces` (a plugin the operation may replace), do not count. A
 * `replaces` of null means the source does not name its package, so it may
 * replace any package in the store, registered or not (an intermediate
 * dependency too): no dependency is exempt then.
 */
export function assertNoUnknownSourcePlugins(
	logger: Logger,
	pluginsDir: string,
	force: boolean | undefined,
	target?: string,
	replaces: string | null | undefined = target,
	planned?: readonly string[],
): void {
	const nodeModulesPath = join(pluginsDir, "node_modules");
	const installed = scanInstalledPlugins(nodeModulesPath);
	let blocking = [...installed].filter(
		(name) => name !== target && !isStorePackageRegistered(name),
	);
	if (blocking.length > 0) {
		// A dependency of a registered plugin is one npm needs and keeps.
		const needed =
			replaces === null
				? new Set<string>()
				: storeDirsNeededByRegisteredPlugins(pluginsDir, replaces);
		const exempt = blocking.filter((name) =>
			needed.has(join(nodeModulesPath, ...name.split("/"))),
		);
		blocking = blocking.filter((name) => !exempt.includes(name));
		// The model above predicts which copies npm keeps; npm's own
		// resolution (a dry run of the operation) has the last word, so a
		// hoisting conflict that makes npm replace or prune an exempt plugin
		// still blocks.
		if (exempt.length > 0 && planned !== undefined) {
			const removed = npmPlannedRemovals(pluginsDir, planned);
			if (removed === "unknown") blocking.push(...exempt);
			else
				blocking.push(
					...exempt.filter((name) =>
						removed.has(
							canonicalPath(join(nodeModulesPath, ...name.split("/"))),
						),
					),
				);
		}
	}
	if (blocking.length === 0) return;
	const list = blocking.join(", ");
	if (force) {
		logger.warn(
			`Modifying the plugin store although it holds unregistered plugin(s) ${list} (--force): npm may remove or replace them.`,
		);
		return;
	}
	logger.info(
		`Register each one with "c8ctl load plugin <name>" (or "c8ctl load plugin --from <source>"), remove it with "c8ctl unload plugin <name> --force", or pass --force to proceed anyway.`,
		{ essential: true },
	);
	throw new Error(
		`Not modifying the plugin store: it holds unregistered plugin(s) ${list}, which npm could remove or replace.`,
	);
}

/**
 * The spellings under which a registered plugin `source` URL can appear in
 * output (verbatim, npm-install-spec and JSON-escaped), passed to core
 * `redactText` as `knownUrls` so a query value with spaces (`?auth=Bearer x`)
 * is masked as a whole; the free-text tokenizer covers everything else.
 * A non-URL source has no known spellings.
 */
export function pluginSourceUrlSpellings(source: string): string[] {
	// Output is terminal-sanitized before redaction, so controls inside the
	// URL (even its scheme) must not hide it from detection: spell both the
	// raw source (diagnostics) and its sanitized form (rendered output).
	const clean = sanitizeTerminalText(source);
	// A `file:` URL with no userinfo, query or fragment carries nothing to
	// redact; its path (which may legitimately contain `#` or `%`, encoded
	// in the URL) must stay visible in npm's diagnostics.
	if (isPlainFileUrl(clean)) return [];
	const raw = urlSpellings(source);
	if (clean === source) return raw;
	const sanitized = urlSpellings(clean);
	// A source that is a URL only once sanitized still has raw spellings.
	const rawFallback =
		raw.length === 0 && sanitized.length > 0 ? spell([source]) : [];
	return [...new Set([...raw, ...rawFallback, ...sanitized])];
}

/**
 * The known URL spellings for an npm run against the shared plugin store:
 * the given install sources plus every registered plugin's source, since
 * npm reconciles the whole store and may report any of them.
 */
export function storeSourceUrlSpellings(...sources: string[]): string[] {
	const all = [
		...sources,
		...getRegisteredPlugins().map((p) => p.source),
	].filter((s): s is string => typeof s === "string" && s.length > 0);
	return [...new Set(all.flatMap((s) => pluginSourceUrlSpellings(s)))];
}

function isPlainFileUrl(source: string): boolean {
	if (source !== source.trim() || !/^file:/i.test(source)) return false;
	try {
		const url = new URL(source);
		return (
			url.protocol === "file:" &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			!/[?#@]/.test(source)
		);
	} catch {
		return false;
	}
}

function stripGitPrefix(spec: string): string {
	return spec.replace(/^((?:(?:@[^/@\s]+\/)?[^/@\s:]+@)?\s*)git\+/i, "$1");
}

function spell(bases: string[]): string[] {
	// npm's Git diagnostics drop the `git+` transport prefix
	// (`git+https://…` is reported as `https://…`), so spell the stripped
	// form too, or a credential in it survives redaction.
	const known = [
		...new Set(
			bases
				.flatMap((b) => [b, toNpmInstallSpec(b)])
				.flatMap((b) => [b, stripGitPrefix(b)])
				// npm's `git ls-remote` diagnostic also drops a `#<committish>`
				// fragment (pinned sources, versioned upgrades), so spell the
				// fragment-free remote too. Strip from the first `#`: a committish
				// may itself contain `#`, and npm drops the whole fragment.
				.flatMap((b) => [b, b.replace(/#.*$/s, "")])
				// npm masks a userinfo password as `***` in its diagnostics
				// (`https://alice:***@host/…`), so spell the masked form too, or
				// a query credential after it survives redaction.
				.flatMap((b) => [
					b,
					b.replace(/^([^/?#]*\/\/[^/?#@:]*):[^/?#@]*@/s, "$1:***@"),
				]),
		),
	].filter((u) => u.length > 0);
	return [...known, ...known.map((u) => JSON.stringify(u).slice(1, -1))];
}

function urlSpellings(source: string): string[] {
	// Detect on the form a URL parser sees: WHATWG URL parsing strips tabs
	// and line breaks anywhere and trims surrounding whitespace, so
	// `ht\tps://…` and ` alias@https://…` must not hide the URL. The
	// original spellings are kept for replacement.
	const detect = source.replace(/[\t\n\r]/g, "").trim();
	const trimmed = source.trim();
	// A named source (`alias@https://…`) carries its URL after the alias;
	// spell both the whole spec and its URL part so neither leaks.
	const namedRe = /^((?:@[^/@\s]+\/)?[^/@\s:]+)@(.+)$/s;
	const named = namedRe.exec(detect);
	// Any scheme URL counts here (`ssh://`, `git+http://`, …), not only the
	// narrower `--from` allowlist: a registered source of any scheme may
	// carry credentials.
	// WHATWG parsing accepts any `scheme:` without slashes too
	// (`https:/host`, `http:host`, `file:./p?auth=…`, `git+ssh:host`), so
	// every scheme-prefixed source counts. One-letter schemes are excluded:
	// they are Windows drive letters (`C:\\plugins`), not URLs. The
	// character after the colon does not matter (`file: ./p?auth=…`).
	// `npm:` is an npm alias spec (`alias@npm:pkg@1.0.0`), not a URL.
	const isUrl = (s: string) =>
		isAcceptedUrl(s) || (/^[a-z][a-z0-9+.-]+:/i.test(s) && !/^npm:/i.test(s));
	// scp-style git sources (`git@host:repo.git`, `git@127.0.0.1:r?auth=…`)
	// are URLs to npm and git, so they may carry credentials too.
	// `alias@npm:pkg` and `alias@file:…` are named sources, not scp hosts.
	// After an alias is stripped (`alias@git@gitserver:r`), a remaining
	// `user@host:` is an scp source even with a single-label host: the
	// alias form (`np@file:…`) was already consumed.
	const isScp = (s: string, afterAlias = false) => {
		const m = /^[^@\s/:]+@([^@\s/:]+:.*)$/s.exec(s);
		// A dotted host (`example.com:`) is an scp host, not a scheme.
		return (
			m !== null &&
			!/^npm:/i.test(m[1]) &&
			(afterAlias || !isUrl(m[1]) || /^[^:]*\./.test(m[1]))
		);
	};
	if (isUrl(detect) || isScp(detect)) return spell([source, trimmed, detect]);
	// Whitespace after the alias separator is trimmed like a URL parser does.
	const namedUrl = named?.[2]?.trim();
	if (!(named && namedUrl && (isUrl(namedUrl) || isScp(namedUrl, true))))
		return [];
	// The alias has no whitespace, so the original URL part follows its `@`.
	const rawUrl = trimmed.slice(trimmed.indexOf("@", named[1].length) + 1);
	// Spell only the URL part: the alias is not a credential, and spelling
	// the whole spec would mask a credential-free `np@file:///p` because
	// of the alias separator.
	return spell([rawUrl, rawUrl.trim(), named[2], namedUrl]);
}
