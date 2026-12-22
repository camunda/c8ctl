// @ts-check
/**
 * c8ctl-plugin-cluster
 *
 * Download, start, and stop a local Camunda 8 cluster via c8run.
 *
 * Usage:
 *   c8ctl cluster start [<version>] [--debug]
 *   c8ctl cluster stop  [<version>]
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod } from 'node:fs/promises';
import { homedir, arch as osArch, constants as osConstants, platform as osPlatform } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
  DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
  describeDownloadFailure,
  errorChain,
  formatErrorWithCause,
  isRetryableDownloadError,
  quoteForHint,
  redactText,
  redactUrl,
  downloadWithRetry as sharedDownloadWithRetry,
} from '../shared/download.ts';
import { formatBytes } from '../shared/format.ts';
import { startActivity } from '../shared/setup-progress.ts';

/** @typedef {{ version: string, pid: number, signature: string | null, signalable: boolean }} PidfileSurvivor */
/** @typedef {{ version: string, pids: number[], signatures: Record<number, string>, pidfileSurvivors: PidfileSurvivor[], port?: number, active?: boolean, startupFailed?: boolean }} RunningClusterRecord */
/** @typedef {{ version?: string | null, pids?: number[], signatures?: Record<number, string>, pidfileSurvivors?: PidfileSurvivor[], port?: number, active?: boolean, startupFailed?: boolean }} RunningClusterRecordUpdate */
/** @typedef {{ pid: number, signature?: string | null, operation?: string, launcher?: { pid: number, signature?: string | null } }} VersionLockOwner */

export { describeDownloadFailure, errorChain, formatErrorWithCause, quoteForHint };

// ---------------------------------------------------------------------------
// Version aliases – dynamic discovery with package.json fallback
// ---------------------------------------------------------------------------

// C8CTL_C8RUN_DOWNLOAD_URL overrides the download center base URL (e.g. for
// mirrors or tests that must not depend on network access).
export function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

const DOWNLOAD_BASE_URL = `${stripTrailingSlashes(process.env.C8CTL_C8RUN_DOWNLOAD_URL || 'https://downloads.camunda.cloud/release/camunda/c8run/')}/`;

const _pluginPackageJson = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf-8'),
);
const _fallbackAliases = _pluginPackageJson.c8ctl.versionAliases;
const KNOWN_ALIAS_NAMES = new Set(['stable', 'alpha']);

function isVersionAlias(versionSpec) {
  return KNOWN_ALIAS_NAMES.has(versionSpec);
}

/**
 * Detect a major.minor version pattern (e.g. "8.8", "8.9", "9.0").
 * These are rolling releases on the download server and behave like aliases:
 * their content changes over time, so ETag-based update checks apply.
 */
export function isMinorVersionPattern(versionSpec) {
  return /^\d+\.\d+$/.test(versionSpec);
}

/**
 * A "rolling version" is any version spec whose remote content can change
 * over time: named aliases (stable, alpha) and major.minor patterns (8.8, 8.9).
 * Pinned versions like 8.9.0-alpha5 are NOT rolling.
 */
export function isRollingVersion(versionSpec) {
  return isVersionAlias(versionSpec) || isMinorVersionPattern(versionSpec);
}

/**
 * Extract the leading major.minor pair from a version string.
 * Accepts minor patterns ("8.10") and concrete versions ("8.10.0-alpha1").
 * Returns { major, minor } or null if the string has no major.minor prefix.
 */
export function majorMinorOf(version) {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/**
 * True when the remote alias target is a strictly newer minor line than the
 * locally resolved version. The remote alias always resolves to a major.minor
 * pattern (e.g. "8.10"), whereas the resolved version may be a concrete pin
 * (e.g. "8.10.0-alpha1") within that same minor line. Comparing the raw
 * strings produces false positives (#434): "8.10" !== "8.10.0-alpha1" even
 * though no newer release exists. Compare at the major.minor level instead.
 */
export function isRemoteMinorNewer(remoteVersion, resolvedVersion) {
  const remote = majorMinorOf(remoteVersion);
  const resolved = majorMinorOf(resolvedVersion);
  // If either side is unparseable, fall back to the previous behavior (string inequality).
  if (!remote || !resolved) return remoteVersion !== resolvedVersion;
  return remote.major > resolved.major || (remote.major === resolved.major && remote.minor > resolved.minor);
}

/**
 * Fetch the c8run download directory listing and discover the latest
 * stable and alpha minor versions.
 *
 * Returns { stable: "X.Y", alpha: "X.Y" } or null on failure.
 */
export async function discoverLatestVersions() {
  try {
    const response = await fetch(DOWNLOAD_BASE_URL);
    if (!response.ok) return null;
    const html = await response.text();
    return parseVersionsFromHtml(html);
  } catch {
    return null;
  }
}

/**
 * Parse the HTML directory listing from the download server to extract
 * the latest stable and alpha minor versions.
 *
 * - Minor version directories (e.g. "8.8/", "8.9/") are rolling releases
 *   updated in-place.
 * - An alpha train exists when there are "X.Y.0-alphaN/" directories
 *   for a given minor that has NOT yet shipped a GA release (any X.Y.Z/
 *   directory without a prerelease suffix).
 *   The highest such minor is the alpha train.
 * - stable = highest minor that is NOT in the alpha train.
 * - alpha  = highest minor overall (regardless of alpha train membership).
 */
export function parseVersionsFromHtml(html) {
  // Match minor-version directories like "8.8/", "8.9/"
  const minorMatches = [...html.matchAll(/href="(\d+\.\d+)\/"/g)].map((m) => m[1]);
  // Match alpha directories like "8.9.0-alpha5/"
  const alphaMatches = [...html.matchAll(/href="(\d+\.\d+)\.0-alpha\d+\/"/g)].map((m) => m[1]);
  // Match GA release directories like "8.9.0/" or "8.10.4/". Any non-prerelease
  // X.Y.Z directory proves the minor has shipped: a listing can contain a patch
  // release without the X.Y.0 directory (e.g. "8.6.11/" without "8.6.0/").
  const gaMatches = [...html.matchAll(/href="(\d+\.\d+)\.\d+\/"/g)].map((m) => m[1]);

  if (minorMatches.length === 0) return null;

  const compareSemver = (a, b) => {
    const [aMaj, aMin] = a.split('.').map(Number);
    const [bMaj, bMin] = b.split('.').map(Number);
    return aMaj - bMaj || aMin - bMin;
  };

  const sortedMinors = [...new Set(minorMatches)].sort(compareSemver);
  const gaSet = new Set(gaMatches);

  // A minor is only in the alpha train if it has alpha dirs but NO GA release yet.
  // Once X.Y.0/ exists, that minor has graduated.
  const alphaOnlyMinors = [...new Set(alphaMatches)].filter((v) => !gaSet.has(v));
  const alphaSet = new Set(alphaOnlyMinors);

  const highestMinor = sortedMinors[sortedMinors.length - 1];

  // Stable = highest minor that is NOT in the alpha train
  const stable = sortedMinors.filter((v) => !alphaSet.has(v)).pop() || highestMinor;

  return {
    stable,
    alpha: highestMinor,
  };
}

// Cache the discovery result for the process lifetime
/** @type {{ stable: string, alpha: string } | null | undefined} */
let _dynamicAliases;

async function getDynamicAliases() {
  if (_dynamicAliases === undefined) {
    _dynamicAliases = await discoverLatestVersions();
  }
  return _dynamicAliases;
}

/**
 * @param {string} versionSpec
 * @param {{ preferLocal?: boolean, offline?: boolean, cacheDir?: string, persist?: boolean, includeRecoverable?: boolean }} [options]
 */
export async function resolveVersion(
  versionSpec,
  { preferLocal = false, offline = false, cacheDir, persist = true, includeRecoverable = false } = {},
) {
  if (!isVersionAlias(versionSpec)) {
    // start: a linked local build in a rolling minor line ("8.10") wins over
    // the rolling download, so a developer's own build is what runs.
    if (preferLocal && cacheDir && !includeRecoverable && isMinorVersionPattern(versionSpec)) {
      return findLinkedAliasTarget(cacheDir, versionSpec, versionSpec) ?? versionSpec;
    }
    return versionSpec;
  }

  // offline: commands that act only on local installs (stop) never query the
  // Download Center. Use the persisted mapping, then the bundled fallback.
  if (offline) {
    return (cacheDir && readLocalAliasMapping(cacheDir, versionSpec)) ?? _fallbackAliases[versionSpec] ?? versionSpec;
  }

  // start: use cached alias if the version is installed (deterministic)
  if (preferLocal && cacheDir) {
    const local = readLocalAliasMapping(cacheDir, versionSpec, { includeRecoverable, preferLinked: true });
    if (local) return local;
  }

  // Try remote discovery
  const dynamic = await getDynamicAliases();

  if (dynamic?.[versionSpec]) {
    // Persist for offline use and future preferLocal lookups
    // persist: false (dry-run) must not write the alias cache (#927).
    if (cacheDir && persist) {
      storeLocalAliasMapping(cacheDir, versionSpec, dynamic[versionSpec]);
    }
    // start: an installed pin in the remote target's minor line ("8.9.1" for
    // "8.9") satisfies the alias, even before any alias mapping was cached.
    if (preferLocal && cacheDir) {
      const installed = findInstalledAliasTarget(cacheDir, dynamic[versionSpec], versionSpec, {
        includeRecoverable,
        preferLinked: true,
      });
      if (installed) return installed;
    }
    return dynamic[versionSpec];
  }

  // start, remote unavailable: a linked build in the bundled fallback's line still wins.
  if (preferLocal && cacheDir && !includeRecoverable && _fallbackAliases[versionSpec]) {
    const linked = findLinkedAliasTarget(cacheDir, _fallbackAliases[versionSpec], versionSpec);
    if (linked) return linked;
  }

  // Remote unavailable — fall back to persisted alias if the version is installed
  if (!preferLocal && cacheDir) {
    const local = readLocalAliasMapping(cacheDir, versionSpec, { includeRecoverable });
    if (local) return local;
  }

  // Last resort: hardcoded fallback from package.json
  return _fallbackAliases[versionSpec] ?? versionSpec;
}

function getAliasMappingPath(cacheDir, alias) {
  return join(cacheDir, `alias-${alias}.resolved`);
}

function readLocalAliasMapping(cacheDir, alias, { includeRecoverable = false, preferLinked = false } = {}) {
  const filePath = getAliasMappingPath(cacheDir, alias);
  if (!existsSync(filePath)) return null;
  try {
    // Only use the cached mapping if the version is actually installed
    return findInstalledAliasTarget(cacheDir, readFileSync(filePath, 'utf-8').trim(), alias, {
      includeRecoverable,
      preferLinked,
    });
  } catch {
    return null;
  }
}

/**
 * Return the installed version that satisfies an alias target, or null.
 * An exact install wins; for a rolling minor pattern ("8.9") the highest
 * installed pin in that minor line ("8.9.5") also counts, so a compatible
 * pinned install is not re-downloaded (#431). For `stable`, an install whose
 * build is a prerelease never counts — whether pinned ("c8run-8.10.0-alpha1")
 * or a rolling dir that still holds an alpha build ("c8run-8.10/c8run-8.10.0-alpha1").
 */
function findInstalledAliasTarget(cacheDir, value, alias, { includeRecoverable = false, preferLinked = false } = {}) {
  // preferLinked (start): a linked local build matching the target wins over
  // any downloaded install. delete/purge never set it, so they keep their targets.
  if (preferLinked && !includeRecoverable) {
    const linked = findLinkedAliasTarget(cacheDir, value, alias);
    if (linked) return linked;
  }

  // includeRecoverable: also count an install that exists only as a recoverable
  // `.replaced-` backup, which the next sweep restores (#927). delete/purge
  // resolve with it so the alias names what they will act on after the sweep.
  // A malformed cache entry (e.g. a link to a regular file) makes these
  // lookups throw: treat it as not installed, so resolution goes on and the
  // start (or its dry-run preview) reports the bad entry itself.
  const accepts = (version) => {
    try {
      const build = installedBuildName(cacheDir, version, { includeRecoverable });
      if (!build) return false;
      if (alias !== 'stable') return true;
      if (isPrereleaseBuild(build)) return false;
      // A linked local build (#623) is named by its target, not its cache entry.
      return !(isLinkedInstall(cacheDir, version) && installedPrereleaseBuild(cacheDir, version));
    } catch {
      return false;
    }
  };

  if (accepts(value)) return value;

  if (isMinorVersionPattern(value)) {
    const installedVersions = [
      ...new Set([
        ...getInstalledVersionsList(cacheDir),
        ...(includeRecoverable ? getRecoverableVersionsList(cacheDir) : []),
      ]),
    ].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const match = installedVersions
      .filter((v) => v.startsWith(`${value}.`))
      .reverse()
      .find(accepts);
    if (match) return match;
  }

  return null;
}

/**
 * The linked local build that satisfies an alias or rolling target, or null.
 * Precedence: a link named exactly `value`, then the highest linked version in
 * the `value` minor line ("8.10.0-SNAPSHOT" for "8.10"); a GA version ranks
 * above a prerelease of the same release ("8.10.0" over "8.10.0-alpha1").
 * For `stable`, a linked prerelease build never counts. A link without a
 * c8run launcher is skipped.
 */
export function findLinkedAliasTarget(cacheDir, value, alias) {
  const accepts = (version) => {
    if (!isLinkedInstall(cacheDir, version)) return false;
    // A malformed link (e.g. to a regular file) makes these lookups throw:
    // skip it like a link without a launcher.
    try {
      if (!isC8RunInstalled({ cacheDir, version })) return false;
      const build = installedBuildName(cacheDir, version);
      if (!build) return false;
      if (alias !== 'stable') return true;
      return !isPrereleaseBuild(build) && !installedPrereleaseBuild(cacheDir, version);
    } catch {
      return false;
    }
  };
  if (accepts(value)) return value;
  if (!isMinorVersionPattern(value)) return null;
  return (
    getInstalledVersionsList(cacheDir)
      .filter((v) => v.startsWith(`${value}.`) || v.startsWith(`${value}-`))
      .sort((a, b) => compareLinkedVersions(b, a))
      .find(accepts) ?? null
  );
}

/**
 * Order versions like semver: release components numerically, then a GA
 * version above any prerelease of the same release.
 */
function compareLinkedVersions(a, b) {
  const split = (v) => {
    const i = v.indexOf('-');
    return i === -1 ? [v, null] : [v.slice(0, i), v.slice(i + 1)];
  };
  const [relA, preA] = split(a);
  const [relB, preB] = split(b);
  const byRelease = relA.localeCompare(relB, undefined, { numeric: true });
  if (byRelease !== 0) return byRelease;
  if (preA === null || preB === null) return preA === preB ? 0 : preA === null ? 1 : -1;
  return preA.localeCompare(preB, undefined, { numeric: true });
}

/** Test-only export of findInstalledAliasTarget. */
export function _findInstalledAliasTarget(cacheDir, value, alias, opts) {
  return findInstalledAliasTarget(cacheDir, value, alias, opts);
}

/** True for a build dir like "c8run-8.10.0-alpha1" (anything with a semver prerelease suffix). */
function isPrereleaseBuild(buildDirName) {
  return /^c8run-\d+\.\d+(\.\d+)?-/.test(buildDirName);
}

/**
 * Every cluster data dir in an install: `camunda-data` and the `data` dir
 * inside each `camunda-zeebe-` dir, beside any launcher in the install dir
 * or one of its immediate subdirs (older builds of a rolling install, or an
 * install that lost its launcher). `cluster purge` deletes exactly these, and
 * `stable` refuses to replace an install that still has any.
 */
function findClusterDataDirs(installDir) {
  const listDirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      return [];
    }
  };
  const roots = [installDir, ...listDirs(installDir).map((entry) => join(installDir, entry.name))];
  const found = [];
  for (const root of roots) {
    const camundaData = join(root, 'camunda-data');
    if (existsSync(camundaData)) found.push(camundaData);
    for (const entry of listDirs(root)) {
      const journal = join(root, entry.name, 'data');
      if (entry.name.startsWith('camunda-zeebe-') && existsSync(journal)) found.push(journal);
    }
  }
  return found;
}

/**
 * Refuse to replace a `stable` install whose cluster data would be deleted:
 * a prerelease build, or an install that lost its launcher. Data may sit
 * beside the launcher or, without one, in the install dir or a subdir of it.
 * A GA build is replaced like any rolling update.
 */
function refuseIfClusterDataAtRisk(config) {
  const version = config.version;
  const installDir = join(config.cacheDir, `c8run-${version}`);
  if (!existsSync(installDir)) return;
  const build = installedBuildName(config.cacheDir, version);
  if (build && !isPrereleaseBuild(build)) return;

  if (findClusterDataDirs(installDir).length === 0) return;

  const state = build
    ? `holds a prerelease build (${build.slice('c8run-'.length)}) with cluster data`
    : 'has cluster data but no c8run launcher';
  const options = build
    ? `Keep using it with "c8ctl cluster start ${version}", or delete its data with`
    : 'Delete its data with';
  throw new Error(
    `c8run ${version} ${state}. "stable" needs a GA build, and replacing this install would delete that data. ` +
      `${options} "c8ctl cluster purge ${version}" and run this command again.`,
  );
}

/** Name of the build dir whose c8run would launch for `version` (e.g. "c8run-8.10.0-alpha1"), or null. */
function installedBuildName(cacheDir, version, { includeRecoverable = false } = {}) {
  let installDir;
  if (includeRecoverable && !existsSync(join(cacheDir, `c8run-${version}`))) {
    installDir = findRecoverableBackup(cacheDir, version) ?? undefined;
  }
  const binaryPath = findC8RunBinaryPath({ cacheDir, version, installDir });
  if (!binaryPath) return null;
  // Only a versioned build dir names a build. A launcher at the install root
  // (a recoverable backup's dir is not a build name) or in the generic `c8run/`
  // subdir runs the install's own version: report the canonical name.
  const buildDir = basename(dirname(binaryPath));
  return buildDir.startsWith(`c8run-${version}`) && !(installDir && dirname(binaryPath) === installDir)
    ? buildDir
    : `c8run-${version}`;
}

/** The prerelease build installed for `version`, or null when none is installed or it is GA. */
function installedPrereleaseBuild(cacheDir, version) {
  const build = installedBuildName(cacheDir, version);
  if (!build) return null;
  if (isPrereleaseBuild(build)) return build;
  // A linked local build (#623) is named by its target, not by the cache entry:
  // `--as 8.10` over `c8run-8.10.0-alpha1` must still count as a prerelease.
  if (isLinkedInstall(cacheDir, version)) {
    const binaryPath = findC8RunBinaryPath({ cacheDir, version });
    for (const dir of [binaryPath && dirname(binaryPath), join(cacheDir, `c8run-${version}`)]) {
      if (!dir) continue;
      let real;
      try {
        real = basename(realpathSync(dir));
      } catch {
        continue;
      }
      // Targets may be named with or without the `c8run-` prefix.
      const name = real.startsWith('c8run-') ? real : `c8run-${real}`;
      if (isPrereleaseBuild(name)) return name;
    }
  }
  return null;
}

/**
 * Explain why `stable` has no usable local install when the version it would
 * resolve to only holds a prerelease build — either `version` itself or the
 * cached `stable` mapping (which resolution skips for that reason). Null otherwise.
 */
function describePrereleaseOnlyStable(cacheDir, version) {
  /** @type {string | null} */
  let cached = null;
  try {
    cached = readFileSync(getAliasMappingPath(cacheDir, 'stable'), 'utf-8').trim();
  } catch {
    // No cached mapping
  }
  for (const candidate of [version, cached]) {
    const build = candidate && installedPrereleaseBuild(cacheDir, candidate);
    if (build) {
      return `Only a prerelease build of ${candidate} is installed (${build.slice('c8run-'.length)}); "stable" needs a GA build.`;
    }
  }
  return null;
}

/**
 * The exact cached build a `start` of `version` would launch, without network
 * access or installing anything. A rolling minor ("8.10") resolves to
 * the patch build in its install dir ("8.10.3"). Returns
 * `{ cachedVersion, note }`: `cachedVersion` is null when nothing usable is
 * cached (a real start would download c8run first), and `note` says why.
 * `requireGA` mirrors `stable`, which replaces a cached prerelease build and
 * refuses (before any download) when that would delete cluster data.
 */
export function resolveCachedStartVersion(cacheDir, version, { requireGA = false } = {}) {
  // A linked local build (#623) is never downloaded, replaced or purged:
  // mirror the checks a real start runs on it (ensureC8RunInstalled), and run
  // them before the data-at-risk check, which would recommend a purge that a
  // linked build refuses.
  if (isLinkedInstall(cacheDir, version)) {
    // A broken link (e.g. to a regular file) makes these lookups throw; the
    // preview must still print, so report it as a refusal note.
    try {
      if (!isC8RunInstalled({ cacheDir, version })) {
        return {
          cachedVersion: null,
          note: `A real start would refuse: c8run ${version} is linked to a local build, but no c8run launcher was found there.`,
        };
      }
      if (requireGA && installedPrereleaseBuild(cacheDir, version)) {
        return {
          cachedVersion: null,
          note:
            `A real start would refuse: c8run ${version} is linked to a local prerelease build; "stable" needs a GA build. ` +
            `Start it by its version with "c8ctl cluster start ${version}", or unlink it with "c8ctl cluster delete ${version}".`,
        };
      }
    } catch (error) {
      return {
        cachedVersion: null,
        note:
          `A real start would refuse: c8run ${version} is a malformed link (${errorMessage(error)}). ` +
          `Remove it with "c8ctl cluster delete ${version}", then install the version again.`,
      };
    }
  } else if (requireGA) {
    // Same read-only safeguard a real `stable` start runs before downloading.
    try {
      refuseIfClusterDataAtRisk({ cacheDir, version });
    } catch (error) {
      return { cachedVersion: null, note: `A real start would refuse: ${errorMessage(error)}` };
    }
  }
  const build = installedBuildName(cacheDir, version);
  if (!build) {
    return {
      cachedVersion: null,
      note: `c8run ${version} is not cached; a real start would download it first.`,
    };
  }
  if (requireGA && isPrereleaseBuild(build)) {
    return {
      cachedVersion: null,
      note: `Only a prerelease build of ${version} is cached (${build.slice('c8run-'.length)}); "stable" would download a GA build.`,
    };
  }
  if (build === `c8run-${version}` && /^\d+\.\d+$/.test(version)) {
    // Launcher at the install root or in an unversioned `c8run/` dir: the
    // install runs some ${version} patch build, but its exact patch is unknown.
    return {
      cachedVersion: null,
      note: `c8run ${version} is cached, but its exact patch build is unknown; a real start would launch it.`,
    };
  }
  return { cachedVersion: build.slice('c8run-'.length), note: null };
}

/** Persist an alias mapping. Returns false if it could not be written. */
export function storeLocalAliasMapping(cacheDir, alias, resolved) {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(getAliasMappingPath(cacheDir, alias), resolved);
    return true;
  } catch {
    // Best-effort — don't break the command if we can't persist
    return false;
  }
}

async function getVersionAliasEntries() {
  const dynamic = await getDynamicAliases();
  const aliases = dynamic || _fallbackAliases;
  return Object.entries(aliases);
}

/**
 * Synchronous variant that uses only the cached discovery result or fallback.
 * Used for help output so it never blocks on a network request.
 */
function getVersionAliasEntriesSync() {
  const aliases = _dynamicAliases || _fallbackAliases;
  return Object.entries(aliases);
}

/** Reset the cached dynamic aliases (for testing). */
export function _resetDynamicAliasCache() {
  _dynamicAliases = undefined;
}

/**
 * Non-blocking background check: query the remote download server and act
 * if the remote alias resolves to a newer minor than the one being started.
 *
 * - Newer version already installed (e.g. via `cluster install 8.10`): the
 *   persisted alias mapping is advanced to it, so the *next* `start` uses it.
 *   Nothing is downloaded — the user already chose to install that version.
 * - Newer version not installed: only a hint is printed; the mapping is left
 *   alone so `start` never silently switches to a version it would have to
 *   download.
 *
 * The current run is never affected: it has already resolved its version.
 *
 * Returns the fire-and-forget promise (for testing).
 */
export function checkBackgroundAliasFreshness(versionSpec, resolvedVersion, cacheDir) {
  const logger = getLogger();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  return fireAndForget(
    fetch(DOWNLOAD_BASE_URL, { signal: controller.signal })
      .then((res) => (res.ok ? res.text() : null))
      .then((html) => {
        if (html) {
          const remote = parseVersionsFromHtml(html);
          const remoteVersion = remote?.[versionSpec];
          if (!remoteVersion || !isRemoteMinorNewer(remoteVersion, resolvedVersion)) return;
          const installed = cacheDir && findInstalledAliasTarget(cacheDir, remoteVersion, versionSpec);
          if (installed) {
            if (storeLocalAliasMapping(cacheDir, versionSpec, remoteVersion)) {
              logger.info(
                `"${versionSpec}" now resolves to ${remoteVersion}, which is already installed. ` +
                  `The next "c8ctl cluster start ${versionSpec}" will use it.`,
              );
            } else {
              // Name the exact install: a plain "8.10" would look for c8run-8.10 and download it.
              logger.info(
                `"${versionSpec}" now resolves to ${remoteVersion}, which is already installed, ` +
                  `but the cached alias could not be updated. Start it with: c8ctl cluster start ${installed}`,
              );
            }
          } else {
            logger.info(
              `A newer "${versionSpec}" release is available (${remoteVersion}). ` +
                `Install it with: c8ctl cluster install ${versionSpec}`,
            );
          }
        }
      })
      .finally(() => clearTimeout(timeoutId)),
  );
}

// ---------------------------------------------------------------------------
// Helpers – fire-and-forget
// ---------------------------------------------------------------------------

/**
 * Run a promise without blocking the caller. Errors are always swallowed so
 * fire-and-forget chains never produce unhandled-rejection warnings.
 * Returns the guarded promise (useful in tests).
 */
function fireAndForget(promise) {
  return promise.catch(() => {});
}

/**
 * Give the background `start` hints (alias freshness, rolling update) a short,
 * bounded chance to print before a failed start calls process.exit(), which
 * would otherwise drop them mid-flight. A failed start is when a newer version
 * is most worth knowing about.
 */
export async function flushStartHints(config, timeoutMs = 1000) {
  const pending = [config?._aliasHintPromise, config?._hintPromise].filter(Boolean);
  if (pending.length === 0) return;
  let timer;
  await Promise.race([
    Promise.all(pending),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Plugin metadata
// ---------------------------------------------------------------------------

export const metadata = {
  name: 'cluster',
  description: 'Download, start, stop, and inspect a local Camunda 8 cluster',
  commands: {
    cluster: {
      description: 'Manage local Camunda 8 cluster — start, stop, status, logs, install, delete, or list versions',
      // A bare-function plugin command only receives parsed positionals from
      // the host; every flag it does not declare is dropped before the handler
      // runs. This command needs raw flags for two reasons: its own
      // --purge / --debug / --c8-version, and the arbitrary flags `cluster
      // secrets` forwards to c8run (--stdin, --all, ...). `passthrough` is the
      // supported way to receive them — the host strips only c8ctl's global
      // flags (--profile, --json, --yes, ...) and forwards everything else
      // verbatim. A command cannot combine `passthrough` with declared `flags`,
      // so the subcommand flags are documented via `flagsHint` instead.
      passthrough: true,
      passthroughHint:
        '--purge, --debug, --port, --physical-tenants, --disable-connectors, --from, --as and --c8-version are read by the plugin. For local management, physical-tenants and --physical-tenant are forwarded unchanged to a compatible c8run release.',
      flagsHint: [
        '--c8-version <version>  Camunda version, alias or major.minor (default: stable; all subcommands; start/install/delete/purge also accept it as a positional <version>)',
        '--debug                 (start, stop) Stream raw c8run output',
        '--purge                 (stop only) Also delete runtime data after stopping',
        '--from <dir>            (install only) Link a locally built c8run instead of downloading it',
        '--as <version>          (install --from only) Version name for the linked build (default: the dir name)',
        '--physical-tenants <ids> (start only) Comma-separated physical tenants for this run (repeatable; Camunda 8.10+)',
        '--port <number>          (start only) Main Camunda HTTP port (default 8080; gRPC 26500 and health 9600 stay fixed)',
        '--disable-connectors     (start only) Skip the bundled Connectors runtime, for example to run your own (Camunda 8.10+)',
        '--physical-tenant <id>   (secrets only) Scope secrets to one physical tenant (also --physical-tenant=<id>)',
      ],
      helpDescription:
        'Download (if needed), start, stop and inspect a local Camunda 8 cluster run by c8run. ' +
        'start uses a locally installed version if available; install always checks the remote for a newer rolling release.',
      subcommands: [
        {
          name: 'start',
          positionals: '[<version>] [--debug] [--port <number>] [--physical-tenants <ids>] [--disable-connectors]',
          description: 'Download (if needed) and start a local Camunda 8 cluster',
        },
        {
          name: 'stop',
          positionals: '[--purge] [--debug]',
          description: 'Stop the running local Camunda 8 cluster (--purge also deletes runtime data)',
        },
        { name: 'status', description: 'Show whether a cluster is running and connection details' },
        { name: 'logs', aliases: ['log'], description: 'Stream log output from the running cluster' },
        { name: 'list', description: 'List locally cached versions and available version aliases' },
        { name: 'list-remote', description: 'List all versions available on the remote download server' },
        {
          name: 'install',
          positionals: '<version> | --from <dir> [--as <version>]',
          description: 'Download a version without starting it, or link a local c8run build',
        },
        {
          name: 'delete',
          positionals: '<version>',
          description: 'Remove a locally cached version to reclaim disk space',
        },
        {
          name: 'purge',
          positionals: '<version>',
          description: 'Delete runtime data for a version (binary stays intact, next start is fresh)',
        },
        {
          name: 'secrets',
          positionals: '[--c8-version <version>] [--physical-tenant <id>] <set|list|path|delete|import|...>',
          description: 'Manage local development secrets (forwarded to c8run)',
        },
        {
          name: 'physical-tenants',
          positionals: '[--c8-version <version>] <add|list|remove|reset|path|help>',
          description: 'Manage local physical tenants (Camunda 8.10+; forwarded to c8run)',
        },
      ],
      sections: [
        {
          title: 'A <version> can be',
          lines: [
            'stable / alpha         Named aliases',
            '8.8, 8.9               Major.minor — rolling release for that minor',
            '8.9.0-alpha5           Exact pinned version',
          ],
        },
        {
          title: 'Version aliases',
          // Dynamic: the cached result of the last remote discovery, else the
          // package.json fallback. Never blocks on the network.
          render: () =>
            getVersionAliasEntriesSync().map(
              ([alias, resolved]) => `${alias.padEnd(ALIAS_COLUMN_WIDTH)} → ${resolved}`,
            ),
        },
        {
          title: 'Secrets and physical tenants',
          lines: [
            'secrets delegates to c8run\'s own "secrets" command.',
            'physical-tenants and --physical-tenant are forwarded unchanged to a compatible c8run release.',
            'c8ctl never sees or stores a secret value. Run "c8ctl cluster secrets help"',
            "for c8run's own secrets help (--help here belongs to c8ctl).",
          ],
        },
      ],
      examples: [
        {
          command: 'c8ctl cluster start',
          description: 'Start a local Camunda 8 cluster (latest stable)',
        },
        {
          command: 'c8ctl cluster start 8.8',
          description: 'Start the latest cached 8.8.x release',
        },
        { command: 'c8ctl cluster start 8.9.0-alpha5', description: 'Start a specific version' },
        {
          command: 'c8ctl cluster start --port 9091',
          description: 'Start a local cluster serving HTTP on port 9091',
        },
        {
          command: 'c8ctl cluster start --disable-connectors',
          description: 'Start a local cluster without the bundled Connectors runtime',
        },
        { command: 'c8ctl cluster stop', description: 'Stop the running cluster' },
        {
          command: 'c8ctl cluster status',
          description: 'Show whether a cluster is running and how to connect',
        },
        {
          command: 'c8ctl cluster logs',
          description: 'Stream log output from the running cluster',
        },
        {
          command: 'c8ctl cluster list',
          description: 'List locally cached versions and available aliases',
        },
        {
          command: 'c8ctl cluster list-remote',
          description: 'List all versions available on the remote download server',
        },
        {
          command: 'c8ctl cluster install 8.8',
          description: 'Download a version without starting it',
        },
        {
          command: 'c8ctl cluster install --from ~/src/camunda/c8run --as 8.10.0',
          description: 'Use a locally built c8run (linked, never deleted)',
        },
        { command: 'c8ctl cluster delete 8.8', description: 'Remove a locally cached version' },
        {
          command: 'c8ctl cluster purge 8.8',
          description: 'Delete runtime data for a version (binary stays intact)',
        },
        {
          command: 'c8ctl cluster stop --purge',
          description: 'Stop the running cluster and delete its runtime data',
        },
        {
          command: 'c8ctl cluster secrets set OPENAI_API_KEY',
          description: 'Store a secret (prompts, no-echo)',
        },
        {
          command: 'c8ctl cluster secrets list',
          description: 'List secret names (values are never shown)',
        },
        {
          command: 'c8ctl cluster secrets import .env.secrets',
          description: 'Import secrets from a dotenv file',
        },
        {
          command: 'c8ctl cluster secrets delete OPENAI_API_KEY --yes',
          description: 'Delete a secret without prompting',
        },
        {
          command: 'c8ctl cluster physical-tenants --c8-version 8.10 add sales',
          description: 'Save a physical tenant using an installed 8.10 build',
        },
        {
          command: 'c8ctl cluster start 8.10 --physical-tenants sales,hr',
          description: 'Start physical tenants for one run only',
        },
        {
          command: 'c8ctl cluster secrets --physical-tenant sales set OPENAI_API_KEY',
          description: 'Store a secret for one physical tenant',
        },
      ],
    },
  },
};

// ---------------------------------------------------------------------------
// Helpers – logger wrapper
// ---------------------------------------------------------------------------

/**
 * c8run logs with zerolog's console format (`6:11AM ERR message key=value`).
 * Until c8run honours C8RUN_CLI_NAME for its own output, reformat those lines
 * so the user sees `Error: message` instead of raw log records. Lines that do
 * not look like log records pass through unchanged.
 */
const C8RUN_LOG_LEVELS = {
  TRC: 'Trace',
  DBG: 'Debug',
  INF: '',
  WRN: 'Warning',
  ERR: 'Error',
  FTL: 'Error',
  PNC: 'Error',
};
const C8RUN_LOG_RECORD = /^(\s*)\d{1,2}:\d{2}(?::\d{2})?\s?(?:AM|PM)?\s+(TRC|DBG|INF|WRN|ERR|FTL|PNC)\s+/;
const ANSI_ESCAPE = String.fromCharCode(27);
const ANSI_SGR = new RegExp(`${ANSI_ESCAPE}\\[[0-9;]*m`, 'g');
const ANSI_ESCAPE_SUFFIX = new RegExp(`${ANSI_ESCAPE}(?:\\[[0-9;]*)?$`);

export function formatC8RunOutput(text) {
  return text
    .split('\n')
    .map((line) => {
      const plain = line.replace(ANSI_SGR, '');
      const match = C8RUN_LOG_RECORD.exec(plain);
      if (!match) return line;
      const label = C8RUN_LOG_LEVELS[match[2]];
      const rest = plain.slice(match[0].length);
      return label ? `${match[1]}${label}: ${rest}` : `${match[1]}${rest}`;
    })
    .join('\n');
}

// A fragment that may still grow into a c8run log-record header.
const C8RUN_LOG_HEADER_PREFIX = /^\s*(?:\d{1,2}(?::(?:\d{1,2}(?::\d{0,2})?)?)?\s?(?:[AP]M?)?\s*[A-Z]{0,3})?$/;

/**
 * Line-aware stderr writer for c8run: complete lines are reformatted; a
 * trailing fragment is written immediately unless it is, or could still
 * become, a log record (those wait for their newline or flush()). Text after a written fragment continues
 * that line and is passed through unformatted.
 */
export function createC8RunStderrWriter(out) {
  let pending = '';
  let atLineStart = true;
  const emitFragment = (fragment) => {
    if (!fragment) return;
    if (!atLineStart) {
      out(fragment);
      return;
    }
    // A chunk may end inside an ANSI colour escape; hold such a tail back so
    // the header can still be classified once the escape is complete.
    const plain = fragment.replace(ANSI_SGR, '').replace(ANSI_ESCAPE_SUFFIX, '');
    // A recognised log record (or what may still become one) is held until
    // its newline or flush(), so it is formatted the same however it is split.
    if (C8RUN_LOG_RECORD.test(plain) || C8RUN_LOG_HEADER_PREFIX.test(plain)) {
      pending = fragment;
    } else {
      out(fragment);
      atLineStart = false;
    }
  };
  return {
    write(text) {
      const buffered = pending + text;
      pending = '';
      const lastNewline = buffered.lastIndexOf('\n');
      if (lastNewline === -1) {
        emitFragment(buffered);
        return;
      }
      const complete = buffered.slice(0, lastNewline + 1);
      if (atLineStart) {
        out(formatC8RunOutput(complete));
      } else {
        const firstNewline = complete.indexOf('\n');
        out(complete.slice(0, firstNewline + 1) + formatC8RunOutput(complete.slice(firstNewline + 1)));
      }
      atLineStart = true;
      emitFragment(buffered.slice(lastNewline + 1));
    },
    flush() {
      if (pending) out(formatC8RunOutput(pending));
      pending = '';
    },
  };
}

/**
 * Hint for a cached c8run build that predates the physical-tenant CLI.
 * "c8ctl cluster install 8.10" alone does not help when an older 8.10 build is
 * already cached, or when no released build contains the feature yet.
 */
export function physicalTenantsUnsupportedHint(version, feature) {
  const minor = /^(\d+\.\d+)/.exec(String(version ?? ''))?.[1];
  const refresh = minor
    ? `Refresh the cached rolling ${minor} build with "c8ctl cluster install ${minor}" (it downloads a newer build when one is published)`
    : 'Refresh the cached build with "c8ctl cluster install <major.minor>"';
  return (
    `The cached c8run ${version} build does not support ${feature}. ` +
    'It needs a c8run build of Camunda 8.10 or later that includes the physical-tenant CLI. ' +
    `${refresh}, or start a newer version with "c8ctl cluster start --c8-version <version>". ` +
    'If the latest published build still lacks it, the feature has not been released yet; see "c8ctl cluster list-remote".'
  );
}

function getLogger() {
  if (globalThis.c8ctl) {
    return globalThis.c8ctl.getLogger();
  }
  // Fallback when running outside c8ctl (shouldn't happen for a plugin)
  return {
    info: console.log,
    warn: console.warn,
    error: console.error,
    debug: () => {},
    json: (data) => printLine(JSON.stringify(data)),
    output: console.log,
  };
}

/**
 * Write a line of primary command output (human-readable text) to stdout
 * through the c8ctl logger, regardless of output mode.
 */
function printLine(line = '') {
  getLogger().output(line);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === 'string') return error.message;
  return String(error);
}

/** @param {unknown} error @param {string} code @returns {boolean} */
function hasErrorCode(error, code) {
  return isRecord(error) && error.code === code;
}

/** @param {unknown} error */
function errorCauseOrSelf(error) {
  return isRecord(error) && 'cause' in error && error.cause != null ? error.cause : error;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Older releases kept the active flag, version and port in these files next
// to the record; they are folded into the record on first read.
const LEGACY_MARKER_FILES = ['cluster.active', 'cluster.version', 'cluster.port'];
// Identifies legacy markers already folded into the record that could not be deleted.
const LEGACY_LEFTOVER_FILE = 'cluster.legacy-migrated';
const DEFAULT_HTTP_PORT = 8080;
// Durable running-cluster PID record, written at start time. Unlike c8run's
// own `.process` pidfiles — which live INSIDE a version's install dir and
// vanish when that dir is replaced or removed — this record lives at the
// cache root, so a running instance stays trackable (status/stop) even after
// its install directory is deleted or upgraded out from under it (#560).
const PID_RECORD_FILE = 'cluster.pids';
const CLUSTER_STARTUP_TIMEOUT_MS = 120000;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;
const ALIAS_COLUMN_WIDTH = 22;

/** Application name used for c8run's per-user cache directory. */
const CACHE_APP_NAME = 'c8run';

/**
 * Per-platform cache locations for c8run, relative to the user's home
 * directory, with the environment variable that overrides the base dir.
 * `subPath` is appended below the base directory.
 */
const CACHE_DIR_LAYOUT = {
  darwin: { envVar: undefined, homeBase: ['Library', 'Caches'], subPath: [CACHE_APP_NAME] },
  win32: { envVar: 'LOCALAPPDATA', homeBase: ['AppData', 'Local'], subPath: [CACHE_APP_NAME, 'cache'] },
  default: { envVar: 'XDG_CACHE_HOME', homeBase: ['.cache'], subPath: [CACHE_APP_NAME] },
};

export function getCacheDir() {
  const envDir = process.env.C8RUN_CACHE_DIR;
  if (envDir) {
    return envDir;
  }

  const home = homedir();
  const layout = CACHE_DIR_LAYOUT[osPlatform()] ?? CACHE_DIR_LAYOUT.default;
  const base = (layout.envVar && process.env[layout.envVar]) || join(home, ...layout.homeBase);
  return join(base, ...layout.subPath);
}

/**
 * Platform/architecture pairs the Camunda Download Center publishes a
 * Camunda 8 Run build for: darwin-aarch64, darwin-x86_64, linux-x86_64 and
 * windows-x86_64. There is no Linux or Windows arm64 build.
 */
const PUBLISHED_PLATFORMS = {
  darwin: ['x64', 'arm64'],
  linux: ['x64'],
  win32: ['x64'],
};

/**
 * Why Camunda 8 Run cannot be downloaded for this platform, or null when it
 * can. A mirror (C8CTL_C8RUN_DOWNLOAD_URL) may host other builds, so any
 * platform is allowed when one is set.
 */
export function unpublishedPlatformMessage({
  platform = osPlatform(),
  arch = osArch(),
  mirror = process.env.C8CTL_C8RUN_DOWNLOAD_URL,
} = {}) {
  if (mirror) return null;
  if (Object.hasOwn(PUBLISHED_PLATFORMS, platform) && PUBLISHED_PLATFORMS[platform].includes(arch)) {
    return null;
  }
  return (
    `Camunda 8 Run is not published for ${platform} ${arch}. ` +
    'The Camunda Download Center has builds for macOS (x64, arm64), Linux (x64) and Windows (x64). ' +
    'To use your own build, set C8CTL_C8RUN_DOWNLOAD_URL to a mirror with the same layout that hosts it.'
  );
}

function getPlatformIdentifier() {
  const platform = osPlatform();
  const arch = osArch();

  let camundaArch;
  if (arch === 'x64') {
    camundaArch = 'x86_64';
  } else if (arch === 'arm64') {
    camundaArch = 'aarch64';
  } else {
    throw new Error(`Unsupported architecture: ${arch}`);
  }

  if (platform === 'darwin') {
    return { platform: 'darwin', arch: camundaArch, extension: 'zip', executable: 'c8run' };
  } else if (platform === 'linux') {
    return { platform: 'linux', arch: camundaArch, extension: 'tar.gz', executable: 'c8run' };
  } else if (platform === 'win32') {
    return { platform: 'windows', arch: camundaArch, extension: 'zip', executable: 'c8run.exe' };
  }

  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

/**
 * Validate a version spec string to prevent path traversal attacks.
 * Allows only alphanumeric characters, dots, hyphens, and underscores,
 * and explicitly rejects double-dot sequences.
 */
export function validateVersionSpec(versionSpec) {
  if (!/^(?!.*\.\.)([0-9A-Za-z._-]+)$/.test(versionSpec)) {
    throw new Error(
      `Invalid version string: "${versionSpec}". Version must contain only alphanumeric characters, dots, hyphens, and underscores.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Download & installation
// ---------------------------------------------------------------------------

/**
 * The first `.replaced-c8run-<version>-<pid>` backup of a dead owner, in
 * readdir order — the one `sweepStaleInstallDirs` would restore — or null.
 */
function findRecoverableBackup(cacheDir, version) {
  if (!existsSync(cacheDir)) return null;
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    const match = entry.isDirectory() && STALE_INSTALL_DIR.exec(entry.name);
    if (match && match[1] === 'replaced' && match[2] === `c8run-${version}` && !isPidAlive(Number(match[3]))) {
      return join(cacheDir, entry.name);
    }
  }
  return null;
}

/** Versions present only as recoverable backups (no canonical install dir). */
function getRecoverableVersionsList(cacheDir) {
  if (!existsSync(cacheDir)) return [];
  const versions = new Set();
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    const match = entry.isDirectory() && STALE_INSTALL_DIR.exec(entry.name);
    if (match && match[1] === 'replaced' && !isPidAlive(Number(match[3])) && !existsSync(join(cacheDir, match[2]))) {
      versions.add(match[2].slice('c8run-'.length));
    }
  }
  return [...versions];
}

/**
 * True for a cache entry that is a directory or a symlink to one (#623): a
 * linked local build (`cluster install --from <dir>`) is a symlink, which
 * `Dirent.isDirectory()` alone would skip.
 */
function isDirEntry(cacheDir, entry) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(cacheDir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

/** True if `c8run-<version>` in the cache is a link to an external (local) build (#623). */
export function isLinkedInstall(cacheDir, version) {
  try {
    return lstatSync(join(cacheDir, `c8run-${version}`)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Refuse a destructive operation on a linked build: it would act on the developer's tree (#623). */
function refuseIfLinked(cacheDir, version, action) {
  if (isLinkedInstall(cacheDir, version)) {
    const target = realpathOrSelf(join(cacheDir, `c8run-${version}`));
    throw new Error(
      `Refusing to ${action} c8run ${version}: it is a linked local build (${target}), not a download. ` +
        'c8ctl never deletes files in a linked build. Remove the link with ' +
        `"c8ctl cluster delete ${version}", or clean up the build directory yourself.`,
    );
  }
}

function realpathOrSelf(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Register a locally built c8run directory as `c8run-<version>` in the cache,
 * as a symlink (#623). The build is used as-is: never downloaded over, updated
 * or deleted by c8ctl.
 */
export function linkLocalBuild(cacheDir, fromDir, version) {
  // Dereference symlinks: --from may name the very cache link being
  // re-registered, which would otherwise be unlinked and point at itself.
  /** @type {string | null} */
  let source = null;
  try {
    source = realpathSync(resolve(fromDir));
  } catch {
    source = null;
  }
  if (!source || !statSync(source).isDirectory()) {
    throw new Error(`--from must point to a c8run directory; "${fromDir}" is not a directory.`);
  }
  if (!findC8RunBinaryPath({ installDir: source, version })) {
    throw new Error(`No c8run launcher found in "${source}". Point --from at a built c8run directory.`);
  }
  // Take the per-version lock (re-entrant when the caller holds it): another
  // process installing or extracting this version must never get a link
  // swapped in underneath it.
  mkdirSync(cacheDir, { recursive: true });
  const release = tryAcquireVersionLockSync(cacheDir, version, 'cluster install --from');
  if (!release) {
    throw new Error(
      `c8run ${version} is in use by another c8ctl process (for example an install that is still extracting). ` +
        'Wait for it to finish and try again.',
    );
  }
  try {
    return linkLocalBuildLocked(cacheDir, source, version);
  } finally {
    release();
  }
}

function linkLocalBuildLocked(cacheDir, source, version) {
  const linkPath = join(cacheDir, `c8run-${version}`);
  /** @type {import('node:fs').Stats | null} */
  let existing = null;
  try {
    existing = lstatSync(linkPath);
  } catch {
    // absent
  }
  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw new Error(
        `c8run ${version} is already installed as a download. Choose another name with --as, ` +
          `or remove it first with "c8ctl cluster delete ${version}".`,
      );
    }
    if (isVersionInstanceRunning(cacheDir, version)) {
      throw new Error(`c8run ${version} is running. Stop it first with "c8ctl cluster stop".`);
    }
    unlinkSync(linkPath);
  }
  mkdirSync(cacheDir, { recursive: true });
  symlinkSync(source, linkPath, osPlatform() === 'win32' ? 'junction' : 'dir');
  return linkPath;
}

/** Derive a version name for `--from` without `--as`: the dir name if it is `c8run-<version>` or a version. */
export function deriveLinkedVersion(fromDir) {
  const name = basename(resolve(fromDir)).replace(/^c8run-/, '');
  return /^\d+\.\d+(\.\d+)?([-.][0-9A-Za-z.-]+)?$/.test(name) ? name : null;
}

function getInstalledVersionsList(cacheDir) {
  if (!existsSync(cacheDir)) return [];
  return readdirSync(cacheDir, { withFileTypes: true })
    .filter((entry) => isDirEntry(cacheDir, entry) && entry.name.startsWith('c8run-'))
    .map((entry) => entry.name.slice('c8run-'.length))
    .sort();
}

function formatLocalVersionsHint(cacheDir) {
  const versions = getInstalledVersionsList(cacheDir);
  if (versions.length === 0) {
    return 'No versions are installed locally.';
  }
  return `Locally available versions:\n${versions.map((v) => `  ${v}`).join('\n')}`;
}

function getArchiveName(version) {
  const platformInfo = getPlatformIdentifier();
  return `camunda8-run-${version}-${platformInfo.platform}-${platformInfo.arch}.${platformInfo.extension}`;
}

function getDownloadUrl(version) {
  return `${DOWNLOAD_BASE_URL}${version}/${getArchiveName(version)}`;
}

const DOWNLOAD_RETRY_BASE_DELAY_MS = DEFAULT_DOWNLOAD_RETRY_DELAY_MS;
const DOWNLOAD_STALL_TIMEOUT_MS = DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS;

function msFromEnv(name, fallback, { allowZero = true } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) return fallback;
  return value;
}

export function downloadWithRetry(options) {
  return sharedDownloadWithRetry({
    ...options,
    label: options.label ?? options.progressLabel,
    logger: options.logger ?? getLogger(),
  });
}

async function downloadC8Run(config) {
  const logger = getLogger();
  const version = config.version;

  // Fail before requesting an archive that was never published.
  const unpublished = unpublishedPlatformMessage();
  if (unpublished) throw new Error(unpublished);

  const downloadUrl = getDownloadUrl(version);

  logger.info(`Downloading Camunda ${version} for ${getPlatformIdentifier().platform}...`);

  const cacheDir = config.cacheDir;
  mkdirSync(cacheDir, { recursive: true });

  const platformInfo = getPlatformIdentifier();
  const targetFile = join(
    cacheDir,
    `c8run-${version}-${platformInfo.platform}-${platformInfo.arch}.${platformInfo.extension}`,
  );

  // A manually downloaded and extracted archive in the install dir is picked
  // up by isC8RunInstalled(), exactly like one c8ctl extracted itself.
  const installDir = join(cacheDir, `c8run-${version}`);
  // Not parsed from downloadUrl: a malformed C8CTL_C8RUN_DOWNLOAD_URL must reach
  // downloadWithRetry()'s validation instead of throwing a bare TypeError here.
  const archiveName = getArchiveName(version);
  const extract = resolveExtractCommand({
    archivePath: archiveName,
    targetDir: quoteForHint(installDir),
    platform: osPlatform(),
  });
  const manualHint =
    `Or download ${archiveName} yourself (e.g. with a browser or a download manager), create ${quoteForHint(installDir)} ` +
    `and extract it there: ${extract.command} ${extract.args.join(' ')}`;

  let result;
  try {
    result = await downloadWithRetry({
      url: downloadUrl,
      targetFile,
      logger,
      label: `Camunda ${version} for ${platformInfo.platform}`,
      sourceName: 'the Camunda Download Center',
      manualDownloadUrl: downloadUrl,
      mirrorEnvVar: 'C8CTL_C8RUN_DOWNLOAD_URL',
      verbose: config.verbose === true,
      progressLabel: `Camunda ${version} for ${platformInfo.platform}`,
      retryDelayMs: msFromEnv('C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS', DOWNLOAD_RETRY_BASE_DELAY_MS),
      stallTimeoutMs: msFromEnv('C8CTL_C8RUN_DOWNLOAD_STALL_TIMEOUT_MS', DOWNLOAD_STALL_TIMEOUT_MS, {
        allowZero: false,
      }),
      manualDownloadHint: manualHint,
    });
  } catch (error) {
    const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
    const keptFileNote = isRecord(error) && typeof error.keptFileNote === 'string' ? error.keptFileNote : undefined;
    if (status !== undefined && !isRetryableDownloadError(error)) {
      throw new Error(
        `Failed to download c8run ${version}: HTTP ${status}\n` +
          `URL: ${redactUrl(downloadUrl)}\n` +
          (keptFileNote ? `${keptFileNote}\n` : '') +
          `Please check the version exists or try a different version.\n\n` +
          formatLocalVersionsHint(cacheDir),
      );
    }
    throw new Error(`${errorMessage(error)}\n\n${formatLocalVersionsHint(cacheDir)}`, {
      cause: errorCauseOrSelf(error),
    });
  }

  logger.info(`Downloaded and saved to ${targetFile} (${formatBytes(result.bytes)})`);

  return { archivePath: targetFile, etag: result.etag };
}

// How long an aborted extractor gets to exit before it is killed outright.
const EXTRACTOR_KILL_GRACE_MS = 3000;

/**
 * Aborting `abortSignal` terminates the extractor; the promise settles once it has exited.
 * With `lock` ({ cacheDir, version }), the extractor is recorded in that held version
 * lock, so the reservation outlives this process while the extractor still writes files.
 */
/**
 * @param {string} archivePath
 * @param {string} targetDir
 * @param {{ abortSignal?: AbortSignal, lock?: { cacheDir: string, version: string } }} [options]
 */
async function extractArchive(archivePath, targetDir, { abortSignal, lock } = {}) {
  const logger = getLogger();
  logger.info(`Extracting to ${targetDir}...`);

  mkdirSync(targetDir, { recursive: true });

  const { command, args } = resolveExtractCommand({
    archivePath,
    targetDir,
    platform: osPlatform(),
  });

  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: 'inherit' });
    if (lock && proc.pid) {
      // A failure to record must not abort the install: this process still holds the lock.
      try {
        recordVersionLockLauncher(lock.cacheDir, lock.version, proc.pid);
      } catch (error) {
        logger.warn(`Could not record the extractor in the version lock: ${errorMessage(error)}`);
      }
    }
    let killTimer;
    const terminate = () => {
      proc.kill('SIGTERM');
      killTimer = setTimeout(() => proc.kill('SIGKILL'), EXTRACTOR_KILL_GRACE_MS);
    };
    if (abortSignal?.aborted) terminate();
    else abortSignal?.addEventListener('abort', terminate, { once: true });
    proc.on('close', () => {
      clearTimeout(killTimer);
      abortSignal?.removeEventListener('abort', terminate);
    });
    proc.on('exit', (code, signal) => {
      if (code === 0) {
        logger.info('Extraction complete.');
        resolve(undefined);
      } else if (signal) {
        reject(new Error(`Extraction terminated by signal ${signal}`));
      } else {
        reject(new Error(`Extraction failed with code ${code}`));
      }
    });
    proc.on('error', (err) => {
      reject(
        new Error(
          `Failed to extract archive with "${command}": ${err.message}. ` +
            `Make sure "${command}" is available on your PATH.`,
        ),
      );
    });
  });
}

/** Test hook for extractArchive. */
export function _extractArchive(archivePath, targetDir, opts) {
  return extractArchive(archivePath, targetDir, opts);
}

/**
 * Decide which extractor to spawn for a given archive and platform.
 *
 * Windows has no POSIX `unzip`, but ships bsdtar/libarchive as
 * C:\Windows\System32\tar.exe (Windows 10 1803 / Server 2019+), and libarchive
 * reads ZIP — so on win32 we extract a `.zip` with `tar -xf`. Any other
 * platform extracts a `.zip` with `unzip -q`: macOS ships `unzip`
 * preinstalled, and in practice Linux callers only ever pass a `.tar.gz`
 * (handled below), never a `.zip`. If a Linux `.zip` were ever passed here it
 * would resolve to `unzip`, and extractArchive() surfaces a clear "make sure unzip is
 * on your PATH" error if the binary is missing.
 *
 * @param {{ archivePath: string, targetDir: string, platform: string }} opts
 * @returns {{ command: string, args: string[] }}
 */
export function resolveExtractCommand({ archivePath, targetDir, platform }) {
  if (archivePath.endsWith('.zip')) {
    if (platform === 'win32') {
      return { command: 'tar', args: ['-xf', archivePath, '-C', targetDir] };
    }
    return { command: 'unzip', args: ['-q', archivePath, '-d', targetDir] };
  }
  if (archivePath.endsWith('.tar.gz')) {
    return { command: 'tar', args: ['-xzf', archivePath, '-C', targetDir] };
  }
  throw new Error(`Unsupported archive format: ${archivePath}`);
}

export function findC8RunBinaryPath(config) {
  const installDir = config.installDir ?? join(config.cacheDir, `c8run-${config.version}`);
  const platformInfo = getPlatformIdentifier();

  if (!existsSync(installDir)) {
    return null;
  }

  const entries = readdirSync(installDir, { withFileTypes: true });

  const versionDirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`c8run-${config.version}`))
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const versionDir of versionDirs) {
    const binaryPath = join(installDir, versionDir, platformInfo.executable);
    if (existsSync(binaryPath) && statSync(binaryPath).isFile()) {
      return binaryPath;
    }
  }

  const directPath = join(installDir, platformInfo.executable);
  if (existsSync(directPath) && statSync(directPath).isFile()) {
    return directPath;
  }

  const nestedPath = join(installDir, 'c8run', platformInfo.executable);
  if (existsSync(nestedPath) && statSync(nestedPath).isFile()) {
    return nestedPath;
  }

  return null;
}

export function isC8RunInstalled(config) {
  return findC8RunBinaryPath(config) !== null;
}

export function getC8RunBinaryPath(config) {
  const binaryPath = findC8RunBinaryPath(config);
  if (!binaryPath) {
    throw new Error(`c8run ${config.version} binary not found in cache directory`);
  }
  return binaryPath;
}

// ---------------------------------------------------------------------------
// Cross-process version lock
// ---------------------------------------------------------------------------
//
// `cluster start` only publishes its running record once c8run is healthy, so
// before that a concurrent `install --check-for-updates`, `delete` or `purge`
// of the same version could not see it and would remove the install out from
// under it. Every operation that mutates `c8run-<version>` or launches from it
// therefore holds a per-version lockfile for its whole critical section.
//
// The lock is a bespoke `O_EXCL` file (`open(..., 'wx')`), which is atomic on
// Linux, macOS and Windows, so no dependency or `flock` is needed. It records
// the holder's PID and process start signature; a lock whose holder is gone
// (or whose PID was reused by another process) is stale and is taken over, so
// a crashed holder never wedges the cache.

const LOCK_STALE_EMPTY_MS = 10_000;
const GUARD_ACQUIRE_ATTEMPTS = 3;
const heldVersionLocks = new Map();
let lockExitHookInstalled = false;

export function getVersionLockPath(cacheDir, version) {
  return join(cacheDir, `c8run-${version}.lock`);
}

function readLockOwner(lockPath) {
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf-8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return { missing: true };
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Number.isInteger(parsed.pid)) return { raw, owner: parsed };
  } catch {
    // fall through: unparsable (holder crashed between create and write)
  }
  return { raw, owner: null };
}

/** True when the lock's recorded holder is no longer the live process that took it. */
export function isLockOwnerStale(owner, lockPath) {
  if (!owner) {
    // Unreadable content: only stale once it is old enough that a writer
    // cannot still be between create and write.
    try {
      return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_EMPTY_MS;
    } catch {
      return true;
    }
  }
  if (isRecordedProcessAlive(owner.pid, owner.signature)) return false;
  // A holder killed after spawning a child that works on the installation (the
  // c8run launcher, or the archive extractor) leaves it behind; keep the
  // reservation until that child ends.
  const launcher = owner.launcher;
  if (launcher && Number.isInteger(launcher.pid)) {
    return !isRecordedProcessAlive(launcher.pid, launcher.signature);
  }
  return true;
}

function isRecordedProcessAlive(pid, signature) {
  if (!isPidAlive(pid)) return false;
  if (signature) {
    const current = processStartSignature(pid);
    if (current && current !== signature) return false;
  }
  return true;
}

/**
 * Record a child (the c8run launcher or the archive extractor) in a version lock this process holds, so the
 * reservation outlives this process while the launcher is still running.
 */
export function recordVersionLockLauncher(cacheDir, version, launcherPid) {
  const lockPath = getVersionLockPath(cacheDir, version);
  if (!heldVersionLocks.has(lockPath)) return false;
  const { owner } = readLockOwner(lockPath);
  if (!owner || owner.pid !== process.pid) return false;
  const updated = {
    ...owner,
    launcher: { pid: launcherPid, signature: processStartSignature(launcherPid) },
  };
  // Replace atomically so a concurrent reader never sees a truncated lock.
  const tmpPath = `${lockPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(updated));
    renameSync(tmpPath, lockPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return true;
}

/**
 * Remove a lock judged stale, but only if it is still the exact lock that was
 * judged. Recoverers serialise on a `<lock>.recover` guard (itself an `O_EXCL`
 * file) and re-read the lock under it, so a recoverer that read an old stale
 * lock can never delete a live replacement another contender created after
 * that read. Live holders never touch the guard: only stale locks are deleted,
 * and only under it. A guard left by a recoverer that died is reported as
 * `{ staleGuard }` and never removed here.
 */
/**
 * @param {string} lockPath
 * @param {string} observedRaw
 * @param {{ _beforeGuardRecheck?: () => void, _beforeGuardCreate?: (attempt: number) => void }} [hooks]
 */
export function removeStaleLock(lockPath, observedRaw, { _beforeGuardRecheck, _beforeGuardCreate } = {}) {
  const guardPath = `${lockPath}.recover`;
  // The guard is published with its content already in it (like the lock),
  // so a recoverer paused between creating and writing it can never be
  // mistaken for a crashed one. A guard freed or replaced while it is being
  // checked means its recoverer finished: try to take it again, a bounded
  // number of times, instead of giving up on the recovery.
  const guardContent = JSON.stringify({
    pid: process.pid,
    signature: processStartSignature(process.pid),
  });
  let acquired = false;
  for (let attempt = 0; attempt < GUARD_ACQUIRE_ATTEMPTS && !acquired; attempt++) {
    _beforeGuardCreate?.(attempt);
    if (createLockFile(guardPath, guardContent)) {
      acquired = true;
      break;
    }
    // Another recoverer is at work. A guard is held only for a few
    // synchronous calls, so one left by a dead recoverer is never taken over
    // automatically: freeing it, even briefly, could let two recoverers in.
    // Report it so the caller fails closed with a manual-removal hint.
    const guard = readLockOwner(guardPath);
    if (guard.missing) continue;
    // Only a guard naming a holder that is verifiably gone is a crash. An
    // unreadable guard names no one whose liveness could be checked, so it
    // is treated as busy however old it is.
    const busy = !guard.owner || !isLockOwnerStale(guard.owner, guardPath);
    // Re-read before deciding either way: a guard freed or replaced during
    // the liveness check means its recoverer finished, so retry.
    _beforeGuardRecheck?.();
    const again = readLockOwner(guardPath);
    if (again.missing || again.raw !== guard.raw) continue;
    return busy ? {} : { staleGuard: guardPath };
  }
  if (!acquired) return {};
  try {
    const current = readLockOwner(lockPath);
    if (!current.missing && current.raw === observedRaw && isLockOwnerStale(current.owner, lockPath)) {
      unlinkSync(lockPath);
    }
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  } finally {
    try {
      unlinkSync(guardPath);
    } catch {
      // ignore
    }
  }
  return {};
}

/**
 * Create the lock file with `content` already in it. The content is written to
 * a private temp file first and published with an atomic `link`, which fails
 * with EEXIST like `O_EXCL`. A published lock is therefore never empty, so no
 * contender can judge a live writer's lock stale (the empty-lock staleness
 * rule only covers locks left by older versions or crashed filesystems) and
 * stale recovery can never delete a lock whose writer is mid-publication.
 * Returns false when the lock already exists.
 */
/**
 * @param {string} lockPath
 * @param {string} content
 * @param {{ _beforePublish?: () => void }} [hooks]
 */
export function createLockFile(lockPath, content, { _beforePublish } = {}) {
  const tmpPath = `${lockPath}.${process.pid}.${randomUUID()}.new`;
  writeFileSync(tmpPath, content, { flag: 'wx' });
  try {
    _beforePublish?.();
    linkSync(tmpPath, lockPath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'EEXIST')) return false;
    throw error;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

function installLockExitHook() {
  if (lockExitHookInstalled) return;
  lockExitHookInstalled = true;
  process.on('exit', () => {
    releaseHeldVersionLocksOnExit();
  });
}

/**
 * Release the version locks this process still holds as it exits (an uncaught
 * error or an explicit process.exit()). A lock whose recorded child (the c8run
 * launcher or the archive extractor) is still running is left behind: that
 * child still works on the installation, and the stale check keeps the
 * reservation until it ends.
 */
export function releaseHeldVersionLocksOnExit() {
  for (const lockPath of [...heldVersionLocks.keys()]) {
    releaseLockFile(lockPath, { keepWhileChildAlive: true });
  }
}

function releaseLockFile(lockPath, { keepWhileChildAlive = false } = {}) {
  heldVersionLocks.delete(lockPath);
  const { owner } = readLockOwner(lockPath);
  const child = owner?.launcher;
  if (
    keepWhileChildAlive &&
    child &&
    Number.isInteger(child.pid) &&
    child.pid !== process.pid &&
    isRecordedProcessAlive(child.pid, child.signature)
  ) {
    return;
  }
  if (owner && owner.pid === process.pid) {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

/**
 * Describe who holds the version lock, if anyone other than this process does.
 * Returns null when it is free, stale, or held by this process.
 */
export function versionLockHolder(cacheDir, version) {
  const lockPath = getVersionLockPath(cacheDir, version);
  const { missing, owner } = readLockOwner(lockPath);
  if (missing) return null;
  if (owner && owner.pid === process.pid) return null;
  if (isLockOwnerStale(owner, lockPath)) return null;
  return owner ?? { pid: null };
}

/**
 * Acquire the per-version lock, waiting up to `timeoutMs` for a live holder.
 * Re-entrant within one process. Returns a release function.
 */
/**
 * @param {string} cacheDir
 * @param {string} version
 * @param {{ operation?: string, timeoutMs?: number, pollMs?: number }} [options]
 */
export async function acquireVersionLock(
  cacheDir,
  version,
  { operation = 'cluster operation', timeoutMs, pollMs = 100 } = {},
) {
  const lockPath = getVersionLockPath(cacheDir, version);
  const held = heldVersionLocks.get(lockPath);
  if (held) {
    held.count += 1;
    return () => releaseVersionLock(lockPath);
  }
  const waitMs = timeoutMs ?? msFromEnv('C8CTL_CLUSTER_LOCK_WAIT_MS', 2000);
  mkdirSync(cacheDir, { recursive: true });
  const deadline = Date.now() + waitMs;
  const content = JSON.stringify({
    pid: process.pid,
    signature: processStartSignature(process.pid),
    operation,
    version,
    createdAt: new Date().toISOString(),
    nonce: randomUUID(),
  });
  let lastTry = false;
  let staleGuard;
  for (;;) {
    if (createLockFile(lockPath, content)) {
      heldVersionLocks.set(lockPath, { count: 1 });
      installLockExitHook();
      return () => releaseVersionLock(lockPath);
    }
    const { missing, raw, owner } = readLockOwner(lockPath);
    if (missing) continue;
    if (isLockOwnerStale(owner, lockPath)) {
      ({ staleGuard } = removeStaleLock(lockPath, raw));
      if (staleGuard) {
        // A crashed recoverer's guard blocks recovery for good: fail now
        // instead of spinning until the deadline, and do not blame the
        // dead owner as a live one.
        throw new Error(
          `c8run ${version} is locked by a crashed c8ctl process (PID ${owner?.pid ?? 'unknown'}). ` +
            `A crashed c8ctl process left ${staleGuard} behind; if no other c8ctl process is running, remove it and ${lockPath}.`,
        );
      }
      // Retry at once; past the deadline, allow one last attempt only.
      if (Date.now() < deadline || !lastTry) {
        lastTry = Date.now() >= deadline;
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }
    }
    if (Date.now() >= deadline) {
      const who = owner
        ? `another c8ctl process (PID ${owner.pid}${owner.operation ? `, ${owner.operation}` : ''})`
        : 'another c8ctl process';
      throw new Error(
        `c8run ${version} is in use by ${who}. Wait for it to finish and try again. ` +
          `If no such process is running, remove ${lockPath}.`,
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Take the per-version lock without waiting: returns a release function, or
 * null when a live process (or a crashed recoverer's guard) holds it.
 */
export function tryAcquireVersionLockSync(cacheDir, version, operation = 'cluster housekeeping') {
  const lockPath = getVersionLockPath(cacheDir, version);
  const held = heldVersionLocks.get(lockPath);
  if (held) {
    held.count += 1;
    return () => releaseVersionLock(lockPath);
  }
  const content = JSON.stringify({
    pid: process.pid,
    signature: processStartSignature(process.pid),
    operation,
    version,
    createdAt: new Date().toISOString(),
    nonce: randomUUID(),
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (createLockFile(lockPath, content)) {
      heldVersionLocks.set(lockPath, { count: 1 });
      installLockExitHook();
      return () => releaseVersionLock(lockPath);
    }
    const { missing, raw, owner } = readLockOwner(lockPath);
    if (missing) continue;
    if (!isLockOwnerStale(owner, lockPath)) return null;
    if (removeStaleLock(lockPath, raw).staleGuard) return null;
  }
  return null;
}

function releaseVersionLock(lockPath) {
  const held = heldVersionLocks.get(lockPath);
  if (!held) return;
  held.count -= 1;
  if (held.count <= 0) releaseLockFile(lockPath);
}

/** Run `fn` while holding the per-version lock. */
export async function withVersionLock(cacheDir, version, operation, fn) {
  const release = await acquireVersionLock(cacheDir, version, { operation });
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * @param {{ cacheDir: string, version: string, unlinkLinked?: boolean }} config
 * @param {{ reason?: string }} [options]
 */
export function purgeInstalledVersion(config, { reason } = {}) {
  const logger = getLogger();

  // Never remove a version's install dir while an instance started from it is
  // still running — doing so orphans the process (it keeps holding its ports)
  // and destroys the .process pidfiles c8ctl relied on to find it, so
  // status/stop go blind (#560). This backstops every caller: the delete/purge
  // subcommands guard earlier with a friendlier message, and the rolling-update
  // path relies on this to refuse an in-place upgrade of a running version.
  if (isVersionInstanceRunning(config.cacheDir, config.version)) {
    throw new Error(
      `Refusing to remove c8run ${config.version}: an instance started from this version is still running. Stop it first with "c8ctl cluster stop".`,
    );
  }
  // Nor while another process holds this version's lock: a concurrent start
  // is between spawn and publishing its running record.
  const holder = versionLockHolder(config.cacheDir, config.version);
  if (holder) {
    throw new Error(
      `Refusing to remove c8run ${config.version}: it is in use by another c8ctl process` +
        `${holder.pid ? ` (PID ${holder.pid}${holder.operation ? `, ${holder.operation}` : ''})` : ''}.`,
    );
  }

  const installDir = join(config.cacheDir, `c8run-${config.version}`);
  if (isLinkedInstall(config.cacheDir, config.version)) {
    if (!config.unlinkLinked) refuseIfLinked(config.cacheDir, config.version, 'replace');
    // Remove only the link; the linked build directory is never touched (#623).
    logger.info(`Removing link to local build for ${config.version} (the build directory is kept)...`);
    unlinkSync(installDir);
    return;
  }
  const platformInfo = getPlatformIdentifier();
  const archiveFile = join(
    config.cacheDir,
    `c8run-${config.version}-${platformInfo.platform}-${platformInfo.arch}.${platformInfo.extension}`,
  );

  if (existsSync(installDir)) {
    const msg = reason || 'since a newer version is available';
    logger.info(`Removing cached installation for ${config.version} ${msg}...`);
    rmSync(installDir, { recursive: true });
  }
  if (existsSync(archiveFile)) {
    rmSync(archiveFile);
  }

  // Remove stored ETag so the next install records a fresh one
  const etagFile = getETagFilePath(config);
  if (existsSync(etagFile)) {
    rmSync(etagFile);
  }
}

function getETagFilePath(config) {
  return join(config.cacheDir, `c8run-${config.version}.etag`);
}

export function readStoredETag(config) {
  const etagFile = getETagFilePath(config);
  if (!existsSync(etagFile)) return null;
  try {
    return readFileSync(etagFile, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

export function storeETag(config, etag) {
  mkdirSync(config.cacheDir, { recursive: true });
  writeFileSync(getETagFilePath(config), etag);
}

export async function hasNewerVersionAvailable(config) {
  const storedETag = readStoredETag(config);

  const downloadUrl = getDownloadUrl(config.version);
  let remoteETag;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    // Same representation as the download, whose ETag was stored: with
    // Vary: Accept-Encoding a gzip variant can carry a different ETag.
    const response = await fetch(downloadUrl, {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'identity' },
      signal: controller.signal,
    });
    if (!response.ok) {
      // Can't determine — keep the current installation
      return false;
    }
    remoteETag = response.headers.get('etag') || response.headers.get('last-modified');
    if (!remoteETag) {
      // Server provides no version signal — keep the current installation
      return false;
    }
  } catch {
    // Network error — keep the current installation (allows offline use)
    return false;
  } finally {
    clearTimeout(timeout);
  }

  if (!storedETag) {
    // No ETag stored yet (e.g. first run after upgrade to this version).
    // Record the current remote ETag so future checks can compare, but
    // do NOT treat this as "update available" — the existing install is fine.
    storeETag(config, remoteETag);
    return false;
  }

  return remoteETag !== storedETag;
}

export async function ensureC8RunInstalled(config) {
  // Hold the per-version lock (a cross-process lock file) for the whole check,
  // download and extraction, so `install --from` in another process can never
  // link a local build under this version while the archive is extracted into
  // it. Re-entrant: CLI callers already hold it.
  return withVersionLock(config.cacheDir, config.version, 'cluster install', () => ensureC8RunInstalledLocked(config));
}

async function ensureC8RunInstalledLocked(config) {
  const logger = getLogger();

  // A linked local build (#623) is never downloaded over, updated or replaced:
  // check it before any prerelease/update/download branch.
  if (isLinkedInstall(config.cacheDir, config.version)) {
    if (!isC8RunInstalled(config)) {
      throw new Error(
        `c8run ${config.version} is linked to a local build, but no c8run launcher was found there. ` +
          `Fix the linked build or unlink it with "c8ctl cluster delete ${config.version}".`,
      );
    }
    if (config.requireGA && installedPrereleaseBuild(config.cacheDir, config.version)) {
      throw new Error(
        `c8run ${config.version} is linked to a local prerelease build; "stable" needs a GA build. ` +
          `Start it by its version instead, or unlink it with "c8ctl cluster delete ${config.version}".`,
      );
    }
    logger.info(`c8run ${config.version} is a linked local build; using it as-is.`);
    return;
  }

  // `stable` must never launch a prerelease, e.g. a rolling dir still holding
  // the alpha build installed through `alpha` before that minor went GA.
  const prereleaseBuild = config.requireGA ? installedPrereleaseBuild(config.cacheDir, config.version) : null;
  // Checked before downloading anything, and again right before the swap.
  if (config.requireGA) refuseIfClusterDataAtRisk(config);

  if (prereleaseBuild) {
    logger.info(
      `c8run ${config.version} holds a prerelease build (${prereleaseBuild.slice('c8run-'.length)}); "stable" needs a GA build, so it will be replaced.`,
    );
  } else if (isC8RunInstalled(config)) {
    if (config.checkForUpdates) {
      // Explicitly asked to check for updates (e.g. install subcommand with a rolling version)
      const hasUpdate = await hasNewerVersionAvailable(config);
      if (!hasUpdate) {
        logger.info(`c8run ${config.version} is already installed and up to date.`);
        return;
      }
      // Refuse to replace a running version's install dir out from under it.
      // purgeInstalledVersion throws if an instance is still running; surface
      // an update-specific hint so the user knows to stop the cluster first.
      if (isVersionInstanceRunning(config.cacheDir, config.version)) {
        throw new Error(
          `A newer c8run ${config.version} is available, but an instance started from the current ` +
            'install is still running. Updating now would orphan it and free none of its ports. ' +
            'Stop it first with "c8ctl cluster stop", then re-run the install.',
        );
      }
      // stable is replaced via a staged swap after the new build is validated,
      // so a rejected archive never leaves it without a usable install.
      if (!config.requireGA) purgeInstalledVersion(config);
    } else {
      // Use local installation as-is (start subcommand, or pinned version).
      // On a normal start this is noise; show it only with --verbose.
      if (config.verbose || !config.quietIfInstalled) {
        logger.info(`c8run ${config.version} is already installed.`);
      }

      // For rolling versions on start, do a bounded non-blocking check and hint.
      // We store the promise so tests can await it, but we don't block the caller.
      if (config.checkForUpdateHint) {
        config._hintPromise = fireAndForget(
          hasNewerVersionAvailable(config).then((hasUpdate) => {
            if (hasUpdate) {
              logger.info(
                `A newer server version is available. Install it with: c8ctl cluster install ${config.version}`,
              );
            }
          }),
        );
      }

      return;
    }
  }

  // Reached the download/extract fallback. Either nothing is installed, or the
  // install dir exists but its binary is missing/corrupt (isC8RunInstalled is
  // false, so the guarded rolling-update branch above was skipped entirely).
  // extractArchive writes into c8run-${version}; if an instance started from
  // this version is still live — a partial/corrupt install whose processes are
  // running — extracting would overwrite files under the live cluster and could
  // corrupt it. Refuse here too, mirroring the rolling-update guard above, so a
  // (re)install can never mutate a running install (#560).
  if (isVersionInstanceRunning(config.cacheDir, config.version)) {
    throw new Error(
      `Refusing to (re)install c8run ${config.version}: an instance started from it is still running, ` +
        'and extracting now would overwrite files under the live cluster. ' +
        'Stop it first with "c8ctl cluster stop", then re-run the install.',
    );
  }

  if (!isC8RunInstalled(config)) logger.info('No local installation found. Setting up...');

  let download;
  try {
    download = await downloadC8Run(config);
  } catch (error) {
    const note = config.requireGA && describePrereleaseOnlyStable(config.cacheDir, config.version);
    if (note) throw new Error(`${note} ${errorMessage(error)}`, { cause: errorCauseOrSelf(error) });
    throw error;
  }
  const { archivePath, etag } = download;

  const installDir = join(config.cacheDir, `c8run-${config.version}`);

  // Rechecked after the download: `install --from` may have linked a local
  // build under this version meanwhile, and extracting would write into it (#623).
  refuseIfLinked(config.cacheDir, config.version, 'install over');
  if (config.requireGA) {
    await installGABuild(config, archivePath, installDir);
  } else {
    await extractArchive(archivePath, installDir, {
      lock: { cacheDir: config.cacheDir, version: config.version },
    });
  }

  // Clean up the downloaded archive to save disk space
  if (existsSync(archivePath)) {
    rmSync(archivePath);
  }

  if (!config.requireGA) {
    await chmod(getC8RunBinaryPath(config), 0o755);
  }

  // Store the ETag for rolling versions so future checks can detect new releases
  if (config.isRolling && etag) {
    storeETag(config, etag);
  }

  logger.info(`c8run ${config.version} installed successfully.`);
}

/**
 * Install the archive for `stable` without ever leaving a prerelease or
 * nothing in place: extract into a staging dir, require a GA launcher there,
 * then swap it in. Any failure before the swap leaves the existing install
 * (e.g. a usable alpha build) untouched.
 */
async function installGABuild(config, archivePath, installDir) {
  const logger = getLogger();
  const stagingRoot = join(config.cacheDir, `.staging-c8run-${config.version}-${process.pid}`);
  const stagedDir = join(stagingRoot, `c8run-${config.version}`);
  // Dot-prefixed so neither dir is ever listed as an installed version ("c8run-*").
  const backupDir = join(config.cacheDir, `.replaced-c8run-${config.version}-${process.pid}`);
  // Leftovers of runs that were killed outright (SIGKILL, power loss) cannot clean up after themselves.
  sweepStaleInstallDirs(config.cacheDir);
  rmSync(stagingRoot, { recursive: true, force: true });

  // `finally` does not run when a signal ends the process, so clean up here.
  // A signal that lands during the synchronous swap below is only delivered on
  // the next event-loop turn; `finally` waits a full event-loop turn, poll
  // phase included, before removing these listeners, so the handler still runs and the command exits with 128 + signal.
  const extraction = new AbortController();
  let extracting = Promise.resolve();
  let interrupted = false;
  /** @type {Array<[NodeJS.Signals, () => Promise<void>]>} */
  const signalHandlers = INTERRUPT_SIGNALS.map((signal) => {
    const handler = async () => {
      interrupted = true;
      extraction.abort();
      // The extractor must be gone first, or it can recreate files after the cleanup.
      await extracting.catch(() => {});
      removeStagingRoot(stagingRoot);
      process.exit(128 + osConstants.signals[signal]);
    };
    process.on(signal, handler);
    return [signal, handler];
  });

  try {
    extracting = extractArchive(archivePath, stagedDir, {
      abortSignal: extraction.signal,
      lock: { cacheDir: config.cacheDir, version: config.version },
    });
    // On an interrupt the handler owns the shutdown; do not let the abort error unwind into the caller first.
    await extracting.catch((error) => {
      if (interrupted) return new Promise(() => {});
      throw error;
    });
    const stagedBinary = findC8RunBinaryPath({ cacheDir: stagingRoot, version: config.version });
    if (!stagedBinary) {
      throw new Error(`The downloaded c8run ${config.version} archive does not contain a c8run launcher.`);
    }
    const stagedBuild = basename(dirname(stagedBinary));
    if (isPrereleaseBuild(stagedBuild)) {
      throw new Error(
        `The downloaded c8run ${config.version} is a prerelease build (${stagedBuild.slice('c8run-'.length)}); ` +
          '"stable" needs a GA build. Try again once the GA build is published, or start an explicit GA version.',
      );
    }
    await chmod(stagedBinary, 0o755);

    // Rechecked here: another c8ctl may have started this version during the download.
    if (isVersionInstanceRunning(config.cacheDir, config.version)) {
      throw new Error(
        `Refusing to replace c8run ${config.version}: an instance started from it is still running. Stop it first with "c8ctl cluster stop".`,
      );
    }

    // Rechecked here too: data may have been created during the download.
    refuseIfClusterDataAtRisk(config);
    // And here: a link registered during extraction must never be replaced (#623).
    refuseIfLinked(config.cacheDir, config.version, 'replace');

    const replacing = existsSync(installDir);
    if (replacing) {
      logger.info(`Replacing the existing c8run ${config.version} build...`);
      rmSync(backupDir, { recursive: true, force: true });
      renameSync(installDir, backupDir);
    }
    try {
      renameSync(stagedDir, installDir);
    } catch (error) {
      if (replacing) renameSync(backupDir, installDir);
      throw error;
    }
    if (replacing) rmSync(backupDir, { recursive: true, force: true });
  } finally {
    // Let a SIGINT/SIGTERM that arrived during the synchronous swap reach its
    // handler: removing the listeners first would make Node drop it.
    // Signals are read in the poll phase. This code may itself run in a poll
    // phase (after `await chmod`), whose check phase follows without polling
    // again, so wait two check phases: a full loop turn, poll included, lies between.
    await new Promise((resolve) => setImmediate(() => resolve(undefined)));
    await new Promise((resolve) => setImmediate(() => resolve(undefined)));
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

/** @type {NodeJS.Signals[]} */
const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM'];

function removeStagingRoot(stagingRoot) {
  try {
    rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best effort: the next install or delete/purge sweeps what is left.
  }
}

const STALE_INSTALL_DIR = /^\.(staging|replaced)-(c8run-.+)-(\d+)$/;

/**
 * Clean up after `.staging-c8run-*` and `.replaced-c8run-*` dirs whose owning
 * c8ctl (the trailing pid) is gone. They are dot-prefixed, so `cluster list`
 * and `cluster delete` never see them. Dirs of a live pid belong to a
 * concurrent install and are left alone.
 *
 * A staging dir is only ever a partial extraction, so it is deleted. A
 * `.replaced` dir is the previous install, set aside just before the swap; if
 * its owner died between the two renames it is the only copy left, so it is
 * moved back when the install dir is missing and deleted only when redundant.
 */
export function sweepStaleInstallDirs(cacheDir) {
  if (!existsSync(cacheDir)) return;
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    const match = entry.isDirectory() && STALE_INSTALL_DIR.exec(entry.name);
    if (!match || isPidAlive(Number(match[3]))) continue;
    // Hold the version's lock through the mutation, so a concurrent start
    // cannot reserve the install between the check and the rename/removal.
    // A version another c8ctl process holds locked is left to that process.
    let release;
    try {
      release = tryAcquireVersionLockSync(cacheDir, match[2].slice('c8run-'.length));
    } catch {
      release = null;
    }
    if (!release) continue;
    const dir = join(cacheDir, entry.name);
    try {
      const installDir = join(cacheDir, match[2]);
      if (match[1] === 'replaced' && !existsSync(installDir)) {
        renameSync(dir, installDir);
      } else {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Best effort: housekeeping must not fail the command that triggered it.
    } finally {
      release();
    }
  }
}

// ---------------------------------------------------------------------------
// Process management
// ---------------------------------------------------------------------------

const STARTUP_SUMMARY_MARKER = '- Operate:';

/**
 * c8run's zerolog console lines (`9:57AM INF …`). The summary is printed
 * as soon as Camunda is healthy, but the captured output continues with
 * these log lines while the Connectors runtime still starts. Cut there —
 * printing them after the summary looks like the cluster started twice.
 */
const C8RUN_LOG_LINE = /^\d{1,2}:\d{2}(?::\d{2})?(?:AM|PM)?\s+(?:DBG|INF|WRN|ERR|FTL|PNC|TRC)\s/;

export function extractStartupSummary(rawOutput) {
  const output = rawOutput.replace(ANSI_SGR, '');
  const startIndex = output.indexOf(STARTUP_SUMMARY_MARKER);
  if (startIndex === -1) {
    return null;
  }
  const lines = output.slice(startIndex).split('\n');
  const summaryLines = [];
  for (const line of lines) {
    if (C8RUN_LOG_LINE.test(line.trimStart())) break;
    summaryLines.push(line);
  }
  return summaryLines.join('\n').trim();
}

function writeDebug(message) {
  process.stderr.write(`[debug] ${message}\n`);
}

async function waitForClusterReady(maxWaitMs = CLUSTER_STARTUP_TIMEOUT_MS, debug = false) {
  const logger = getLogger();
  let attempt = 0;
  const startTime = Date.now();
  const healthUrl = 'http://localhost:9600/actuator/health';
  const progressLabel = 'Waiting for Camunda 8 Run to become healthy';

  logger.info('Waiting for cluster to be ready...');
  const endActivity = startActivity(progressLabel);

  while (Date.now() - startTime < maxWaitMs) {
    attempt += 1;
    try {
      const response = await fetch(healthUrl);
      if (response.ok) {
        const data = await response.json();
        if (!isRecord(data)) throw new Error('Health check response was not a JSON object');
        if (debug) {
          writeDebug(
            `Health check #${attempt} (${Date.now() - startTime}ms): HTTP ${response.status}, status ${String(data.status)}`,
          );
        }
        if (data.status === 'UP') {
          logger.info('Cluster is ready!');
          endActivity(true);
          return true;
        }
      } else if (debug) {
        writeDebug(`Health check #${attempt} (${Date.now() - startTime}ms): HTTP ${response.status}`);
      }
    } catch (error) {
      // Cluster not ready yet, continue polling
      if (debug) {
        writeDebug(`Health check #${attempt} (${Date.now() - startTime}ms): ${formatErrorWithCause(error)}`);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  logger.warn('Cluster did not become ready within timeout.');
  endActivity(false);
  return false;
}

function printSummary(rawOutput, version, port = DEFAULT_HTTP_PORT, debug = false) {
  const summary = extractStartupSummary(rawOutput);

  if (summary && debug) {
    // --debug already streamed c8run's raw output, summary included; don't
    // print it a second time.
    printLine();
  } else if (summary) {
    printLine(`\n${summary}\n`);
  } else {
    // c8run daemonizes so captured output is often empty — print known defaults
    const urls = clusterUrls(port);
    printLine();
    printLine(`Camunda 8 (${version}) is running:`);
    printLine();
    printLine(`  - Operate:    ${urls.operate}`);
    printLine(`  - Tasklist:   ${urls.tasklist}`);
    printLine(`  - Zeebe GRPC: ${urls.zeebeGrpc}`);
    printLine(`  - Zeebe REST: ${urls.zeebeRest}`);
    printLine(`  - Health:     ${urls.health}`);
    printLine();
    printLine('  Default credentials: demo / demo');
    printLine();
  }

  if (port !== DEFAULT_HTTP_PORT) {
    // The built-in 'local' profile targets the default port; tell the user how
    // to point c8ctl at this cluster rather than rewriting their profile.
    printLine(`  c8ctl's 'local' profile targets port ${DEFAULT_HTTP_PORT}. To use this cluster, either:`);
    printLine(
      `    c8ctl add profile local-${port} --baseUrl=http://localhost:${port}/v2 --username=demo --password=demo`,
    );
    printLine(`    c8ctl use profile local-${port}`);
    printLine(`  or, with no active profile, set CAMUNDA_BASE_URL=http://localhost:${port}/v2`);
    printLine();
  }
}

async function startC8Run(config, debug = false, startArgs = [], port = DEFAULT_HTTP_PORT) {
  const logger = getLogger();
  const binaryPath = getC8RunBinaryPath(config);
  const logDir = join(dirname(binaryPath), 'log');

  if (!existsSync(binaryPath)) {
    throw new Error(`c8run binary not found at ${binaryPath}`);
  }

  const record = readRunningClusterRecord(config.cacheDir);

  if (record?.active) {
    // Check whether actual cluster processes are still alive.
    // If they are, refuse to start a second instance.
    // If not, the active flag is stale (e.g. crash, WSL restart, force-kill)
    // — the launch below replaces the record.
    if (hasRunningClusterPidfiles(config.cacheDir)) {
      logger.warn('A cluster appears to be running already.');
      logger.info(`Detected running version marker: ${record.version}`, { essential: true });
      logger.info(`Use "c8ctl cluster stop" to stop it first.${stalePidfileHint(config.cacheDir)}`, {
        essential: true,
      });
      return;
    }

    logger.warn('Found stale cluster marker (no running processes detected). Cleaning up.');
  } else if (hasRunningClusterPidfiles(config.cacheDir)) {
    // Not active, but a live process is still tracked — typically an
    // orphan recorded only in the durable cache-root PID record after its
    // install dir was replaced/removed (#560). Refuse rather than launch a
    // second instance: a successful start would overwrite the record with a
    // fresh snapshot (losing the orphan's PID), and on the default ports it
    // would collide with the still-running process. Preserve the record so
    // "c8ctl cluster stop" can still find and reap the orphan.
    logger.warn(
      'A cluster process appears to be running already (no active marker, but a live tracked process was found).',
    );
    if (record?.version) {
      logger.info(`Detected running version from the durable PID record: ${record.version}`, {
        essential: true,
      });
    }
    throw new Error(
      `Refusing to start while cluster processes survive without an active marker. Stop them first with "c8ctl cluster stop".${stalePidfileHint(config.cacheDir)}`,
    );
  }

  // Retire stale pidfiles using the prior signatures before dropping the stale
  // record and spawning a replacement, so a reused PID cannot be checked
  // against the old process if startup is interrupted before recording anew.
  clearStaleRunningClusterRecord(config.cacheDir);

  logger.info('Starting Camunda 8 local cluster...');

  // Record the chosen port BEFORE spawning c8run. If c8ctl is interrupted
  // while the launcher is still running (SIGINT/SIGTERM, crash), c8run's
  // `.process` pidfiles can remain live without the success/failure writes
  // below ever running — and `cluster status` reads the recorded port whenever
  // tracked processes survive. Without this early write, recovery status would
  // advertise the default port for a cluster actually serving on the custom
  // one. This also replaces a stale active record.
  writeRunningClusterRecord(config.cacheDir, { version: config.version, port });

  // c8run passes its environment to every Java process it launches. An
  // inherited SERVER_PORT would therefore move the bundled Connectors runtime
  // onto the Camunda port as well (port clash) — use --port instead. On Windows
  // the variable name is case-insensitive, so the exclusion must be too.
  const launchEnv = buildC8RunLaunchEnv(resolveLocalStoreEnv(process.env, process.cwd()));
  if (debug) {
    writeDebug(`Spawning: ${[binaryPath, 'start', ...startArgs].join(' ')}`);
    writeDebug(`Working directory: ${dirname(binaryPath)}`);
    writeDebug(`Logs: ${logDir}`);
  }
  const proc = spawn(binaryPath, ['start', ...startArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: dirname(binaryPath),
    env: { ...launchEnv, C8RUN_CLI_NAME },
  });

  if (typeof proc.pid !== 'number') {
    // spawn() reports this failure via an async 'error' event. Wait for it so
    // the actionable OS error is logged before the process exits.
    const spawnError = await new Promise((resolve) => {
      proc.once('error', (error) => resolve(error));
    });
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      clearRunningClusterRecord(config.cacheDir);
    }
    logger.error(`Failed to spawn c8run: ${errorMessage(spawnError)}`);
    logger.error('Failed to start cluster process: no PID received from c8run.');
    logger.error(`Check logs in: ${logDir}`);
    logger.info(`Print logs with: cat "${logDir}"/*.log`, { essential: true });
    await flushStartHints(config);
    process.exit(1);
  }

  // Keep the version reserved while this launcher lives, even if c8ctl is
  // killed before c8run writes its pidfiles.
  // A failure to record must not release the lock early: this process keeps
  // holding it while it waits for the launcher below, so only warn.
  try {
    recordVersionLockLauncher(config.cacheDir, config.version, proc.pid);
  } catch (error) {
    logger.warn(`Could not record the c8run launcher in the version lock: ${errorMessage(error)}`);
  }

  let startupOutput = '';

  const handleOutput = (chunk, stream) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    startupOutput += text;
    if (debug) {
      stream.write(text);
    }
  };

  proc.stdout?.on('data', (chunk) => {
    handleOutput(chunk, process.stdout);
  });

  proc.stderr?.on('data', (chunk) => {
    handleOutput(chunk, process.stderr);
  });

  // Wait for the c8run Go binary to exit — it spawns Java services then exits
  /** @type {number | null} */
  let exitCode = null;
  /** @type {NodeJS.Signals | null} */
  let exitSignal = null;

  try {
    await new Promise((resolve, reject) => {
      proc.on('error', (err) => {
        reject(new Error(`Failed to spawn c8run: ${err.message}`));
      });
      proc.on('close', (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        resolve(undefined);
      });
    });
  } catch (error) {
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      clearRunningClusterRecord(config.cacheDir);
    }
    throw error;
  }

  if (debug) {
    writeDebug(
      `c8run exited with code ${exitCode ?? 'unknown'}${exitSignal ? ` (signal: ${exitSignal})` : ''} after writing ${Buffer.byteLength(startupOutput, 'utf8')} bytes of output`,
    );
  }

  if (exitCode !== 0) {
    // A failed tenant probe leaves healthy engines alive; preserve their identity
    // for stop/status even if the installation directory is subsequently replaced.
    try {
      // Keep the port with the survivors: without it a failed custom-port
      // start would leave status reporting the default port for processes
      // that actually serve on the custom one.
      recordRunningClusterPids(config, { skipEmpty: true, startupFailed: true, port });
    } catch (error) {
      logger.warn(
        `Could not record surviving cluster processes: ${formatErrorWithCause(error)}. Use "c8ctl cluster stop" while the installation is still present.`,
      );
    }
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      clearRunningClusterRecord(config.cacheDir);
    }
    if (startupOutput.trim()) {
      logger.error(`c8run output:\n${formatC8RunOutput(startupOutput).trim()}`);
    }
    if (startArgs.length > 0 && /flag provided but not defined: -physical-tenants/.test(startupOutput)) {
      logger.error(physicalTenantsUnsupportedHint(config.version, '--physical-tenants'));
    }
    if (/flag provided but not defined: -port\b/.test(startupOutput)) {
      logger.error(
        'This cached c8run build does not support --port. Install a newer Camunda 8 Run build (for example "c8ctl cluster install 8.10") or start without --port.',
      );
    }
    logger.error(
      `c8run start exited with code ${exitCode ?? 'unknown'}${exitSignal ? ` (signal: ${exitSignal})` : ''}. Cluster will not be marked as running.`,
    );
    await flushStartHints(config);
    process.exit(typeof exitCode === 'number' && exitCode > 0 ? exitCode : 1);
  }

  logger.info('Cluster process launched, waiting for cluster to be ready...');

  const isReady = await waitForClusterReady(CLUSTER_STARTUP_TIMEOUT_MS, debug);

  if (isReady) {
    // Publish the PIDs, port and active flag in one atomic record write before
    // the cluster is reported running.
    //
    // If recording the PIDs fails, we must NOT abort here and leave a
    // just-started, healthy cluster untracked — that strands it for both
    // `status` and `stop`. The install dir still exists at this point, so the
    // active flag + c8run's own `.process` pidfiles keep the cluster fully
    // trackable and stoppable; only the extra orphan-recovery handle (needed
    // later, if the dir is removed) is missing, which we warn on.
    try {
      recordRunningClusterPids(config, { port, active: true });
    } catch (error) {
      logger.warn(
        `Could not persist the durable cluster PID record (${
          error instanceof Error ? error.message : String(error)
        }); the cluster is still tracked via its markers and pidfiles.`,
      );
      try {
        writeRunningClusterRecord(config.cacheDir, { version: config.version, port, active: true });
      } catch {
        logger.warn(
          'The cluster is running but not recorded. Stop it with "c8ctl cluster stop" while the installation is still present.',
        );
      }
    }
    printSummary(startupOutput, config.version, port, debug);
  } else {
    // Readiness can fail even after c8run exits successfully. Retain the same
    // recovery handle as a nonzero launcher exit before reporting failure.
    try {
      // Keep the port with the survivors (same reason as the nonzero launcher
      // exit path above).
      recordRunningClusterPids(config, { skipEmpty: true, startupFailed: true, port });
    } catch (error) {
      logger.warn(
        `Could not record surviving cluster processes: ${formatErrorWithCause(error)}. Use "c8ctl cluster stop" while the installation is still present.`,
      );
    }
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      clearRunningClusterRecord(config.cacheDir);
    }
    logger.error('Cluster failed to start within timeout.');
    logger.error(`Check logs in: ${logDir}`);
    logger.info(`Print logs with: cat "${logDir}"/*.log`, { essential: true });
    process.exit(1);
  }
}

/** True when a PID refers to a live process. EPERM (owned by another user) counts as alive. */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error, 'EPERM');
  }
}

/**
 * True on platforms where `processStartSignature()` can produce a real
 * fingerprint (Linux, macOS/BSD, Windows). On any other platform no PID can be
 * fingerprinted, so callers must degrade to a liveness-only reuse guard rather
 * than dropping otherwise-trackable PIDs (#560).
 *
 * A fingerprinting platform can still have a host that cannot run the query
 * right now (a macOS Seatbelt sandbox cannot exec setuid `/bin/ps`, #1393);
 * see `processSignatureQueryUnavailable()`. That never turns this false: the
 * identity checks stay enforced, and PIDs recorded with `UNVERIFIED_SIGNATURE`
 * by such a host are never signalled.
 */
export function platformSupportsProcessSignature({ platform = osPlatform() } = {}) {
  return platform === 'linux' || platform === 'darwin' || platform.endsWith('bsd') || platform === 'win32';
}

/**
 * Recorded in place of a signature for a live PID that `cluster start` could
 * not fingerprint because this host cannot run `ps` (macOS sandbox, #1393). It
 * marks the PID as deliberately tracked without an identity, unlike a legacy
 * or hand-edited unsigned record. Its identity can never be verified, so c8ctl
 * never signals it: it stays visible and `cluster stop` prints how to inspect
 * and stop it manually.
 */
export const UNVERIFIED_SIGNATURE = 'unverified:no-signature-query';

/** True for the deliberately-unsigned marker recorded when `ps` cannot run. */
export function isUnverifiedSignature(signature) {
  return typeof signature === 'string' && signature.startsWith(UNVERIFIED_SIGNATURE);
}

/**
 * True when this host is on a `ps`-based fingerprinting platform (macOS/BSD)
 * but cannot start `ps` (EPERM/EACCES in a macOS sandbox, or ENOENT). The
 * probe is memoized per PATH, so a test (or a caller) that changes PATH gets a
 * fresh answer. `platform` and `probe` are injectable for tests.
 */
export function processSignatureQueryUnavailable({ platform = osPlatform(), probe = psCanSpawn } = {}) {
  if (platform !== 'darwin' && !platform.endsWith('bsd')) return false;
  return !probe();
}

const psSpawnableByPath = new Map();

/**
 * Whether `ps` can be spawned on this host, memoized per PATH. Only a failure
 * to start the program counts as unavailable; a slow or non-zero run still
 * means signatures can be read.
 */
function psCanSpawn() {
  const key = process.env.PATH ?? '';
  if (!psSpawnableByPath.has(key)) {
    const result = spawnSync('ps', ['-o', 'pid=', '-p', String(process.pid)], { stdio: 'ignore', timeout: 3000 });
    psSpawnableByPath.set(key, !psSpawnFailed(result.error));
  }
  return psSpawnableByPath.get(key);
}

/** True when `error` (from spawnSync) means the program could not be started. */
export function psSpawnFailed(error) {
  return (
    error !== undefined &&
    (hasErrorCode(error, 'EPERM') || hasErrorCode(error, 'EACCES') || hasErrorCode(error, 'ENOENT'))
  );
}

/**
 * A best-effort, platform-native "start signature" for a PID — enough to tell
 * the ORIGINAL process apart from an unrelated one that reused the same numeric
 * PID after the original exited. Returns a stable string, or null when the
 * platform/environment gives us nothing to fingerprint with (in which case
 * callers fall back to a liveness-only check). Never throws.
 */
export function processStartSignature(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  const platform = osPlatform();
  try {
    if (platform === 'linux') {
      // /proc/<pid>/stat field 22 is the process start time (clock ticks since
      // boot) — fixed for the life of the process and re-assigned with the PID,
      // so it distinguishes a reused PID. `comm` (field 2) can contain spaces
      // and parentheses, so parse the numeric fields from the LAST ')'.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const rparen = stat.lastIndexOf(')');
      if (rparen === -1) return null;
      const fields = stat
        .slice(rparen + 1)
        .trim()
        .split(/\s+/);
      // After ')' the fields are state(3), ppid(4), …; starttime is field 22,
      // i.e. index 19 of this remainder (22 - 3).
      const starttime = fields[19];
      return starttime ? `linux:${starttime}` : null;
    }
    if (platform === 'darwin' || platform.endsWith('bsd')) {
      // `ps -o lstart=` prints the process start timestamp, but only at
      // ONE-SECOND resolution — a PID reused within that same second would
      // reproduce it, and macOS `ps` exposes no higher-resolution creation
      // time. Pair it with the executable path (`comm=`), which is fixed for
      // the life of the process and an unrelated process that reused the PID
      // will not share. The combined fingerprint means `recordedPidIsLive()`
      // rejects such a replacement instead of signalling an unrelated process.
      const out = execFileSync('ps', ['-o', 'lstart=,comm=', '-p', String(pid)], {
        encoding: 'utf-8',
        timeout: 3000,
        // `lstart` is rendered in the process locale, so a start under one
        // LC_TIME and a stop under another would produce different strings for
        // the SAME live process — `recordedPidIsLive()` would then reject the
        // orphan as gone and never reap it. Pin a fixed C/POSIX locale so the
        // signature is locale-independent and stable across invocations (#560).
        env: { ...process.env, LC_ALL: 'C', LC_TIME: 'C', LANG: 'C' },
      }).trim();
      return out ? `ps:${out}` : null;
    }
    if (platform === 'win32') {
      // Windows is a supported platform (#560): fingerprint with the process
      // creation time from CIM/WMI. Paired with the PID it distinguishes the
      // original process from an unrelated one that reused the numeric PID.
      // Guard the null case so a missing PID yields empty output (→ null) rather
      // than a property access on $null throwing.
      const out = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToString('o') }`,
        ],
        // PowerShell start-up plus a CIM query can exceed 5 s on a loaded
        // machine; a timeout yields no signature, which makes a live orphan
        // look stopped, so allow a generous budget.
        { encoding: 'utf-8', timeout: 10000 },
      ).trim();
      return out ? `win:${out}` : null;
    }
  } catch {
    // No signature available — the caller falls back to a liveness-only check.
  }
  return null;
}

function recordedPidStatus(pid, signature, signatureOf = processStartSignature) {
  if (!isPidAlive(pid)) {
    return 'stale';
  }
  if (!signature) {
    // No signature recorded. On a fingerprinting platform this can only be a
    // stale/legacy/hand-edited record (our writer always signs live PIDs there
    // now), whose bare numeric liveness could match a reused unrelated process
    // — refuse it. Only non-fingerprinting platforms keep the liveness-only
    // degrade, since there no recorded PID can ever carry a signature and
    // rejecting would strand every real orphan (#560/#568).
    // A host that cannot query signatures right now (macOS sandbox, #1393)
    // cannot tell a legacy record from a stale one, so keep it visible but
    // never signalable rather than trusting liveness.
    if (!platformSupportsProcessSignature()) return 'live';
    return processSignatureQueryUnavailable() ? 'unknown' : 'stale';
  }
  if (isUnverifiedSignature(signature)) {
    // Tracked without an identity by a host that could not run `ps` (#1393).
    // Liveness alone cannot prove the number is still ours, so it stays
    // visible (the cluster is not stranded) but is never signalled.
    return 'unknown';
  }
  const current = signatureOf(pid);
  if (current === null) {
    // The query finds no process when the PID exited after the liveness
    // check above (on Windows a freed PID is quickly reused by a short-lived
    // process). A PID that is gone now is stale, not of unknown identity.
    if (!isPidAlive(pid)) return 'stale';
    // Unknown identity stays visible to status/stop, but is never signalable.
    return 'unknown';
  }
  return current === signature ? 'live' : 'stale';
}

/**
 * True only when the PID is alive and its recorded identity is confirmed. An
 * unavailable identity query is unknown, not proof that the PID was reused.
 */
export function recordedPidIsLive(pid, signature) {
  return recordedPidStatus(pid, signature) === 'live';
}

/**
 * Collect the PIDs recorded in c8run `.process` pidfiles under `cacheDir`.
 * When `version` is given only that version's install dir is scanned;
 * otherwise every `c8run-*` install dir is scanned. Each install dir and its
 * immediate subdirectories are scanned (max depth 1) rather than a full
 * recursive DFS — c8run installs can contain large extracted trees, logs, and
 * data that would make a deep walk slow. Returns each distinct parsed PID
 * (alive or not); the caller decides liveness.
 */
function parsePidfilePids(contents) {
  const pids = new Set();
  for (const entry of contents.split(/[\r\n,;]/)) {
    const pid = Number(entry.trim());
    if (Number.isSafeInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * @param {string} cacheDir
 * @param {{ version?: string }} [options]
 */
function collectPidfileEntries(cacheDir, { version } = {}) {
  const pidfiles = [];
  if (!existsSync(cacheDir)) {
    return pidfiles;
  }

  let versionDirs;
  if (version) {
    versionDirs = [{ version, path: join(cacheDir, `c8run-${version}`) }];
  } else {
    versionDirs = readdirSync(cacheDir, { withFileTypes: true })
      .filter((entry) => isDirEntry(cacheDir, entry) && entry.name.startsWith('c8run-'))
      .map((entry) => ({
        version: entry.name.slice('c8run-'.length),
        path: join(cacheDir, entry.name),
      }));
  }

  for (const { version: pidfileVersion, path: versionDir } of versionDirs) {
    let entries;
    try {
      entries = readdirSync(versionDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Collect directories at this level to also check one level deeper.
    const dirsToCheck = [versionDir];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        dirsToCheck.push(join(versionDir, entry.name));
      }
    }

    for (const dir of dirsToCheck) {
      let dirEntries;
      try {
        dirEntries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of dirEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.process')) {
          continue;
        }
        let contents;
        try {
          contents = readFileSync(join(dir, entry.name), 'utf-8');
        } catch {
          // Pidfile may have been removed between listing and reading.
          continue;
        }
        for (const pid of parsePidfilePids(contents)) {
          pidfiles.push({
            path: join(dir, entry.name),
            pid,
            version: pidfileVersion,
          });
        }
      }
    }
  }

  return pidfiles;
}

export function collectPidfilePids(cacheDir, options = {}) {
  return collectPidfileEntries(cacheDir, options).map(({ pid }) => pid);
}

function pidfileIdentityKey(version, pid) {
  return `${version}\0${pid}`;
}

function retireStalePidfileEntry({ path, pid }) {
  let contents;
  try {
    contents = readFileSync(path, 'utf-8');
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return;
    throw error;
  }

  const pids = parsePidfilePids(contents);
  if (!pids.includes(pid)) {
    return;
  }

  // Keep the process-tree entries that are still live when pruning a stale PID.
  const remainingPids = pids.filter((candidate) => candidate !== pid && isPidAlive(candidate));
  if (remainingPids.length === 0) {
    rmSync(path, { force: true });
    return;
  }

  try {
    writeFileSync(path, remainingPids.join('\n'));
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) {
      throw error;
    }
  }
}

/**
 * @param {string} cacheDir
 * @param {{ version?: string, knownSignatures?: Map<string, string>, retireStale?: boolean }} [options]
 */
function livePidfileEntries(cacheDir, { version, knownSignatures = new Map(), retireStale = false } = {}) {
  const signatureChecks = new Map();
  const liveEntries = [];

  for (const entry of collectPidfileEntries(cacheDir, { version })) {
    const key = pidfileIdentityKey(entry.version, entry.pid);
    const recordedSignature = knownSignatures.get(key);
    if (!isPidAlive(entry.pid)) {
      if (retireStale) {
        retireStalePidfileEntry(entry);
      }
      continue;
    }

    if (typeof recordedSignature !== 'string') {
      liveEntries.push(entry);
      continue;
    }

    if (!signatureChecks.has(key)) {
      signatureChecks.set(key, recordedPidStatus(entry.pid, recordedSignature) !== 'stale');
    }
    if (signatureChecks.get(key)) {
      liveEntries.push(entry);
    } else if (retireStale) {
      retireStalePidfileEntry(entry);
    }
  }

  return liveEntries;
}

function hasUnverifiablePidfileSurvivor(cacheDir, version, signatures) {
  for (const entry of collectPidfileEntries(cacheDir, { version })) {
    const key = pidfileIdentityKey(entry.version, entry.pid);
    const recordedSignature = signatures.get(key);
    if (!signatures.has(key)) {
      continue;
    }
    if (!isPidAlive(entry.pid)) {
      retireStalePidfileEntry(entry);
      continue;
    }
    if (typeof recordedSignature !== 'string') {
      return true;
    }
    if (isUnverifiedSignature(recordedSignature)) {
      // c8run stop SIGKILLs pidfile PIDs; an unverified identity must only
      // ever get the direct stop's SIGTERM.
      return true;
    }

    const currentSignature = processStartSignature(entry.pid);
    if (currentSignature === null) {
      if (!isPidAlive(entry.pid)) {
        retireStalePidfileEntry(entry);
        continue;
      }
      return true;
    }
    if (currentSignature !== recordedSignature) {
      retireStalePidfileEntry(entry);
    }
  }
  return false;
}

function revalidatePidfileAttempt(cacheDir, version, pidfileAttempt, previousSignatures, record) {
  const entriesByPid = new Map();
  const stalePids = new Set();
  for (const entry of collectPidfileEntries(cacheDir, { version })) {
    const entries = entriesByPid.get(entry.pid) ?? [];
    entries.push(entry);
    entriesByPid.set(entry.pid, entries);

    if (!isPidAlive(entry.pid)) {
      stalePids.add(entry.pid);
      retireStalePidfileEntry(entry);
      continue;
    }
    if (!pidfileAttempt.has(entry.pid)) {
      const identity = pidfileIdentity(record, version, entry.pid, null);
      identity.signature = identity.recordedSignature ?? processStartSignature(entry.pid);
      pidfileAttempt.set(entry.pid, identity);
      previousSignatures.set(entry.pid, identity.signature);
    }
  }

  let hasUnverifiablePidfile = false;
  const checkedSignatures = new Map();
  if (platformSupportsProcessSignature()) {
    for (const [pid, identity] of pidfileAttempt) {
      if (stalePids.has(pid) || !isPidAlive(pid)) {
        stalePids.add(pid);
        continue;
      }

      const expectedSignature =
        identity.recordedSignature ?? identity.signature ?? pidfileRecordIdentity(record, version, pid).signature;
      if (typeof expectedSignature !== 'string') {
        hasUnverifiablePidfile = true;
        continue;
      }
      if (isUnverifiedSignature(expectedSignature)) {
        // Tracked without an identity (#1393). `c8run stop` SIGKILLs every
        // pidfile PID it is handed, so never delegate a live marker-only PID:
        // the direct stop path signals it with SIGTERM only.
        hasUnverifiablePidfile = true;
        continue;
      }

      if (!checkedSignatures.has(pid)) {
        checkedSignatures.set(pid, processStartSignature(pid));
      }
      const currentSignature = checkedSignatures.get(pid);
      if (currentSignature === null) {
        if (isPidAlive(pid)) {
          hasUnverifiablePidfile = true;
        } else {
          stalePids.add(pid);
        }
      } else if (currentSignature !== expectedSignature) {
        stalePids.add(pid);
      }
    }
  }

  for (const pid of stalePids) {
    for (const entry of entriesByPid.get(pid) ?? []) {
      retireStalePidfileEntry(entry);
    }
    pidfileAttempt.delete(pid);
    previousSignatures.delete(pid);
  }

  return hasUnverifiablePidfile;
}

function getPidRecordPath(cacheDir) {
  return join(cacheDir, PID_RECORD_FILE);
}

/** @returns {PidfileSurvivor[]} */
function sanitizePidfileSurvivors(survivors) {
  if (!Array.isArray(survivors)) {
    return [];
  }

  const seen = new Set();
  const clean = [];
  for (const survivor of survivors) {
    if (!survivor || typeof survivor !== 'object' || Array.isArray(survivor)) {
      continue;
    }
    const { version, pid, signature } = survivor;
    if (
      typeof version !== 'string' ||
      !version ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      (signature !== null && signature !== undefined && (typeof signature !== 'string' || !signature))
    ) {
      continue;
    }
    try {
      validateVersionSpec(version);
    } catch {
      continue;
    }

    const key = `${version}\0${pid}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    clean.push({
      version,
      pid,
      signature: typeof signature === 'string' ? signature : null,
      signalable:
        survivor.signalable === true && (!platformSupportsProcessSignature() || typeof signature === 'string'),
    });
  }
  return clean;
}

/**
 * Read the durable running-cluster PID record (see PID_RECORD_FILE). Returns
 * `{ version, port?, active?, pids, ... }` or null when absent/unparseable,
 * or when it only keeps the port of the latest start: it neither marks the
 * cluster active nor tracks a process. This record lives at the cache root,
 * so it survives a running version's install dir being
 * replaced or deleted — the case that otherwise orphans the process (#560).
 */
/** @returns {RunningClusterRecord | null} */
export function readRunningClusterRecord(cacheDir) {
  const state = readClusterState(cacheDir);
  return state && (state.active || state.pids.length > 0 || state.pidfileSurvivors.length > 0) ? state : null;
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Fold the marker files of older releases into the record once, then delete
 * them. A marker proves no process ownership, so it only adds its flag and
 * port to a record that exists, or to an active cluster whose version it names.
 */
function migrateLegacyMarkers(cacheDir) {
  const [activeFile, versionFile, portFile] = LEGACY_MARKER_FILES.map((name) => join(cacheDir, name));
  const markerFiles = [activeFile, versionFile, portFile];
  const leftoverFile = join(cacheDir, LEGACY_LEFTOVER_FILE);
  if (!markerFiles.some((file) => existsSync(file))) {
    try {
      rmSync(leftoverFile, { force: true });
    } catch {
      // Best effort: a locked leftover file is harmless and retried later.
    }
    return;
  }
  try {
    // Markers a previous migration already folded in but could not delete
    // (e.g. a locked file) must never be imported again: they would resurrect
    // `active` on a record a failed start or partial stop has since cleared.
    // A marker an older release writes afresh has another identity, so it is
    // still migrated.
    const identity = legacyMarkersIdentity(markerFiles);
    if (!legacyMarkersAlreadyMigrated(cacheDir, identity)) {
      if (hasConflictingLegacyMarker(cacheDir)) {
        // The marker and the record name different versions: which one runs
        // is ambiguous. Leave both untouched (no PID is reattributed);
        // purge refuses while the conflict remains.
        return;
      }
      const state = parseClusterState(cacheDir);
      const active = existsSync(activeFile);
      const markerVersion = readLegacyMarker(versionFile);
      const rawPort = readLegacyMarker(portFile);
      const markerPort = /^\d+$/.test(rawPort) ? Number(rawPort) : undefined;
      // A record that owns no cluster (only the last port) yields to a marker
      // naming another version; a record that owns one never does (see above).
      const markerWins = Boolean(markerVersion && !recordOwnsCluster(state));
      // An invalid version makes the record unreadable, the same as no record.
      const version = markerWins ? markerVersion : (state?.version ?? markerVersion);
      // Remember these exact files as migrated BEFORE folding them in, so the
      // migration is all-or-nothing: if the note cannot be written, nothing
      // has changed and the markers are retried later. Writing the record
      // first would leave imported markers without a note, and a later read
      // would re-import them over a record a failed start or partial stop
      // has since cleared — resurrecting `active`.
      writeFileSync(leftoverFile, identity);
      if (version && (state || active)) {
        try {
          // Atomic (temp file + rename): on failure the old record stays.
          writeRunningClusterRecord(cacheDir, {
            ...state,
            version,
            port: markerWins ? (markerPort ?? state?.port) : (state?.port ?? markerPort),
            active: state?.active || active,
          });
        } catch (error) {
          // Roll back: the markers were not folded in, so they must stay
          // unmigrated and be retried on a later read.
          rmSync(leftoverFile, { force: true });
          throw error;
        }
      }
    }
    for (const file of markerFiles) rmSync(file, { force: true });
    rmSync(leftoverFile, { force: true });
  } catch {
    // Best effort: an unwritable cache dir keeps the old files for a later read.
  }
}

function legacyMarkersIdentity(files) {
  return JSON.stringify(
    files.map((file) => {
      if (!existsSync(file)) return null;
      const { ino, size, mtimeMs, birthtimeMs } = statSync(file);
      return [ino, size, mtimeMs, birthtimeMs];
    }),
  );
}

function legacyMarkersAlreadyMigrated(
  cacheDir,
  identity = legacyMarkersIdentity(LEGACY_MARKER_FILES.map((name) => join(cacheDir, name))),
) {
  const leftoverFile = join(cacheDir, LEGACY_LEFTOVER_FILE);
  try {
    return existsSync(leftoverFile) && readFileSync(leftoverFile, 'utf-8') === identity;
  } catch {
    // Unreadable bookkeeping: treat the markers as unmigrated, so the
    // version-conflict check still runs (fail closed).
    return false;
  }
}

/** @param {RunningClusterRecord | null} state */
function recordOwnsCluster(state) {
  return Boolean(state && (state.active || state.pids.length > 0 || state.pidfileSurvivors.length > 0));
}

function readLegacyMarker(file) {
  return existsSync(file) ? readFileSync(file, 'utf-8').trim() : '';
}

/**
 * True when an unmigrated legacy version marker names a different version
 * than a record that owns a cluster (active, or tracking processes), so the
 * running version cannot be determined. `cluster stop` clears the record.
 */
export function hasConflictingLegacyMarker(cacheDir) {
  try {
    // Markers already folded in (but left behind, e.g. locked) are not state.
    if (legacyMarkersAlreadyMigrated(cacheDir)) return false;
    const markerVersion = readLegacyMarker(join(cacheDir, LEGACY_MARKER_FILES[1]));
    const state = parseClusterState(cacheDir);
    return Boolean(markerVersion && state && recordOwnsCluster(state) && markerVersion !== state.version);
  } catch {
    // An unmigrated marker that cannot be read may name another version:
    // fail closed whenever the record owns a cluster.
    try {
      return recordOwnsCluster(parseClusterState(cacheDir));
    } catch {
      return true;
    }
  }
}

/** @returns {RunningClusterRecord | null} */
function readClusterState(cacheDir) {
  migrateLegacyMarkers(cacheDir);
  return parseClusterState(cacheDir);
}

/** @returns {RunningClusterRecord | null} */
function parseClusterState(cacheDir) {
  const filePath = getPidRecordPath(cacheDir);
  if (!existsSync(filePath)) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const version = typeof parsed.version === 'string' && parsed.version ? parsed.version : null;
  const pids = Array.isArray(parsed.pids) ? parsed.pids.filter((pid) => Number.isInteger(pid) && pid > 0) : [];
  const signatures =
    parsed.signatures && typeof parsed.signatures === 'object' && !Array.isArray(parsed.signatures)
      ? Object.fromEntries(
          Object.entries(parsed.signatures).filter(
            ([pid, sig]) => Number.isInteger(Number(pid)) && typeof sig === 'string' && sig,
          ),
        )
      : {};
  // Reject any record that lacks a non-empty version attribution. A record
  // with no version but stray PIDs (e.g. a malformed/hand-edited cluster.pids)
  // would otherwise let liveRecordedPids()/reapClusterProcesses() treat those
  // PIDs as cluster-owned and signal them with no version to attribute them to
  // — a path to killing an unrelated live process during `cluster stop` (#560).
  if (!version) {
    return null;
  }
  // Reject a record whose version fails the same path-traversal guard applied
  // to CLI-supplied versions. `version` is later interpolated into join() paths
  // by getC8RunBinaryPath during `cluster stop`, so a malformed record such as
  // `foo/../../tmp` could otherwise bypass validateVersionSpec and make stop
  // inspect/execute a binary outside the cache root (#560). Treat an invalid
  // record as unusable rather than trusting on-disk state.
  try {
    validateVersionSpec(version);
  } catch {
    return null;
  }
  const pidfileSurvivors = sanitizePidfileSurvivors(parsed.pidfileSurvivors);
  return {
    version,
    pids,
    signatures,
    pidfileSurvivors,
    ...(isValidPort(parsed.port) ? { port: parsed.port } : {}),
    ...(parsed.active === true ? { active: true } : {}),
    ...(parsed.startupFailed === true ? { startupFailed: true } : {}),
  };
}

/** Persist the durable running-cluster PID record. */
/**
 * @param {string} cacheDir
 * @param {RunningClusterRecordUpdate} record
 */
export function writeRunningClusterRecord(
  cacheDir,
  { version, port, active, pids, signatures, pidfileSurvivors, startupFailed },
) {
  mkdirSync(cacheDir, { recursive: true });
  const cleanPids = Array.isArray(pids) ? [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))] : [];
  const cleanSignatures = {};
  if (signatures && typeof signatures === 'object' && !Array.isArray(signatures)) {
    for (const pid of cleanPids) {
      const sig = signatures[pid];
      if (typeof sig === 'string' && sig) {
        cleanSignatures[pid] = sig;
      }
    }
  }
  const cleanPidfileSurvivors = sanitizePidfileSurvivors(pidfileSurvivors);
  // `cluster.pids` is the ONLY recovery handle once an install dir disappears,
  // so the write must be crash-safe: serialise to a sibling temp file and
  // atomically rename it into place. An interruption then leaves either the
  // previous valid record or the new one — never a truncated/unparseable file
  // that would make status/stop lose the orphan PID (#560).
  const finalPath = getPidRecordPath(cacheDir);
  const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({
    version: version ?? null,
    pids: cleanPids,
    signatures: cleanSignatures,
    pidfileSurvivors: cleanPidfileSurvivors,
    ...(isValidPort(port) ? { port } : {}),
    ...(active === true ? { active: true } : {}),
    ...(startupFailed === true ? { startupFailed: true } : {}),
  });
  try {
    writeFileSync(tmpPath, payload);
    renameSync(tmpPath, finalPath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath);
    } catch {
      // best effort — nothing more we can do about a leftover temp file
    }
    throw error;
  }
}

function pidfileSurvivorIsLive(survivor) {
  if (!survivor.signature && platformSupportsProcessSignature()) {
    // Keep an unverified survivor visible so stop/purge cannot claim success,
    // but never signal it: a pidfile without a captured identity may be stale.
    return isPidAlive(survivor.pid);
  }
  return recordedPidStatus(survivor.pid, survivor.signature) !== 'stale';
}

function livePidfileSurvivors(record) {
  return (record?.pidfileSurvivors ?? []).filter(pidfileSurvivorIsLive);
}

// c8ctl signals only processes its start record proves it owns; anything else
// is left to the user with the platform's own kill command.
function manualKillCommand(pids) {
  return osPlatform() === 'win32'
    ? `taskkill ${pids.map((pid) => `/PID ${pid}`).join(' ')} /F`
    : `kill ${pids.join(' ')}`;
}

// A pidfile whose PID was reused by an unrelated process blocks start and stop
// fail-closed; name the files to remove once the user has checked the PID.
function stalePidfileHint(cacheDir, pids) {
  const isListed = (pid) => !pids || pids.includes(pid);
  const files = collectPidfileEntries(cacheDir)
    .filter((entry) => isListed(entry.pid) && isPidAlive(entry.pid))
    .map((entry) => `${entry.path} (PID ${entry.pid})`);
  const record = readRunningClusterRecord(cacheDir);
  if (liveUnverifiedPidfileSurvivors(cacheDir).some(isListed) && !record?.pids.some(isPidAlive)) {
    files.push(getPidRecordPath(cacheDir));
  }
  const unique = [...new Set(files)];
  return unique.length > 0 ? ` If a PID no longer belongs to Camunda, delete: ${unique.join(', ')}.` : '';
}

function liveUnverifiedPidfileSurvivors(cacheDir) {
  return livePidfileSurvivors(readRunningClusterRecord(cacheDir))
    .filter((survivor) => !survivor.signalable)
    .map((survivor) => survivor.pid);
}

function recordedClusterPidSignatures(record) {
  const signatures = new Map();
  for (const pid of record.pids) {
    signatures.set(pidfileIdentityKey(record.version, pid), {
      version: record.version,
      pid,
      signature: record.signatures?.[pid],
    });
  }
  for (const survivor of record.pidfileSurvivors ?? []) {
    const key = pidfileIdentityKey(survivor.version, survivor.pid);
    if (survivor.signalable && !signatures.has(key)) {
      signatures.set(key, survivor);
    }
  }
  return signatures;
}

function pidfileIdentity(record, version, pid, signature = processStartSignature(pid)) {
  const { signature: recordedSignature, recordedOwnership } = pidfileRecordIdentity(record, version, pid);
  return { signature, recordedSignature, recordedOwnership };
}

function pidfileRecordIdentity(record, version, pid) {
  if (record?.version === version && record.pids.includes(pid)) {
    const signature = record.signatures?.[pid] ?? null;
    return {
      signature,
      recordedOwnership: !platformSupportsProcessSignature() || typeof signature === 'string',
    };
  }

  const survivors = record?.pidfileSurvivors ?? [];
  const survivor =
    survivors.find((entry) => entry.version === version && entry.pid === pid && entry.signalable) ??
    survivors.find((entry) => entry.version === version && entry.pid === pid);
  if (!survivor) {
    return { signature: null, recordedOwnership: false };
  }

  const signature = survivor.signature ?? null;
  return {
    signature,
    recordedOwnership:
      survivor.signalable === true && (!platformSupportsProcessSignature() || typeof signature === 'string'),
  };
}

function pidfileValidationSignatures(record) {
  const signatures = new Map();
  if (!record) {
    return signatures;
  }
  for (const pid of record.pids) {
    signatures.set(pidfileIdentityKey(record.version, pid), record.signatures?.[pid]);
  }
  for (const survivor of record?.pidfileSurvivors ?? []) {
    const key = pidfileIdentityKey(survivor.version, survivor.pid);
    if (survivor.signature && typeof signatures.get(key) !== 'string') {
      signatures.set(key, survivor.signature);
    }
  }
  return signatures;
}

function nonSignalablePidfileSurvivorSignatures(record) {
  if (!platformSupportsProcessSignature()) {
    return new Map();
  }

  const signatures = new Map();
  for (const survivor of record?.pidfileSurvivors ?? []) {
    const key = pidfileIdentityKey(survivor.version, survivor.pid);
    if (
      !survivor.signalable &&
      !pidfileRecordIdentity(record, survivor.version, survivor.pid).recordedOwnership &&
      !signatures.has(key)
    ) {
      signatures.set(key, survivor.signature ?? null);
    }
  }
  return signatures;
}

function mergePidfileSurvivors(record, discoveredSurvivors) {
  const priorSurvivors = record?.pidfileSurvivors ?? [];
  const merged = priorSurvivors.filter(pidfileSurvivorIsLive);
  const seen = new Set(merged.map((survivor) => `${survivor.version}\0${survivor.pid}`));
  const recordedPids = new Set(record?.pids ?? []);

  for (const survivor of sanitizePidfileSurvivors(discoveredSurvivors)) {
    const key = pidfileIdentityKey(survivor.version, survivor.pid);
    if (seen.has(key)) {
      continue;
    }
    if (record?.version === survivor.version && recordedPids.has(survivor.pid)) {
      if (!record?.signatures?.[survivor.pid] && platformSupportsProcessSignature()) {
        seen.add(key);
        merged.push({ ...survivor, signature: null, signalable: false });
      }
      continue;
    }
    seen.add(key);
    merged.push(survivor);
  }
  return merged;
}

/** Remove the durable running-cluster PID record if present. */
export function clearRunningClusterRecord(cacheDir) {
  const filePath = getPidRecordPath(cacheDir);
  if (existsSync(filePath)) {
    rmSync(filePath);
  }
}

/**
 * Retire the durable record when it no longer tracks any LIVE process. A stale
 * record left by a crash, a forced kill, or an already-stopped cluster keeps
 * dead PIDs in `cluster.pids`; on a platform where signature capture is
 * unavailable the liveness-only fallback would later mistake a reused PID for
 * this cluster — blocking a start and risking an unrelated process during stop
 * (#560). Safe to call from any cleanup / no-running path: a no-op when the
 * record is absent or still has at least one live recorded PID.
 */
export function clearStaleRunningClusterRecord(cacheDir) {
  const record = readRunningClusterRecord(cacheDir);
  if (record) {
    livePidfileEntries(cacheDir, {
      knownSignatures: pidfileValidationSignatures(record),
      retireStale: true,
    });
  }
  if (record && liveRecordedPids(cacheDir).length === 0 && livePidfileSurvivors(record).length === 0) {
    // The active flag outlives the processes until start or stop clears it.
    retireRecordedProcesses(cacheDir, { keepActive: true });
  }
}

/**
 * Drop the tracked processes from the record but keep the port of the latest
 * start (and, with `keepActive`, the active flag), which can outlive them.
 */
function retireRecordedProcesses(cacheDir, { keepActive = false } = {}) {
  const state = readClusterState(cacheDir);
  const active = keepActive && state?.active === true;
  if (state && (state.port || active)) {
    writeRunningClusterRecord(cacheDir, { version: state.version, port: state.port, active });
  } else {
    clearRunningClusterRecord(cacheDir);
  }
}

/**
 * The still-live PIDs from the durable running-cluster record. A PID whose
 * current signature cannot be read (e.g. a PowerShell/CIM query timing out on
 * a loaded Windows host) is kept as unknown: still visible, never signalled.
 * `signatureOf` is injectable so tests need not depend on that query.
 */
export function liveRecordedPids(cacheDir, { signatureOf = processStartSignature } = {}) {
  const record = readRunningClusterRecord(cacheDir);
  if (!record) {
    return [];
  }
  const livePids = new Set();
  for (const { pid, signature } of recordedClusterPidSignatures(record).values()) {
    if (recordedPidStatus(pid, signature, signatureOf) !== 'stale') {
      livePids.add(pid);
    }
  }
  return [...livePids];
}

/**
 * Block the calling thread for `ms` without spinning. `recordRunningClusterPids`
 * is synchronous (its fingerprint source is `execFileSync` anyway), so its
 * retry backoff has to be synchronous too.
 */
function sleepSync(ms) {
  if (ms > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}

/**
 * Fingerprint a PID, retrying while the PID is still alive. `signatureOf` returns
 * null both for "the process is gone" and for "the platform query failed or timed
 * out" (a loaded Windows runner can exceed the PowerShell/CIM budget). Only the
 * second case is transient, and the two are told apart by liveness: a dead PID is
 * final, a live PID whose query came back empty is retried with backoff. A
 * signature is still only ever persisted when it was actually captured, so the
 * retry cannot widen the PID-reuse exposure — it only stops a started process
 * from being left out of the stop record because of one slow query.
 */
function captureSignature(pid, { signatureOf, attempts, retryDelayMs }) {
  for (let attempt = 1; ; attempt += 1) {
    const sig = signatureOf(pid);
    if (sig || attempt >= attempts || !isPidAlive(pid)) {
      return sig;
    }
    sleepSync(retryDelayMs * 2 ** (attempt - 1));
  }
}

/**
 * Snapshot the live c8run PIDs for the just-started version into the durable
 * cache-root record, so the cluster stays trackable (status/stop) even if its
 * install dir is later replaced or removed (#560). Each PID is fingerprinted
 * with a start signature so a later stop/status can tell the recorded process
 * apart from an unrelated one that reused its PID.
 * A transient fingerprint failure on a live PID is retried
 * (`signatureAttempts`, exponential backoff from `signatureRetryDelayMs`)
 * rather than silently dropping the PID.
 */
/**
 * @param {{ cacheDir: string, version: string }} config
 * @param {{ signatureOf?: (pid: number) => string | null, skipEmpty?: boolean, startupFailed?: boolean, port?: number, active?: boolean, signatureAttempts?: number, signatureRetryDelayMs?: number }} [options]
 */
export function recordRunningClusterPids(
  config,
  {
    signatureOf = processStartSignature,
    skipEmpty = false,
    startupFailed = false,
    port,
    active = false,
    signatureAttempts = 3,
    signatureRetryDelayMs = 250,
  } = {},
) {
  const canFingerprint = platformSupportsProcessSignature();
  const pids = [];
  const signatures = {};
  for (const pid of collectPidfilePids(config.cacheDir, { version: config.version })) {
    if (canFingerprint) {
      // Capture identity with a SINGLE combined liveness+fingerprint operation.
      // processStartSignature runs one `ps`/PowerShell query that already
      // returns null for a dead PID, so — unlike a separate isPidAlive()
      // pre-check followed by a later signature capture — there is no window in
      // which the liveness probe and the fingerprint could observe two
      // different processes and record a reused PID's identity as c8run's
      // (#560). A null result means the PID is not a live, fingerprintable
      // process, so it is omitted: persisting it without a signature would let
      // a later reuse of the number fall back to numeric liveness and let the
      // reap path signal an unrelated process.
      //
      // A null can also be a transient query failure/timeout on a live process;
      // captureSignature() retries those, because a PID dropped here is never
      // signalled by stop and would be left behind as an orphan.
      // A host that cannot start `ps` (macOS sandbox, #1393) can never
      // succeed with the default query, so skip its retries and backoff.
      const queryUnavailable = signatureOf === processStartSignature && processSignatureQueryUnavailable();
      const sig = captureSignature(pid, {
        signatureOf,
        attempts: queryUnavailable ? 1 : signatureAttempts,
        retryDelayMs: signatureRetryDelayMs,
      });
      if (sig) {
        signatures[pid] = sig;
        pids.push(pid);
      } else if (processSignatureQueryUnavailable() && isPidAlive(pid)) {
        // This host cannot run `ps` (macOS sandbox, #1393): track the live
        // PID, marked as deliberately unsigned so it is never mistaken for a
        // verified one, rather than stranding the cluster.
        signatures[pid] = UNVERIFIED_SIGNATURE;
        pids.push(pid);
      } else if (isPidAlive(pid)) {
        getLogger().warn(
          `Could not fingerprint running cluster process ${pid}; it will not be tracked for "c8ctl cluster stop" and may need to be stopped manually.`,
        );
      }
    } else if (isPidAlive(pid)) {
      // This platform can't fingerprint any process, so no recorded PID can
      // carry a signature; keep the live PID so the cluster stays trackable
      // (the reuse guard degrades to a liveness-only check everywhere).
      pids.push(pid);
    }
  }
  if (skipEmpty && pids.length === 0) return 0;
  writeRunningClusterRecord(config.cacheDir, {
    version: config.version,
    port,
    active,
    pids,
    signatures,
    startupFailed,
  });
  return pids.length;
}

/**
 * True when an instance started from the given version is still running,
 * either via a live `.process` pidfile in its install dir or via the durable
 * PID record attributing a live process to that version.
 */
export function isVersionInstanceRunning(cacheDir, version, { signatureOf = processStartSignature } = {}) {
  const record = readRunningClusterRecord(cacheDir);
  const knownSignatures = record ? pidfileValidationSignatures(record) : new Map();
  if (livePidfileEntries(cacheDir, { version, knownSignatures }).length > 0) {
    return true;
  }
  return Boolean(
    record &&
      ((record.version === version &&
        record.pids.some((pid) => recordedPidStatus(pid, record.signatures?.[pid], signatureOf) !== 'stale')) ||
        livePidfileSurvivors(record).some((survivor) => survivor.version === version)),
  );
}

/**
 * Send SIGTERM to a PID, wait up to `graceMs` for it to exit, then SIGKILL.
 * Returns true once the process is confirmed gone.
 */
/**
 * @param {number} pid
 * @param {{ signature?: string | null, graceMs?: number, pollMs?: number }} [options]
 */
async function terminatePid(pid, { signature, graceMs = 5000, pollMs = 200 } = {}) {
  // Revalidate the recorded identity before EVERY signal, not just numeric
  // liveness. If the original process exits and its PID is reused (e.g. during
  // the SIGTERM grace window), the captured start signature no longer matches
  // and we must NOT escalate to an unrelated process (#560). recordedPidIsLive
  // degrades to a liveness-only check when no signature was captured.
  if (!recordedPidIsLive(pid, signature)) {
    return false;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already exited or not permitted — fall through to the liveness check.
  }
  const deadline = Date.now() + graceMs;
  // Poll for exit with a CHEAP liveness probe (signal 0 — no subprocess). A
  // process' start signature is immutable while it lives, so re-running the
  // external `ps`/PowerShell signature query on every 200 ms poll would spawn
  // dozens of subprocesses (each with a multi-second timeout) and make stop
  // block far beyond graceMs on a slow host. We still revalidate the recorded
  // IDENTITY (signature) immediately before the SIGKILL escalation below, so a
  // PID reused during the grace window can never be signalled as if it were the
  // tracked process (#560).
  while (isPidAlive(pid) && Date.now() < deadline) {
    await sleep(pollMs);
  }
  // SIGKILL needs a verified identity: an unsigned marker only proves the
  // number is alive, which a replacement process during the grace window
  // would also satisfy. Such a PID stays recorded and the stop is incomplete.
  if (!isUnverifiedSignature(signature) && recordedPidIsLive(pid, signature)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Best effort — nothing more we can do.
    }
    await sleep(pollMs);
  }
  // Only a dead PID or a confirmed signature mismatch proves the original
  // process is gone; a failed identity query must remain incomplete.
  return recordedPidStatus(pid, signature) === 'stale';
}

/**
 * Terminate any cluster processes still alive under `cacheDir` — those named
 * by the durable PID record, each of which is validated against its recorded
 * start signature before we signal it. This is the stop backstop for the
 * orphan case (#560), where `c8run stop` cannot reach a process whose install
 * dir / pidfiles were removed. We deliberately do NOT scan raw `.process`
 * pidfiles here: they carry no start-signature, span every cached version, and
 * a stale pidfile whose numeric PID was reused would make us SIGTERM/SIGKILL an
 * unrelated process. Raw pidfiles remain c8run's own responsibility. Never
 * targets this process (or its parent). Returns the count actually terminated.
 */
export async function reapClusterProcesses(cacheDir) {
  const record = readRunningClusterRecord(cacheDir);
  const targets = new Map();
  if (record) {
    for (const { pid, signature } of recordedClusterPidSignatures(record).values()) {
      if (recordedPidIsLive(pid, signature) && !targets.has(pid)) {
        targets.set(pid, signature);
      }
    }
  }
  // Guard against ever signalling the c8ctl process itself (or its parent) —
  // a cluster's Java process is never c8ctl, and tests stand in with own PIDs.
  targets.delete(process.pid);
  if (typeof process.ppid === 'number') {
    targets.delete(process.ppid);
  }

  let reaped = 0;
  for (const [pid, signature] of targets) {
    // Carry the recorded start signature into termination so each signal is
    // gated on the ORIGINAL identity, not bare numeric liveness (#560).
    if (await terminatePid(pid, { signature })) {
      reaped += 1;
    }
  }
  return reaped;
}

/** Live recorded PIDs tracked without an identity: c8ctl never signals them. */
function unverifiedMarkerPids(cacheDir, pids, { includeUnsigned = false } = {}) {
  const record = readRunningClusterRecord(cacheDir);
  if (!record) return [];
  // When ps cannot run, a legacy PID recorded without any signature is just as
  // unverifiable as a marker-only one, so it gets the same inspect-first
  // guidance instead of a retry that cannot succeed in this shell.
  const unverified = new Set(
    [...record.pids.map((pid) => ({ pid, signature: record.signatures?.[pid] })), ...(record.pidfileSurvivors ?? [])]
      .filter(({ signature }) => isUnverifiedSignature(signature) || (includeUnsigned && !signature))
      .map(({ pid }) => pid),
  );
  return pids.filter((pid) => unverified.has(pid));
}

/** The platform command that shows a PID's command line and start time. */
function manualInspectCommand(pids) {
  return osPlatform() === 'win32'
    ? `tasklist ${pids.map((pid) => `/FI "PID eq ${pid}"`).join(' ')} /V`
    : `ps -o pid=,lstart=,command= -p ${pids.join(',')}`;
}

export function hasRunningClusterPidfiles(cacheDir) {
  if (!existsSync(cacheDir)) {
    return false;
  }

  const record = readRunningClusterRecord(cacheDir);
  const knownSignatures = record ? pidfileValidationSignatures(record) : new Map();

  // Primary signal: c8run's own .process pidfiles inside the install dirs.
  if (livePidfileEntries(cacheDir, { knownSignatures }).length > 0) {
    return true;
  }

  // Fallback: the durable cache-root PID record. This still resolves after a
  // running version's install dir (and with it the .process pidfiles) has been
  // replaced or deleted, which would otherwise make c8ctl report the live
  // cluster as stopped and leave its process orphaned (#560).
  return liveRecordedPids(cacheDir).length > 0 || livePidfileSurvivors(record).length > 0;
}

export function hasLivePidfileProcesses(cacheDir, version, previousSignatures) {
  const currentPids = new Set(collectPidfilePids(cacheDir, { version }));

  for (const pid of previousSignatures.keys()) {
    if (!isPidAlive(pid)) {
      continue;
    }

    const previousSignature = previousSignatures.get(pid);
    if (!previousSignature || isUnverifiedSignature(previousSignature)) {
      return true;
    }

    const currentSignature = processStartSignature(pid);
    if (currentSignature === null || currentSignature === previousSignature) {
      return true;
    }
  }

  return [...currentPids].some((pid) => !previousSignatures.has(pid) && isPidAlive(pid));
}

function findPidfileSurvivors(attempts, cacheDir) {
  const candidates = [];
  const latestRecord = readRunningClusterRecord(cacheDir);
  const knownSignatures = latestRecord ? pidfileValidationSignatures(latestRecord) : new Map();
  for (const { version, processes } of attempts) {
    for (const [pid, identity] of processes) {
      const signature = identity.recordedSignature ?? identity.signature;
      const key = pidfileIdentityKey(version, pid);
      if (typeof signature === 'string' && typeof knownSignatures.get(key) !== 'string') {
        knownSignatures.set(key, signature);
      }
    }
  }
  const currentVersions = existsSync(cacheDir)
    ? readdirSync(cacheDir, { withFileTypes: true })
        .filter((entry) => isDirEntry(cacheDir, entry) && entry.name.startsWith('c8run-'))
        .map((entry) => entry.name.slice('c8run-'.length))
    : [];
  const currentPidfileKeys = new Set();
  const currentSignatures = new Map();
  for (const version of currentVersions) {
    for (const { pid } of livePidfileEntries(cacheDir, {
      version,
      knownSignatures,
      retireStale: true,
    })) {
      if (!isPidAlive(pid)) {
        continue;
      }

      const key = pidfileIdentityKey(version, pid);
      if (!currentSignatures.has(key)) {
        currentSignatures.set(key, processStartSignature(pid));
      }
      const signature = currentSignatures.get(key);
      const recordedIdentity = pidfileRecordIdentity(latestRecord, version, pid);
      const recordedSignature = recordedIdentity.signature;
      const recordedOwnership =
        recordedIdentity.recordedOwnership &&
        (!platformSupportsProcessSignature() ||
          Boolean(recordedSignature && (!signature || signature === recordedSignature)));
      candidates.push({
        version,
        pid,
        identity: {
          signature,
          recordedSignature,
          recordedOwnership,
        },
      });
      currentPidfileKeys.add(key);
    }
  }

  for (const { version, processes } of attempts) {
    for (const [pid, identity] of processes) {
      if (!currentPidfileKeys.has(pidfileIdentityKey(version, pid))) {
        candidates.push({ version, pid, identity });
      }
    }
  }

  const survivors = new Map();
  for (const { version, pid, identity } of candidates) {
    if (!isPidAlive(pid)) {
      continue;
    }

    const key = pidfileIdentityKey(version, pid);
    const currentSignature = currentPidfileKeys.has(key) ? currentSignatures.get(key) : processStartSignature(pid);
    if (
      identity.recordedSignature &&
      !isUnverifiedSignature(identity.recordedSignature) &&
      currentSignature &&
      currentSignature !== identity.recordedSignature
    ) {
      continue;
    }
    if (
      identity.signature &&
      !isUnverifiedSignature(identity.signature) &&
      currentSignature &&
      currentSignature !== identity.signature
    ) {
      continue;
    }

    // A pidfile-captured signature identifies a process but does not prove
    // cluster ownership. Only a previously trusted record makes it signalable.
    const signalable =
      identity.recordedOwnership && (!platformSupportsProcessSignature() || Boolean(identity.recordedSignature));
    const survivor = {
      version,
      pid,
      signature: identity.recordedSignature ?? identity.signature ?? currentSignature ?? null,
      signalable,
    };
    const previous = survivors.get(key);
    if (!previous || (signalable && !previous.signalable)) {
      survivors.set(key, survivor);
    }
  }
  return [...survivors.values()];
}

async function waitForPidfileProcessesExit(
  cacheDir,
  version,
  previousSignatures,
  { timeoutMs = 60_000, intervalMs = 250 } = {},
) {
  if (!hasLivePidfileProcesses(cacheDir, version, previousSignatures)) {
    return true;
  }

  const deadline = Date.now() + timeoutMs;
  // Keep the polling cheap; only fingerprint PIDs that remain live at timeout.
  while (
    [...new Set([...previousSignatures.keys(), ...collectPidfilePids(cacheDir, { version })])].some((pid) =>
      isPidAlive(pid),
    )
  ) {
    if (Date.now() >= deadline) {
      return !hasLivePidfileProcesses(cacheDir, version, previousSignatures);
    }
    await sleep(intervalMs);
  }
  return true;
}

// `c8run stop` only signals the cluster processes; Java can keep running for a
// while as it shuts down. Wait for them to exit so a follow-up purge does not
// mistake a shutting-down cluster for a live one. The timeout is a safety net.
/**
 * @param {string} cacheDir
 * @param {{ timeoutMs?: number, intervalMs?: number }} [options]
 */
export async function waitForClusterExit(cacheDir, { timeoutMs = 60_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (hasRunningClusterPidfiles(cacheDir)) {
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
  return true;
}

// Read-only preview of the version `stopC8Run` would return (and `stop --purge`
// would purge), assuming the stop succeeds, but changing nothing on disk.
// Mirrors stopC8Run's attribution: every live process it would stop — c8run
// pidfile processes and the durable record's live PIDs/recovery survivors —
// contributes its version, and a purge target exists only when they all agree.
// Returns null when no single version can be determined (#927).
export function previewStopTarget(cacheDir) {
  const record = readRunningClusterRecord(cacheDir);
  const signatures = record ? pidfileValidationSignatures(record) : new Map();
  const installed = existsSync(cacheDir)
    ? readdirSync(cacheDir, { withFileTypes: true })
        .filter((e) => isDirEntry(cacheDir, e) && e.name.startsWith('c8run-'))
        .map((e) => e.name.slice('c8run-'.length))
    : [];
  const versions = new Set(
    installed.filter((version) => livePidfileEntries(cacheDir, { version, knownSignatures: signatures }).length > 0),
  );
  if (record) {
    for (const { version, pid, signature } of recordedClusterPidSignatures(record).values()) {
      // Same rule as stopC8Run (liveRecordedPids): a live recorded PID whose
      // start signature is unavailable is unverified, not stopped — stop keeps
      // treating it as running, so it still attributes its version.
      if (version && recordedPidStatus(pid, signature) !== 'stale') {
        versions.add(version);
      }
    }
    for (const survivor of livePidfileSurvivors(record)) {
      if (survivor.version) versions.add(survivor.version);
    }
  }
  if (versions.size === 0) {
    // Stale active record: a real stop returns the record's version.
    return record?.active ? record.version : null;
  }
  return versions.size === 1 ? versions.values().next().value : null;
}

/**
 * @param {{ cacheDir: string, version: string }} config
 * @param {boolean} [debug]
 * @param {{ timeoutMs?: number, purge?: boolean }} [options]
 */
export async function stopC8Run(config, debug = false, { timeoutMs = 60_000, purge = false } = {}) {
  const logger = getLogger();
  const { cacheDir } = config;
  const record = readRunningClusterRecord(cacheDir);
  const pidfileSignatures = pidfileValidationSignatures(record);

  livePidfileEntries(cacheDir, {
    knownSignatures: pidfileSignatures,
    retireStale: true,
  });

  const active = record?.active === true;
  const clusterAppearsRunning = hasRunningClusterPidfiles(cacheDir);

  if (!active && !clusterAppearsRunning) {
    // Nothing live to stop. Drop any stale record left by a crash/kill so its
    // dead PIDs cannot later be mistaken for this cluster (#560); its stale
    // pidfiles were retired above. No process is serving, so the port is
    // stale too, otherwise a later status would keep advertising the old
    // custom port for a stopped cluster.
    clearRunningClusterRecord(cacheDir);
    logger.warn('No cluster is currently running.');
    return;
  }

  if (active && !clusterAppearsRunning) {
    // Stale active record left behind (e.g. crash or forced kill). Clean up and
    // return early — there is nothing to stop.
    logger.warn('Cluster marker file found, but no running cluster processes detected. Cleaning up stale marker.');
    clearRunningClusterRecord(cacheDir);
    return record.version;
  }

  if (!active) {
    logger.warn('Cluster marker file is missing, but running cluster processes were detected. Proceeding with stop.');
  }

  const { versionsToTry, attempts } = ownedProcesses(cacheDir, record, pidfileSignatures, config.version);
  logger.info('Stopping Camunda 8 local cluster...');

  // Versions of every process alive before shutdown (snapshot taken before c8run stops anything), unverified ones included,
  // so one that exits during the stop still blocks an automatic purge when
  // several installations were involved. Attribution only: signalling still
  // uses stopCandidates/reaping, which never touch unverified processes.
  const involvedVersions = versionsInvolvedInStop(cacheDir, attempts);

  const c8run = await runC8RunStops(versionsToTry, attempts, {
    cacheDir,
    record,
    pidfileSignatures,
    debug,
    timeoutMs,
    purge,
  });

  // Reap any cluster processes still alive after the c8run stop attempt(s).
  // In the orphan case (#560) the version's install dir — and with it the
  // .process pidfiles c8run's own stop relies on — was replaced or removed
  // while the process kept running, so `c8run stop` cannot see it. The durable
  // cache-root PID record lets us find and terminate the process directly.
  const stopCandidates = [...pidfileStopCandidates(attempts), ...liveRecordedIdentities(cacheDir)];
  const reaped = await reapClusterProcesses(cacheDir);
  if (reaped > 0) {
    logger.warn(
      `Terminated ${reaped} orphaned cluster process${reaped === 1 ? '' : 'es'} that c8run no longer tracked.`,
    );
  }

  const pidfileSurvivors = findPidfileSurvivors(attempts, cacheDir);
  const persistedRecord = recordPidfileSurvivors(cacheDir, pidfileSurvivors, pidfileSignatures);
  const { remainingPids, unverifiedPidfilePids } = clearRecord(cacheDir, pidfileSurvivors);

  throwIfStopIncomplete({
    cacheDir,
    record,
    persistedRecord,
    purge,
    attempted: c8run.attempted,
    stopped: c8run.stoppedVersion !== null || reaped > 0,
    lastError: c8run.lastError,
    remainingPids,
    unverifiedPidfilePids,
    pidfileSurvivors,
    involvedVersions,
  });

  logger.info('Cluster stopped.');
  return stoppedPurgeVersion(c8run.stoppedVersion, stopCandidates, involvedVersions);
}

/**
 * Add the live pidfile processes of a version to `processes`, keeping the
 * identity captured the first time a PID was seen.
 */
function captureLivePidfiles({ cacheDir, record, pidfileSignatures, version, processes = new Map() }) {
  for (const { pid } of livePidfileEntries(cacheDir, {
    version,
    knownSignatures: pidfileSignatures,
  })) {
    if (processes.has(pid)) {
      continue;
    }
    const identity = pidfileIdentity(record, version, pid);
    if (identity.signature || isPidAlive(pid)) {
      processes.set(pid, identity);
    }
  }
  return processes;
}

/**
 * The versions whose live pidfiles c8run stop should be tried for, in order,
 * and the identity of each live pidfile process, captured once per version.
 */
function ownedProcesses(cacheDir, record, pidfileSignatures, requestedVersion) {
  const installedVersions = existsSync(cacheDir)
    ? readdirSync(cacheDir, { withFileTypes: true })
        .filter((entry) => isDirEntry(cacheDir, entry) && entry.name.startsWith('c8run-'))
        .map((entry) => entry.name.slice('c8run-'.length))
        .sort()
    : [];
  const livePidfileVersions = installedVersions.filter(
    (version) =>
      livePidfileEntries(cacheDir, {
        version,
        knownSignatures: pidfileSignatures,
      }).length > 0,
  );

  // Prefer the requested version, then the durable record. If neither
  // identifies the live process, use the version whose pidfile does.
  const versionsToTry = [...new Set([requestedVersion, record?.version, ...livePidfileVersions])].filter(
    (version) => version && livePidfileVersions.includes(version),
  );

  const attempts = livePidfileVersions.map((version) => ({
    version,
    processes: captureLivePidfiles({
      cacheDir,
      record,
      pidfileSignatures,
      version,
    }),
  }));
  return { versionsToTry, attempts };
}

/**
 * Run `c8run stop` for each version in turn until one stops its processes.
 * Every attempt extends that version's identity map with pidfiles that
 * appeared since, so survivors can be checked against what c8run was given.
 */
/**
 * @param {string[]} versionsToTry
 * @param {Array<{ version: string, processes: Map<number, { signature?: string | null, recordedSignature?: string | null }> }>} attempts
 * @param {{ cacheDir: string, record: RunningClusterRecord | null, pidfileSignatures: Map<string, string>, debug?: boolean, timeoutMs?: number, purge?: boolean }} options
 */
async function runC8RunStops(
  versionsToTry,
  attempts,
  { cacheDir, record, pidfileSignatures, debug, timeoutMs, purge },
) {
  const nonSignalableSurvivorSignatures = record ? nonSignalablePidfileSurvivorSignatures(record) : new Map();
  const attemptsByVersion = new Map(attempts.map(({ version, processes }) => [version, processes]));
  let attempted = 0;
  let lastError;

  for (const version of versionsToTry) {
    // A pidfile can become stale between version discovery and execution. Keep
    // the process identity so an unrelated process that reused its PID cannot
    // make an idle c8run stop look successful.
    const pidfileAttempt = captureLivePidfiles({
      cacheDir,
      record,
      pidfileSignatures,
      version,
      processes: attemptsByVersion.get(version),
    });
    const previousSignatures = new Map();
    for (const [pid, identity] of pidfileAttempt) {
      if (isPidAlive(pid)) {
        previousSignatures.set(pid, identity.recordedSignature ?? identity.signature);
      }
    }
    if (previousSignatures.size === 0) {
      continue;
    }
    let binaryPath;
    try {
      binaryPath = getC8RunBinaryPath({ cacheDir, version });
    } catch {
      continue;
    }

    // c8run stop consumes every pidfile for a version, so do not pass it a
    // non-signalable survivor whose saved process identity cannot be checked.
    if (
      hasUnverifiablePidfileSurvivor(cacheDir, version, nonSignalableSurvivorSignatures) ||
      revalidatePidfileAttempt(cacheDir, version, pidfileAttempt, previousSignatures, record) ||
      previousSignatures.size === 0 ||
      livePidfileEntries(cacheDir, {
        version,
        knownSignatures: pidfileSignatures,
        retireStale: true,
      }).length === 0
    ) {
      continue;
    }

    attempted += 1;

    const {
      code: exitCode,
      signal: exitSignal,
      stdout,
      stderr,
    } = await runC8RunStop(binaryPath, debug).catch((error) => {
      lastError = error instanceof Error ? error : new Error(String(error));
      return { code: -1, signal: null, stdout: '', stderr: '' };
    });

    if (exitCode === 0 || (exitCode === null && !exitSignal)) {
      if (
        await waitForPidfileProcessesExit(cacheDir, version, previousSignatures, {
          timeoutMs,
        })
      ) {
        return { attempted, stoppedVersion: version, lastError };
      }
      const candidatePids = new Set([...previousSignatures.keys(), ...collectPidfilePids(cacheDir, { version })]);
      for (const pid of candidatePids) {
        if (!isPidAlive(pid) || pidfileAttempt.has(pid)) {
          continue;
        }
        pidfileAttempt.set(pid, pidfileIdentity(record, version, pid));
      }

      const purgeHint = purge ? ` Once they exit, run: c8ctl cluster purge ${record?.version || version}.` : '';
      lastError = new Error(
        `Stop command reported success, but c8run ${version} processes are still running.${purgeHint}`,
      );
    } else if (exitCode === null && exitSignal) {
      lastError = new Error(`Stop command terminated by signal ${exitSignal}`);
    } else if (exitCode !== -1) {
      const output = [stdout, stderr].filter(Boolean).join('\n');
      lastError = new Error(`Stop command failed with code ${exitCode}${output ? `:\n${output}` : ''}`);
    }
  }
  return { attempted, stoppedVersion: null, lastError };
}

/** Spawn `c8run stop`, echoing its output with --debug and keeping up to 64 KB per stream. */
function runC8RunStop(binaryPath, debug) {
  const MAX_BUFFER = 64 * 1024;
  return new Promise((resolve, reject) => {
    const proc = spawn(binaryPath, ['stop'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: dirname(binaryPath),
    });
    const collect = (stream, echo) => {
      const chunks = [];
      let length = 0;
      stream?.on('data', (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
        if (debug) {
          echo.write(text);
        }
        if (length < MAX_BUFFER) {
          chunks.push(text);
          length += text.length;
        }
      });
      return chunks;
    };
    const stdoutChunks = collect(proc.stdout, process.stdout);
    const stderrChunks = collect(proc.stderr, process.stderr);

    proc.on('close', (code, signal) =>
      resolve({
        code,
        signal,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
      }),
    );
    proc.on('error', reject);
  });
}

/** Pidfile processes c8run stop was given; a mismatched signature proves a reused PID. */
function pidfileStopCandidates(attempts) {
  const candidates = [];
  for (const { version, processes } of attempts) {
    for (const [pid, identity] of processes) {
      if (identity.recordedSignature && identity.signature && identity.recordedSignature !== identity.signature) {
        continue;
      }
      candidates.push({
        version,
        pid,
        signature: identity.recordedSignature ?? identity.signature ?? null,
      });
    }
  }
  return candidates;
}

/** The recorded process identities that are still live before reaping. */
function liveRecordedIdentities(cacheDir) {
  const record = readRunningClusterRecord(cacheDir);
  return record
    ? [...recordedClusterPidSignatures(record).values()].filter(({ pid, signature }) =>
        recordedPidIsLive(pid, signature),
      )
    : [];
}

/**
 * Every version with a process that was alive (verified or not) before the
 * stop: pidfile processes, recorded PIDs and recovery survivors.
 */
function versionsInvolvedInStop(cacheDir, attempts) {
  const versions = new Set(attempts.filter(({ processes }) => processes.size > 0).map(({ version }) => version));
  const record = readRunningClusterRecord(cacheDir);
  if (record) {
    // Top-level record PIDs first, then each recovery survivor once; skip the
    // (on Windows, slow) identity lookup for a version already involved.
    for (const pid of record.pids) {
      if (
        record.version &&
        !versions.has(record.version) &&
        recordedPidStatus(pid, record.signatures?.[pid]) !== 'stale'
      ) {
        versions.add(record.version);
      }
    }
    for (const survivor of record.pidfileSurvivors ?? []) {
      if (survivor.version && !versions.has(survivor.version) && pidfileSurvivorIsLive(survivor)) {
        versions.add(survivor.version);
      }
    }
  }
  return versions;
}

/** Add live pidfile survivors to the record so a later stop can retry them. */
function recordPidfileSurvivors(cacheDir, pidfileSurvivors, pidfileSignatures) {
  const latestRecord = readRunningClusterRecord(cacheDir);
  const recoveredPidfileSurvivors = mergePidfileSurvivors(latestRecord, pidfileSurvivors);
  const version = latestRecord?.version ?? recoveredPidfileSurvivors[0]?.version;
  if (version) {
    // Rewriting without the active flag clears it: a stopped cluster is no
    // longer active, even while survivors keep the record.
    writeRunningClusterRecord(cacheDir, {
      version,
      port: readClusterState(cacheDir)?.port,
      pids: latestRecord?.pids ?? [],
      signatures: latestRecord?.signatures ?? {},
      pidfileSurvivors: recoveredPidfileSurvivors,
      startupFailed: latestRecord?.startupFailed,
    });
  }
  const persistedRecord = readRunningClusterRecord(cacheDir);
  livePidfileEntries(cacheDir, {
    knownSignatures: persistedRecord ? pidfileValidationSignatures(persistedRecord) : pidfileSignatures,
    retireStale: true,
  });
  return persistedRecord;
}

/**
 * Drop the record once nothing it tracks is alive. Keep it while any tracked
 * process or unverified pidfile survivor may still be alive so a later stop
 * can retry.
 */
function clearRecord(cacheDir, pidfileSurvivors) {
  const logger = getLogger();
  const remainingPids = liveRecordedPids(cacheDir);
  const unverifiedPidfilePids = liveUnverifiedPidfileSurvivors(cacheDir);
  if (remainingPids.length === 0 && unverifiedPidfilePids.length === 0) {
    retireRecordedProcesses(cacheDir);
  } else if (remainingPids.length > 0) {
    logger.warn(
      'Some recorded cluster processes could not be confirmed stopped; keeping the durable ' +
        'PID record so "c8ctl cluster stop" can retry.',
    );
  } else {
    logger.warn(
      'Some live c8run pidfile processes have no c8ctl start record; keeping their ' +
        'version-attributed recovery record without signalling them.',
    );
  }

  // The recorded port describes the cluster that was just stopped. Only drop it
  // once NOTHING still tracks a live process — neither the durable PID record
  // nor c8run's own `.process` pidfiles. `remainingPids` alone misses a process
  // tracked only by a pidfile (e.g. one the durable record never captured, or
  // whose record was already cleared), so gating on it would delete the port
  // while that survivor still serves — and a later `cluster status` would
  // advertise the default port for a custom-port cluster.
  if (pidfileSurvivors.length === 0 && !hasRunningClusterPidfiles(cacheDir)) {
    clearRunningClusterRecord(cacheDir);
  }
  return { remainingPids, unverifiedPidfilePids };
}

/** Remove the per-attempt "Once they exit, run: c8ctl cluster purge <v>." advice. */
function stripPurgeAdvice(message) {
  return message.replace(/ Once they exit, run: c8ctl cluster purge \S+\.$/, '');
}

function throwIfStopIncomplete({
  cacheDir,
  record,
  persistedRecord,
  purge,
  attempted,
  stopped,
  lastError,
  remainingPids,
  unverifiedPidfilePids,
  pidfileSurvivors,
  involvedVersions = new Set(),
}) {
  const nothingLeft = remainingPids.length === 0 && unverifiedPidfilePids.length === 0;
  if (attempted === 0 && !stopped) {
    // ...but only when there is nothing left to reap. If a recorded process is
    // still alive (e.g. reaping hit EPERM), the incomplete-stop diagnostic
    // below carries the actionable PID/retry guidance and must win over this
    // generic "no binary" message even though the install dir is gone (#560).
    if (nothingLeft) {
      throw new Error('Could not find an installed c8run binary to execute stop.');
    }
  } else if (!stopped && lastError && nothingLeft) {
    // Drop per-attempt purge advice: it names the saved record's version, which
    // may not be the installation c8run actually stopped.
    if (lastError instanceof Error) lastError.message = stripPurgeAdvice(lastError.message);
    throw lastError;
  }

  // The per-attempt error may carry its own purge advice; the final message
  // below gives the only purge advice, so drop it here to never name a
  // version that the survivors do not prove.
  const lastErrorMessage = lastError instanceof Error ? ` ${stripPurgeAdvice(lastError.message)}` : '';
  // Recommend purging a version only when every survivor belongs to one
  // installation; with several, purging the first one found could delete the
  // wrong installation's data, so ask the user to pick.
  const purgeHint = () => {
    if (!purge) return '';
    // Every version involved in the stop counts, not only the survivors': a
    // stop that touched several installations has no unique purge target.
    const versions = new Set([
      ...involvedVersions,
      ...livePidfileSurvivors(persistedRecord).map((survivor) => survivor.version),
    ]);
    // The top-level version counts only while one of its own recorded PIDs
    // survived AND still matches that record's identity; a surviving PID
    // number alone may be another version's process reusing it.
    const ownRecord = persistedRecord ?? record;
    if (
      ownRecord?.version &&
      ownRecord.pids?.some(
        (pid) => remainingPids.includes(pid) && recordedPidStatus(pid, ownRecord.signatures?.[pid]) !== 'stale',
      )
    ) {
      versions.add(ownRecord.version);
    }
    if (versions.size === 1) return ` Once they exit, run: c8ctl cluster purge ${[...versions][0]}.`;
    if (versions.size > 1) {
      return ` Processes from several installations survived (${[...versions].join(', ')}); once they exit, confirm which installation to remove and run: c8ctl cluster purge <version>.`;
    }
    return '';
  };
  const plural = (count, one, many) => (count === 1 ? one : many);
  const pidfileProcesses = (pids) => `${pids.length} c8run pidfile ${plural(pids.length, 'process', 'processes')}`;
  const pidList = (pids) => `${plural(pids.length, 'PID', 'PIDs')}: ${pids.join(', ')}`;
  // When ps cannot run here, a retry from this same shell cannot verify the
  // saved signatures either, so point the user at a normal terminal.
  const psUnavailable = processSignatureQueryUnavailable();
  const retryStop = psUnavailable
    ? 'ps cannot run in this shell (sandboxed?), so retry from a normal terminal with "c8ctl cluster stop"'
    : 'retry with "c8ctl cluster stop"';
  const RetryStop = retryStop.charAt(0).toUpperCase() + retryStop.slice(1);

  // A partial stop is still a FAILED stop: if any recorded PID is confirmed
  // alive after reaping, the cluster may still hold its ports, so a fresh start
  // would collide. Surface it as an error (the record was retained above) so
  // the CLI exits non-zero and the user retries, rather than reporting success
  // while an orphan lingers (#560).
  // Every other group that survived, so the unverified-identity error below
  // does not hide them or their own recovery step.
  // Pidfile-only survivors (no start record proves ownership) are never
  // signalled by a retry, so every incomplete-stop message names their PIDs
  // and the manual recovery step.
  const pidfileOnlySurvivors = (exclude) => {
    const pidfileOnly = unverifiedPidfilePids.filter((pid) => !exclude.includes(pid));
    if (pidfileOnly.length === 0) return '';
    return ` Also still running: ${pidfileProcesses(pidfileOnly)} with no c8ctl start record proving ownership (${pidList(pidfileOnly)}); verify and stop them manually: ${manualKillCommand(pidfileOnly)}.${stalePidfileHint(cacheDir, pidfileOnly)}`;
  };
  const otherSurvivors = (unverified) => {
    const verified = remainingPids.filter((pid) => !unverified.includes(pid));
    let text = '';
    if (verified.length > 0) {
      text += ` Also still running: ${verified.length} recorded cluster ${plural(verified.length, 'process', 'processes')} (${pidList(verified)}); ${retryStop}.`;
    }
    return text + pidfileOnlySurvivors(unverified);
  };
  if (remainingPids.length > 0) {
    const unverified = unverifiedMarkerPids(cacheDir, remainingPids, { includeUnsigned: psUnavailable });
    if (unverified.length > 0) {
      throw new Error(
        `Stop incomplete: ${unverified.length} recorded cluster ${plural(unverified.length, 'process was', 'processes were')} ` +
          `not signalled because ${plural(unverified.length, 'its', 'their')} identity could not be verified on this host ` +
          `(${pidList(unverified)}). c8ctl never signals a process it cannot verify as its own. Check that ` +
          `${plural(unverified.length, 'it is', 'they are')} Camunda (${manualInspectCommand(unverified)}) and, if so, ` +
          `stop ${plural(unverified.length, 'it', 'them')} manually: ${manualKillCommand(unverified)}. If this shell is ` +
          'sandboxed (ps cannot run here), run the check from a normal terminal.' +
          otherSurvivors(unverified) +
          `${lastErrorMessage}${purgeHint()}`,
      );
    }
    const remainingPidfilePids = [
      ...new Set(
        livePidfileSurvivors(persistedRecord)
          .filter(
            (survivor) =>
              !(persistedRecord?.version === survivor.version && persistedRecord.pids.includes(survivor.pid)) &&
              remainingPids.includes(survivor.pid),
          )
          .map((survivor) => survivor.pid),
      ),
    ];
    if (remainingPidfilePids.length === remainingPids.length) {
      throw new Error(
        `Stop incomplete: ${pidfileProcesses(remainingPidfilePids)} still running (${pidList(remainingPidfilePids)}). ` +
          `The durable PID record was kept — ${retryStop}.${pidfileOnlySurvivors(remainingPids)}${lastErrorMessage}${purgeHint()}`,
      );
    }
    throw new Error(
      `Stop incomplete: ${remainingPids.length} recorded cluster process${
        remainingPids.length === 1 ? '' : 'es'
      } could not be confirmed stopped (PID${remainingPids.length === 1 ? '' : 's'}: ${remainingPids.join(', ')}). ` +
        `The durable PID record was kept — ${retryStop}.${pidfileOnlySurvivors(remainingPids)}`,
    );
  }
  if (unverifiedPidfilePids.length > 0) {
    throw new Error(
      `Stop incomplete: ${pidfileProcesses(unverifiedPidfilePids)} could not be safely reaped because no c8ctl start record proves cluster ownership (${pidList(unverifiedPidfilePids)}). ` +
        `The version-attributed recovery record was kept; verify and stop them manually: ${manualKillCommand(unverifiedPidfilePids)}.${stalePidfileHint(cacheDir, unverifiedPidfilePids)}${lastErrorMessage}${purgeHint()}`,
    );
  }
  if (pidfileSurvivors.length > 0) {
    const survivorPids = pidfileSurvivors.map(({ pid }) => pid);
    throw new Error(
      `Stop incomplete: ${pidfileProcesses(survivorPids)} still running (${pidList(survivorPids)}). ` +
        `${RetryStop}.${lastErrorMessage}`,
    );
  }
}

/**
 * A durable record can retain a stale top-level version while its live
 * pidfile survivors belong to other installs. Only return a purge target
 * when every stopped process identity points to the same version.
 */
function stoppedPurgeVersion(stoppedVersion, stopCandidates, involvedVersions = new Set()) {
  const stoppedVersions = new Set([...(stoppedVersion ? [stoppedVersion] : []), ...involvedVersions]);
  for (const candidate of stopCandidates) {
    if (recordedPidStatus(candidate.pid, candidate.signature) === 'stale') {
      stoppedVersions.add(candidate.version);
    }
  }
  return stoppedVersions.size === 1 ? stoppedVersions.values().next().value : null;
}

// ---------------------------------------------------------------------------
// Secrets passthrough (#314)
//
// c8run itself owns secret storage, validation, and locking (`c8run secrets
// set|list|path|delete|import`). c8ctl adds no store and sees no values —
// it only locates the right c8run binary and forwards the call to it.
// ---------------------------------------------------------------------------

/**
 * `--yes` / `-y` are c8ctl GLOBAL flags, so the host consumes them (it sets
 * `ctx.yes`) and strips them from a passthrough command's args. c8run's own
 * `secrets delete` has a `--yes` flag that skips its confirmation prompt, so
 * restore it when the user asked for it. Physical tenant removal/reset also
 * require confirmation. Skip physical tenant selectors when locating a secrets verb, and never
 * append confirmation to a verb that does not accept it. Never mutates `tail`.
 */
export function withForwardedYes(tail, ctx, command = 'secrets') {
  const versionEnd = tail[0]?.startsWith('--c8-version=') ? 1 : tail[0] === '--c8-version' ? 2 : 0;
  const positions = forwardedPositionals(tail, versionEnd, command === 'secrets');
  const verbs = command === 'secrets' ? ['delete'] : ['remove', 'rm', 'reset'];
  if (ctx?.yes !== true || !verbs.includes(tail[positions[0]])) return tail;
  // Everything after a `--` terminator is literal for c8run, so the flag goes
  // immediately before it, and a `--yes` that only appears after it does not count.
  const terminator = tail.indexOf('--');
  const options = terminator < 0 ? tail : tail.slice(0, terminator);
  if (options.includes('--yes') || options.includes('-y')) return tail;
  return terminator < 0 ? [...tail, '--yes'] : [...tail.slice(0, terminator), '--yes', ...tail.slice(terminator)];
}

/**
 * Split a `cluster secrets` argv tail into an optional pinned c8run version
 * and the passthrough arguments that go to `c8run secrets` unchanged.
 *
 * Only strips --c8-version (in either "--c8-version value" or
 * "--c8-version=value" form, matching how the rest of c8ctl accepts string
 * flags) when it is the very first token, so any later occurrence reaches
 * c8run untouched. There is deliberately no verb allowlist here — c8ctl
 * does not validate or enumerate c8run's own verbs, so an older, newer, or
 * unreleased c8run's verb set (including one c8ctl has never heard of) is
 * still forwarded and its own error surfaces as-is.
 */
/**
 * @param {string[]} tail
 * @param {string} [command]
 */
export function parseSecretsArgs(tail, command = 'secrets') {
  /** @type {string | null} */
  let version = null;
  let passthrough = tail;

  const first = passthrough[0];
  const isC8VersionFlag = first === '--c8-version' || (typeof first === 'string' && first.startsWith('--c8-version='));
  if (isC8VersionFlag) {
    if (first.startsWith('--c8-version=')) {
      version = first.slice('--c8-version='.length);
      passthrough = passthrough.slice(1);
    } else {
      version = passthrough[1];
      passthrough = passthrough.slice(2);
    }
    if (!version || version.startsWith('-')) {
      throw new Error(`Missing value for --c8-version. Example: c8ctl cluster ${command} --c8-version 8.10 list`);
    }
  }

  if (passthrough.length === 0) {
    throw new Error(
      `usage: c8ctl cluster ${command} [--c8-version <version>] <${command === 'secrets' ? 'set|list|path|delete|import|...' : 'add|list|remove|reset|path|help|...'}>`,
    );
  }

  return { version, passthrough };
}

/**
 * Resolve paths in a secrets passthrough call against the caller's cwd, not
 * c8run's. c8run always runs with its cwd set to its own binary directory
 * (see startC8Run below), so a relative `import <file>` or
 * C8RUN_SECRETS_DIR would otherwise resolve against the wrong directory and
 * silently miss the file the user meant.
 *
 * Only touches an `import` positional and the local store environment paths; every other
 * verb and flag passes through untouched. "-" (stdin) and already-absolute
 * paths are left alone. Never mutates the passthrough array or env object
 * it receives.
 */
/**
 * @param {string[]} passthrough
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function resolveSecretsPaths(passthrough, { cwd = process.cwd(), env = process.env } = {}) {
  let resolvedPassthrough = passthrough;
  const positions = forwardedPositionals(passthrough, 0, true);
  const [verbIndex, fileIndex] = positions;
  if (
    passthrough[verbIndex] === 'import' &&
    passthrough[fileIndex] &&
    passthrough[fileIndex] !== '-' &&
    !isAbsolute(passthrough[fileIndex])
  ) {
    resolvedPassthrough = [...passthrough];
    resolvedPassthrough[fileIndex] = resolve(cwd, passthrough[fileIndex]);
  }

  return { passthrough: resolvedPassthrough, env: resolveLocalStoreEnv(env, cwd) };
}

function forwardedPositionals(args, start, tenantScoped) {
  const positions = [];
  for (let i = start; i < args.length; i++) {
    if (args[i] === '--') break;
    if (tenantScoped && args[i] === '--physical-tenant') {
      i++;
      continue;
    }
    if (tenantScoped && args[i].startsWith('--physical-tenant=')) continue;
    // Unknown options belong to c8run. Do not guess which tokens they consume.
    positions.push(i);
  }
  return positions;
}

// Tells c8run which command prefix to print in its hints ("c8ctl cluster physical-tenants list"
// instead of "c8run physical-tenants list"); c8run builds without support ignore it.
const C8RUN_CLI_NAME = 'c8ctl cluster';

function resolveLocalStoreEnv(env, cwd) {
  let resolvedEnv = env;
  for (const name of ['C8RUN_SECRETS_DIR', 'C8RUN_TENANTS_FILE']) {
    if (env[name] && !isAbsolute(env[name])) {
      resolvedEnv = { ...resolvedEnv, [name]: resolve(cwd, env[name]) };
    }
  }
  return resolvedEnv;
}

/**
 * Build the environment handed to the c8run child process. c8run forwards its
 * environment to every Java process it launches, so an inherited SERVER_PORT
 * would also move the bundled Connectors runtime onto the Camunda port (a port
 * clash) — strip it and pass the port via --port instead.
 *
 * On Windows environment-variable names are case-insensitive, so the exclusion
 * must match case-insensitively there: an inherited `Server_Port` or
 * `server_port` is the same variable as `SERVER_PORT` and must be removed too.
 * Elsewhere names are case-sensitive, so only the exact `SERVER_PORT` is dropped
 * (a distinct lowercase `server_port` is a different variable and is left alone).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} [platform]
 * @returns {Record<string, string | undefined>}
 */
export function buildC8RunLaunchEnv(env, platform = osPlatform()) {
  if (platform === 'win32') {
    return Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'SERVER_PORT'));
  }
  const { SERVER_PORT: _ignoredServerPort, ...launchEnv } = env;
  return launchEnv;
}

/**
 * True when a cluster is currently running, returning its version. Requires
 * an active record plus a live pidfile — a stale record with no live
 * process must not misdirect a call at a version that is not actually
 * running.
 */
function runningClusterVersion(cacheDir) {
  const record = readRunningClusterRecord(cacheDir);
  return record?.active && hasRunningClusterPidfiles(cacheDir) ? record.version : null;
}

/**
 * Pick which installed c8run binary should handle a `secrets` passthrough
 * call. Order: an explicit --c8-version always wins; otherwise prefer the
 * version currently running (its store is the one actually in effect),
 * otherwise fall back to the highest locally installed version.
 *
 * Never triggers a download — fetching a multi-hundred-MB c8run archive to
 * run `secrets list` would be a surprising side effect. Returns null when
 * nothing is installed so the caller can point the user at `cluster install`.
 */
/**
 * @param {string} cacheDir
 * @param {{ explicit?: string, persist?: boolean }} [options]
 *   persist: false (dry-run) must not write the alias cache.
 */
export async function selectSecretsVersion(cacheDir, { explicit, persist = true } = {}) {
  if (explicit) {
    validateVersionSpec(explicit);
    return resolveVersion(explicit, { preferLocal: true, cacheDir, persist });
  }

  const running = runningClusterVersion(cacheDir);
  if (running) return running;

  const installed = getInstalledVersionsList(cacheDir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return installed.length > 0 ? installed[installed.length - 1] : null;
}

/**
 * Translate c8run's "unsupported operation" failure into an actionable hint
 * naming the resolved version, instead of leaving the user to guess why a
 * documented subcommand didn't work. Any other failure — a validation
 * error, a permission error, and so on — is c8run's own message, already
 * streamed to stderr as it was produced; this returns null so the caller
 * does not print anything extra.
 */
export function mapSecretsFailure(exitCode, stderrTail, version) {
  if (exitCode === 0) return null;
  if (!/unsupported operation:\s*secrets/i.test(stderrTail)) return null;

  return (
    `c8run ${version} does not support "secrets" yet.\n` +
    `Install a c8run build that includes it, e.g.: c8ctl cluster install ${version}\n` +
    'Until then, pass secrets as environment variables when starting instead:\n' +
    '  SECRET_MY_KEY=value c8ctl cluster start\n'
  );
}

/**
 * Forward a `cluster secrets` call to the resolved c8run binary's own
 * `secrets` subcommand, unchanged. stdin/stdout/stderr are inherited so the
 * no-echo prompt, --stdin, and `import -` all behave exactly as they would
 * calling c8run directly — c8ctl adds no validation and never sees a value.
 *
 * `spawnFn`, `cwd`, and `env` are injectable for testing; production calls
 * rely on their defaults (the real `spawn`, the current process's cwd and
 * environment).
 */
export async function runClusterSecrets(cacheDir, tail, options = {}) {
  return runClusterLocalCommand('secrets', cacheDir, tail, options);
}

/**
 * @param {string} command
 * @param {string} cacheDir
 * @param {string[]} tail
 * @param {{ explicitVersion?: string, spawnFn?: typeof spawn, cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 */
async function runClusterLocalCommand(
  command,
  cacheDir,
  tail,
  { explicitVersion, spawnFn = spawn, cwd = process.cwd(), env = process.env } = {},
) {
  const logger = getLogger();

  const version = await selectSecretsVersion(cacheDir, { explicit: explicitVersion });
  if (!version) {
    logger.error(
      `No c8run installed locally. Install one first: c8ctl cluster install ${command === 'secrets' ? 'alpha' : '8.10'}`,
    );
    process.exit(1);
    return;
  }

  let binaryPath;
  try {
    binaryPath = getC8RunBinaryPath({ cacheDir, version });
  } catch (error) {
    logger.error(`Failed to run ${command} command: ${errorMessage(error)}`);
    process.exit(1);
    return;
  }

  const { passthrough, env: resolvedEnv } =
    command === 'secrets'
      ? resolveSecretsPaths(tail, { cwd, env })
      : { passthrough: tail, env: resolveLocalStoreEnv(env, cwd) };

  const exitCode = await new Promise((resolvePromise, reject) => {
    const proc = spawnFn(binaryPath, [command, ...passthrough], {
      stdio: ['inherit', 'inherit', 'pipe'],
      cwd: dirname(binaryPath),
      env: { ...resolvedEnv, C8RUN_CLI_NAME },
    });

    let stderrTail = '';
    // Reformat only complete lines: a log record split across chunks would
    // otherwise miss the line-anchored formatter. An unterminated fragment is
    // held back only while it could still be the start of a log record, so a
    // newline-free prompt (e.g. "secrets set" asking for a value) shows at once.
    const writer = createC8RunStderrWriter((s) => process.stderr.write(s));
    proc.stderr?.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      writer.write(text);
      stderrTail = (stderrTail + text).slice(-4096);
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn c8run: ${err.message}`));
    });
    proc.on('close', (code) => {
      writer.flush();
      const hint =
        command === 'secrets'
          ? mapSecretsFailure(code ?? 1, stderrTail, version)
          : code !== 0 && /unsupported operation:\s*physical-tenants/i.test(stderrTail)
            ? physicalTenantsUnsupportedHint(version, '"physical-tenants"')
            : null;
      if (hint) {
        logger.error(hint);
      }
      resolvePromise(code ?? 1);
    });
  });

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/**
 * Endpoints of the local cluster. `--port` moves only c8run's main HTTP port;
 * gRPC (26500) and the management/health port (9600) stay fixed.
 */
export function clusterUrls(port = DEFAULT_HTTP_PORT) {
  return {
    operate: `http://localhost:${port}/operate`,
    tasklist: `http://localhost:${port}/tasklist`,
    zeebeGrpc: 'localhost:26500',
    zeebeRest: `http://localhost:${port}/v2/`,
    health: 'http://localhost:9600/actuator/health',
  };
}

/** HTTP port recorded by the latest start attempt, or the c8run default. */
export function readClusterPort(cacheDir) {
  return readClusterState(cacheDir)?.port ?? DEFAULT_HTTP_PORT;
}

export async function clusterStatus(cacheDir) {
  const logger = getLogger();
  const record = readRunningClusterRecord(cacheDir);
  const active = record?.active === true;
  // A live process may exist without (or despite) a marker — e.g. after its
  // install dir was replaced/removed, orphaning it (#560). Detect it so status
  // never reports "stopped" while a tracked cluster process is still alive.
  const processesRunning = hasRunningClusterPidfiles(cacheDir);
  // The port is persisted before c8run starts and may be the only surviving
  // endpoint record after an interrupted launch. Trust it whenever present;
  // readClusterPort falls back to the c8run default when it is absent or invalid.
  const CLUSTER_URLS = clusterUrls(readClusterPort(cacheDir));
  const version = record?.version ?? null;

  // Check live health endpoint regardless of marker
  let isHealthy = false;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);
    try {
      const response = await fetch(CLUSTER_URLS.health, { signal: controller.signal });
      if (response.ok) {
        const data = await response.json();
        isHealthy = isRecord(data) && data.status === 'UP';
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    // Health endpoint not reachable
  }

  // Only attribute a failure to survivors of that startup, never to unrelated
  // pidfiles or a shared health endpoint that happens to respond.
  const startupFailed = record?.startupFailed === true && liveRecordedPids(cacheDir).length > 0;
  // A missing marker alone does not explain why processes are still running.
  const untracked = !active && processesRunning;

  // Startup failure and missing-marker diagnostics take precedence over shared
  // health: a responding endpoint does not establish readiness of every tenant.
  let status;
  if (startupFailed) {
    status = 'running after failed startup';
  } else if (untracked) {
    status = 'running (untracked)';
  } else if (isHealthy) {
    status = 'running';
  } else if (active) {
    status = 'starting or unresponsive';
  } else {
    status = 'stopped';
  }

  const recovery = startupFailed
    ? 'Cluster processes are still running after a failed startup. Review the startup error or c8run logs; a responding shared health endpoint does not mean all tenants are ready. Run c8ctl cluster stop before retrying.'
    : untracked
      ? 'Cluster processes are still running without an active c8ctl marker. The startup outcome is unknown. Stop them with: c8ctl cluster stop'
      : undefined;

  if (globalThis.c8ctl?.getLogger().mode === 'json') {
    // Machine-readable status carries the same recovery guidance as text.
    logger.json({
      status,
      version,
      urls: isHealthy ? CLUSTER_URLS : undefined,
      recovery,
    });
    return;
  }

  if (!active && !isHealthy && !processesRunning) {
    printLine('Cluster status: stopped');
    printLine();
    printLine('  Start with: c8ctl cluster start');
    return;
  }

  printLine(`Cluster status: ${status}`);
  if (version) {
    printLine(`  Version:    ${version}`);
  }

  if (isHealthy) {
    printLine();
    printLine(`  - Operate:    ${CLUSTER_URLS.operate}`);
    printLine(`  - Tasklist:   ${CLUSTER_URLS.tasklist}`);
    printLine(`  - Zeebe GRPC: ${CLUSTER_URLS.zeebeGrpc}`);
    printLine(`  - Zeebe REST: ${CLUSTER_URLS.zeebeRest}`);
    printLine(`  - Health:     ${CLUSTER_URLS.health}`);
    printLine();
    printLine('  Default credentials: demo / demo');
  }

  if (recovery) {
    // Keep text and JSON diagnostics identical even when shared health is UP.
    printLine();
    printLine(`  ${recovery}`);
  } else if (!isHealthy) {
    printLine();
    printLine('  The cluster appears to have been started but is not yet responding.');
    printLine('  Run "c8ctl cluster status" again in a moment, or check the logs.');
  }
  printLine();
}

// ---------------------------------------------------------------------------
// List cached versions
// ---------------------------------------------------------------------------

export async function listInstalledVersions(cacheDir) {
  const logger = getLogger();

  const installedVersions = getInstalledVersionsList(cacheDir).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );

  const aliasEntries = await getVersionAliasEntries();

  if (globalThis.c8ctl?.getLogger().mode === 'json') {
    logger.json({
      installed: installedVersions,
      linked: Object.fromEntries(
        installedVersions
          .filter((v) => isLinkedInstall(cacheDir, v))
          .map((v) => [v, realpathOrSelf(join(cacheDir, `c8run-${v}`))]),
      ),
      aliases: Object.fromEntries(aliasEntries),
    });
    return;
  }

  if (installedVersions.length === 0) {
    printLine('No versions installed locally.');
    printLine();
    printLine('  Install one with: c8ctl cluster start [version]');
  } else {
    printLine('Installed versions:');
    for (const v of installedVersions) {
      const linked = isLinkedInstall(cacheDir, v);
      printLine(linked ? `  ${v}  (linked → ${realpathOrSelf(join(cacheDir, `c8run-${v}`))})` : `  ${v}`);
    }
  }

  printLine();
  printLine('Version aliases:');
  for (const [alias, resolved] of aliasEntries) {
    printLine(`  ${alias.padEnd(ALIAS_COLUMN_WIDTH)} → ${resolved}`);
  }
  printLine();
}

// ---------------------------------------------------------------------------
// List remote versions
// ---------------------------------------------------------------------------

export async function listRemoteVersions() {
  const logger = getLogger();

  let html;
  try {
    const response = await fetch(DOWNLOAD_BASE_URL);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    html = await response.text();
  } catch (error) {
    logger.error(
      `Failed to query the Camunda Download Center: ${redactText(String(error), { knownUrls: [DOWNLOAD_BASE_URL] })}`,
    );
    logger.info('Check your network connection and try again.', { essential: true });
    process.exit(1);
  }

  // Extract all versioned directories (minor versions like "8.8/" and alpha like "8.9.0-alpha5/")
  const versionMatches = [...html.matchAll(/href="([\d]+\.[\d]+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?)\/"/g)].map((m) => m[1]);

  if (versionMatches.length === 0) {
    logger.warn('No versions found on the remote server.');
    return;
  }

  const sorted = [...new Set(versionMatches)].sort((a, b) => {
    // Sort by major.minor, then full string with numeric comparison for patches/alphas
    const [aMaj, aMin] = a.split('.').map(Number);
    const [bMaj, bMin] = b.split('.').map(Number);
    return aMaj - bMaj || aMin - bMin || a.localeCompare(b, undefined, { numeric: true });
  });

  const aliasEntries = await getVersionAliasEntries();

  if (globalThis.c8ctl?.getLogger().mode === 'json') {
    logger.json({
      versions: sorted,
      aliases: Object.fromEntries(aliasEntries),
    });
    return;
  }

  printLine('Available versions on remote:');
  for (const v of sorted) {
    printLine(`  ${v}`);
  }

  printLine();
  printLine('Version aliases:');
  for (const [alias, resolved] of aliasEntries) {
    printLine(`  ${alias.padEnd(ALIAS_COLUMN_WIDTH)} → ${resolved}`);
  }
  printLine();
}

// ---------------------------------------------------------------------------
// Shared helpers for delete / purge
// ---------------------------------------------------------------------------

// Validate and resolve a version spec to the locally installed version name.
// Aliases (stable, alpha) are resolved preferring the local cache so that
// delete/purge operate on what is actually installed.
/**
 * @param {string} cacheDir
 * @param {string} versionSpec
 * @param {{ persist?: boolean }} [options]
 */
async function resolveVersionArg(cacheDir, versionSpec, { persist = true } = {}) {
  validateVersionSpec(versionSpec);
  return isVersionAlias(versionSpec)
    ? await resolveVersion(versionSpec, {
        preferLocal: true,
        cacheDir,
        persist,
        includeRecoverable: true,
      })
    : versionSpec;
}

/**
 * Resolve, once and without side effects, the installation a delete/purge
 * acts on (#927). `version` is resolved like the real command does; the
 * install is either `c8run-<version>` itself or, when that is missing, a
 * recoverable `.replaced-` backup left by an interrupted install, which
 * `sweepStaleInstallDirs` would move back into place. `identity` pins the
 * directory (device + inode survive the restoring rename), so the command can
 * refuse to act if the state changed after this plan was made.
 */
/**
 * @param {string} cacheDir
 * @param {string} versionSpec
 * @param {{ persist?: boolean }} [options]
 */
export async function planInstallTarget(cacheDir, versionSpec, { persist = true } = {}) {
  const version = await resolveVersionArg(cacheDir, versionSpec, { persist });
  const installDir = join(cacheDir, `c8run-${version}`);
  /** @type {'installed' | 'recoverable-backup' | null} */
  let source = null;
  /** @type {string | null} */
  let sourceDir = null;
  // lstat, not exists: a dangling link to a removed local build (#623) must
  // still be found so delete can remove it.
  if (existsSync(installDir) || isLinkedInstall(cacheDir, version)) {
    source = 'installed';
    sourceDir = installDir;
  } else {
    sourceDir = findRecoverableBackup(cacheDir, version);
    if (sourceDir) source = 'recoverable-backup';
  }
  return { version, installDir, source, sourceDir, identity: dirIdentity(sourceDir) };
}

function dirIdentity(dir) {
  if (!dir) return null;
  // A link (#623), healthy or dangling, is pinned by its own identity: swapping
  // it for its target directory must fail the plan, not delete the build.
  try {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink()) return `link:${lst.dev}:${lst.ino}`;
  } catch {
    return null;
  }
  try {
    const st = statSync(dir);
    return `${st.dev}:${st.ino}`;
  } catch {
    // A dangling link (#623) has no target; pin the link itself.
    try {
      const st = lstatSync(dir);
      return st.isSymbolicLink() ? `link:${st.dev}:${st.ino}` : null;
    } catch {
      return null;
    }
  }
}

/**
 * Bring the cache into the state the plan previewed, refusing — before any
 * destructive cleanup — when it changed (#927). A planned backup is restored
 * by this function itself, and only when the canonical dir is still absent
 * and the backup is still the planned one; on conflict nothing is moved or
 * deleted, so the backup and its data survive. Only after that are the other
 * stale dirs swept.
 */
export function applyPlan(cacheDir, plan) {
  if (plan.source === 'recoverable-backup') {
    if (existsSync(plan.installDir) || dirIdentity(plan.sourceDir) !== plan.identity) {
      throw new Error(
        `The installation for ${plan.version} changed on disk after it was resolved ` +
          `(expected recoverable-backup at ${plan.sourceDir}). Nothing was changed; run the command again.`,
      );
    }
    renameSync(plan.sourceDir, plan.installDir);
  }
  assertPlanCurrent(plan);
  sweepStaleInstallDirs(cacheDir);
  assertPlanCurrent(plan);
  plan.applied = true;
}

/** Throw unless `plan.installDir` is still exactly the installation the plan resolved. */
export function assertPlanCurrent(plan) {
  if (dirIdentity(plan.installDir) !== plan.identity) {
    throw new Error(
      `The installation for ${plan.version} changed on disk after it was resolved ` +
        `(expected ${plan.source ? `${plan.source} at ${plan.sourceDir}` : 'no installation'}). ` +
        'Nothing was changed; run the command again.',
    );
  }
}

// ---------------------------------------------------------------------------
// Delete cached version
// ---------------------------------------------------------------------------

export async function deleteVersion(cacheDir, versionSpec, plan) {
  // Plan without touching the cache, then restore backups and sweep only
  // once this version's lock is held, so a concurrent start is never changed.
  const target = plan ?? (await planInstallTarget(cacheDir, versionSpec));
  return withVersionLock(cacheDir, target.version, 'cluster delete', () => {
    if (!target.applied) applyPlan(cacheDir, target);
    return deleteVersionLocked(cacheDir, versionSpec, target);
  });
}

async function deleteVersionLocked(cacheDir, versionSpec, plan) {
  const logger = getLogger();

  if (!versionSpec) {
    logger.error('Please specify a version to delete. Example: c8ctl cluster delete 8.8');
    process.exit(1);
  }

  // Act on exactly the installation that was resolved (and previewed) once.
  assertPlanCurrent(plan);
  const resolvedVersion = plan.version;

  // Prevent deleting a currently running version
  if (runningClusterVersion(cacheDir) === resolvedVersion) {
    logger.error(`Version ${resolvedVersion} is currently running. Stop it first with: c8ctl cluster stop`);
    process.exit(1);
  }

  // The record and an old release's marker disagree on the running version.
  if (hasConflictingLegacyMarker(cacheDir)) {
    logger.error(
      'The cluster state names two different versions, so the running version is unknown. ' +
        'Run c8ctl cluster stop first.',
    );
    process.exit(1);
  }

  // Safety backstop: if processes are running but no record is active we
  // cannot confirm the version, so refuse rather than risk deleting a live install.
  if (!readRunningClusterRecord(cacheDir)?.active && hasRunningClusterPidfiles(cacheDir)) {
    logger.error(
      'A cluster appears to be running (processes detected) but the cluster marker is missing. ' +
        'Run c8ctl cluster stop first.',
    );
    process.exit(1);
  }

  const config = { cacheDir, version: resolvedVersion };

  // Guard on the install dir, not on the binary: the dir can survive
  // without its launcher (partial/corrupt install), and delete should
  // still remove what is left rather than report the version unremovable.
  if (!plan.identity) {
    logger.warn(`Version ${versionSpec} is not installed locally.`);
    return;
  }

  assertPlanCurrent(plan);
  purgeInstalledVersion({ ...config, unlinkLinked: true }, { reason: 'as requested' });
  // Retire a stale durable record with no live PIDs so its dead (possibly
  // reused) PIDs are not later mistaken for this cluster (#560).
  clearStaleRunningClusterRecord(cacheDir);
  logger.info(`Version ${versionSpec} has been deleted.`);
}

// ---------------------------------------------------------------------------
// Purge cluster data
// ---------------------------------------------------------------------------

export async function purgeClusterData(cacheDir, versionSpec, plan) {
  // Plan without touching the cache, then restore backups and sweep only
  // once this version's lock is held, so a concurrent start is never changed.
  const target = plan ?? (await planInstallTarget(cacheDir, versionSpec));
  return withVersionLock(cacheDir, target.version, 'cluster purge', () => {
    if (!target.applied) applyPlan(cacheDir, target);
    return purgeClusterDataLocked(cacheDir, target);
  });
}

async function purgeClusterDataLocked(cacheDir, plan) {
  const logger = getLogger();

  assertPlanCurrent(plan);
  const resolvedVersion = plan.version;

  // Prevent purging a currently running version
  if (runningClusterVersion(cacheDir) === resolvedVersion) {
    logger.error(
      `Version ${resolvedVersion} is currently running. ` +
        'Stop it first with: c8ctl cluster stop\n' +
        `Or stop and purge in one step: c8ctl cluster stop --purge`,
    );
    process.exit(1);
  }

  // The record and an old release's marker disagree on the running version.
  if (hasConflictingLegacyMarker(cacheDir)) {
    logger.error(
      'The cluster state names two different versions, so the running version is unknown. ' +
        'Run c8ctl cluster stop first.',
    );
    process.exit(1);
  }

  // Safety backstop: if processes are running but no record is active we
  // cannot confirm the version, so refuse rather than risk purging a live cluster.
  if (!readRunningClusterRecord(cacheDir)?.active && hasRunningClusterPidfiles(cacheDir)) {
    logger.error(
      'A cluster appears to be running (processes detected) but the cluster marker is missing. ' +
        'Run c8ctl cluster stop first.',
    );
    process.exit(1);
  }

  const installDir = plan.installDir;
  if (!plan.identity) {
    logger.error(`Version ${resolvedVersion} is not installed locally.`);
    process.exit(1);
  }
  assertPlanCurrent(plan);
  refuseIfLinked(cacheDir, resolvedVersion, 'purge runtime data of');

  // Not only beside the launcher that would run: an older build of a rolling
  // install, or an install that lost its launcher, can hold data too, and
  // `stable` refuses to replace an install while any of it is left.
  const deleted = [];
  for (const dataDir of findClusterDataDirs(installDir)) {
    rmSync(dataDir, { recursive: true });
    deleted.push(relative(installDir, dataDir));
  }

  if (deleted.length > 0) {
    logger.info(`Purged runtime data for ${resolvedVersion}:`);
    for (const d of deleted) {
      logger.info(`  deleted: ${d}`);
    }
  } else {
    logger.info(`No runtime data found for ${resolvedVersion} — nothing to delete.`);
  }
  // Retire a stale durable record with no live PIDs so its dead (possibly
  // reused) PIDs are not later mistaken for this cluster (#560).
  clearStaleRunningClusterRecord(cacheDir);
  logger.info(`Binary and installed files preserved. Start fresh with: c8ctl cluster start ${resolvedVersion}`);
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

const LOG_FILES = ['camunda.log', 'connectors.log'];

// Like `tail -f`: show the last lines of each file, then follow appends.
const FOLLOW_INITIAL_LINES = 10;
// Logs can be large, so the initial lines are found by scanning back in blocks.
const TAIL_BLOCK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;

function readRange(file, start, end) {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(end - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

/**
 * Byte offset at which the last `count` lines of `file` start. Scans back
 * from the end until enough newlines are found, so a single entry longer
 * than any fixed window is still shown in full. The offset is always at a
 * line start, so decoding from it never splits a UTF-8 character. Also
 * returns the identity of the scanned file, to detect a later replacement.
 */
/** @returns {{ offset: number, id: string | undefined }} */
function tailStart(file, count) {
  const fd = openSync(file, 'r');
  try {
    const stats = fstatSync(fd, { bigint: true });
    const id = fileIdentity(stats);
    const size = Number(stats.size);
    const buffer = Buffer.alloc(TAIL_BLOCK_BYTES);
    let newlines = 0;
    for (let end = size; end > 0; ) {
      const start = Math.max(0, end - buffer.length);
      const bytesRead = readSync(fd, buffer, 0, end - start, start);
      for (let i = bytesRead - 1; i >= 0; i--) {
        // A trailing newline ends the last line rather than starting a new one.
        if (buffer[i] !== NEWLINE || start + i === size - 1) continue;
        if (++newlines === count) return { offset: start + i + 1, id };
      }
      end = start;
    }
    return { offset: 0, id };
  } finally {
    closeSync(fd);
  }
}

/** @param {unknown} error */
const isMissingFile = (error) => hasErrorCode(error, 'ENOENT');

const fileIdentity = (stats) => `${stats.dev}:${stats.ino}`;

/**
 * Follow log files without `tail`, which Windows does not ship. Prints the
 * last lines of each file (with `==> file <==` headers when there are several,
 * as `tail` does), then polls for appended bytes until `signal` aborts.
 * A file that shrinks or is replaced (truncated or rotated) is re-read from the start.
 */
/**
 * @param {string[]} files
 * @param {{ signal?: AbortSignal, write?: (chunk: string) => boolean, intervalMs?: number }} [options]
 */
export async function followLogFiles(
  files,
  { signal, write = (chunk) => process.stdout.write(chunk), intervalMs = 500 } = {},
) {
  const multiple = files.length > 1;
  let current = null;
  const emit = (file, text) => {
    if (multiple && current !== file) {
      write(`${current === null ? '' : '\n'}==> ${file} <==\n`);
      current = file;
    }
    if (text) write(text);
  };

  // Reads whatever was appended since the last read. A file can vanish at
  // any point while it is rotated, so a missing file just yields nothing
  // and is picked up again on a later poll.
  const readAppended = (file, entry) => {
    try {
      const stats = statSync(file, { bigint: true });
      const size = Number(stats.size);
      const id = fileIdentity(stats);
      // A replaced file can be as large as the one it rotated out.
      const replaced = entry.id !== undefined && entry.id !== id;
      entry.id = id;
      if (replaced || size < entry.offset) {
        entry.offset = 0;
        entry.decoder = new StringDecoder('utf8');
      }
      if (size === entry.offset) return '';
      const chunk = readRange(file, entry.offset, size);
      entry.offset += chunk.length;
      return entry.decoder.write(chunk);
    } catch (error) {
      if (isMissingFile(error)) return '';
      throw error;
    }
  };

  const state = new Map();
  for (const file of files) {
    /** @type {{ offset: number, id: string | undefined }} */
    let start = { offset: 0, id: undefined };
    try {
      start = tailStart(file, FOLLOW_INITIAL_LINES);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    const entry = { ...start, decoder: new StringDecoder('utf8') };
    state.set(file, entry);
    // Emitted even when empty, so every file gets its header up front.
    emit(file, readAppended(file, entry));
  }

  const poll = () => {
    for (const file of files) {
      const text = readAppended(file, state.get(file));
      if (text) emit(file, text);
    }
  };

  await new Promise((resolve, reject) => {
    let timer;
    const settle = (error) => {
      clearInterval(timer);
      signal?.removeEventListener('abort', stop);
      if (error) reject(error);
      else resolve(undefined);
    };
    // An unexpected read error ends following instead of escaping the timer.
    const tick = () => {
      try {
        poll();
        return true;
      } catch (error) {
        settle(error);
        return false;
      }
    };
    function stop() {
      if (tick()) settle();
    }
    timer = setInterval(tick, intervalMs);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Follows log files until Ctrl+C, which ends the command cleanly. */
/**
 * @param {string[]} files
 * @param {{ write?: (chunk: string) => boolean, intervalMs?: number }} [options]
 */
export async function followLogsUntilInterrupted(files, options = {}) {
  const controller = new AbortController();
  const sigintHandler = () => controller.abort();
  process.on('SIGINT', sigintHandler);
  try {
    await followLogFiles(files, { ...options, signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', sigintHandler);
  }
}

export async function streamLogs(cacheDir) {
  const logger = getLogger();
  const record = readRunningClusterRecord(cacheDir);

  if (!record?.active) {
    logger.warn('No cluster is currently running.');
    logger.info('Start one with: c8ctl cluster start', { essential: true });
    return;
  }

  const { version } = record;
  const config = { cacheDir, version };
  let binaryPath;
  try {
    binaryPath = getC8RunBinaryPath(config);
  } catch {
    logger.error(`Cannot find c8run binary for version ${version}.`);
    process.exit(1);
  }

  const binaryDir = dirname(binaryPath);
  const logDir = join(binaryDir, 'log');

  const existingLogs = LOG_FILES.map((f) => join(logDir, f)).filter((f) => existsSync(f));

  if (existingLogs.length === 0) {
    logger.warn(`No log files found in ${logDir}`);
    logger.info('The cluster may still be starting. Try again in a moment.', { essential: true });
    return;
  }

  logger.info(`Streaming logs from ${logDir} (Ctrl+C to stop)...`);
  logger.info('');

  if (osPlatform() === 'win32') {
    // Windows has no `tail`, so follow the files in-process.
    await followLogsUntilInterrupted(existingLogs);
    return;
  }

  // Use tail -f to follow all log files
  const tailArgs = ['-f', ...existingLogs];
  const tail = spawn('tail', tailArgs, { stdio: 'inherit' });

  // Forward SIGINT to tail process for clean exit
  const sigintHandler = () => {
    tail.kill('SIGINT');
  };
  process.on('SIGINT', sigintHandler);

  await new Promise((resolve, reject) => {
    const cleanup = () => {
      process.removeListener('SIGINT', sigintHandler);
    };

    tail.once('close', () => {
      cleanup();
      resolve(undefined);
    });

    tail.once('error', (error) => {
      cleanup();
      reject(error);
    });
  });
}

// ---------------------------------------------------------------------------
// Argument parsing helper
// ---------------------------------------------------------------------------

export function parsePluginArgs(args) {
  const result = { subcommand: null, version: null, debug: false, purge: false };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    if (arg === '--physical-tenants' || arg.startsWith('--physical-tenants=')) {
      const value = arg === '--physical-tenants' ? args[i + 1] : arg.slice('--physical-tenants='.length);
      if (!value || value.startsWith('-'))
        throw new Error('--physical-tenants requires comma-separated physical tenant IDs');
      result.startArgs ??= [];
      result.startArgs.push(arg);
      if (arg === '--physical-tenants') {
        result.startArgs.push(value);
        i++;
      }
      i++;
      continue;
    }

    if (arg === '--port' || arg.startsWith('--port=')) {
      const value = arg === '--port' ? args[i + 1] : arg.slice('--port='.length);
      result.port = parsePort(value);
      result.startArgs ??= [];
      result.startArgs.push('--port', String(result.port));
      i += arg === '--port' ? 2 : 1;
      continue;
    }

    if (arg === '--disable-connectors') {
      result.disableConnectors = true;
      result.startArgs ??= [];
      result.startArgs.push(arg);
      i += 1;
      continue;
    }

    if (arg === '--c8-version') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(
          'Missing value for --c8-version. Please provide a version, for example: c8ctl cluster start --c8-version 8.6.0',
        );
      }
      result.version = next;
      i += 2;
      continue;
    }

    if (arg.startsWith('--c8-version=')) {
      const value = arg.slice('--c8-version='.length);
      if (!value) {
        throw new Error(
          'Missing value for --c8-version. Please provide a version, for example: c8ctl cluster start --c8-version 8.6.0',
        );
      }
      result.version = value;
      i += 1;
      continue;
    }

    if (arg === '--from' || arg.startsWith('--from=') || arg === '--as' || arg.startsWith('--as=')) {
      const name = arg.startsWith('--from') ? 'from' : 'as';
      const inline = arg.includes('=');
      const value = inline ? arg.slice(arg.indexOf('=') + 1) : args[i + 1];
      if (!value || (!inline && value.startsWith('-'))) {
        throw new Error(
          `Missing value for --${name}. Example: c8ctl cluster install --from ~/src/camunda/c8run --as 8.10.0`,
        );
      }
      result[name] = value;
      i += inline ? 1 : 2;
      continue;
    }

    if (arg === '--debug') {
      result.debug = true;
      i += 1;
      continue;
    }

    if (arg === '--purge') {
      result.purge = true;
      i += 1;
      continue;
    }

    if (!arg.startsWith('-') && result.subcommand === null) {
      result.subcommand = arg;
      i += 1;
      continue;
    }

    // Positional after subcommand → treat as version
    if (!arg.startsWith('-') && result.subcommand !== null && result.version === null) {
      result.version = arg;
      i += 1;
      continue;
    }

    i += 1;
  }

  if ((result.from !== undefined || result.as !== undefined) && result.subcommand !== 'install') {
    throw new Error('--from and --as can only be used with the install subcommand');
  }
  if (result.as !== undefined && result.from === undefined) {
    throw new Error('--as requires --from. Example: c8ctl cluster install --from ~/src/camunda/c8run --as 8.10.0');
  }
  if (result.from !== undefined && result.version !== null) {
    throw new Error(
      'Use --as to name a linked build, not a positional version. Example: c8ctl cluster install --from <dir> --as 8.10.0',
    );
  }
  if (result.port !== undefined && result.subcommand !== 'start') {
    throw new Error('--port can only be used with the start subcommand');
  }
  if (result.disableConnectors && result.subcommand !== 'start') {
    throw new Error('--disable-connectors can only be used with the start subcommand');
  }
  if (result.startArgs && result.subcommand !== 'start') {
    throw new Error('--physical-tenants can only be used with the start subcommand');
  }
  return result;
}

function parsePort(value) {
  if (!value || value.startsWith('-')) {
    throw new Error('Missing value for --port. Provide the HTTP port, for example: c8ctl cluster start --port 9091');
  }
  const port = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid value for --port: "${value}". Use an integer between 1 and 65535.`);
  }
  return port;
}

// ---------------------------------------------------------------------------
// Plugin commands export
// ---------------------------------------------------------------------------

const VALID_SUBCOMMANDS = [
  'start',
  'stop',
  'status',
  'list',
  'list-remote',
  'install',
  'delete',
  'purge',
  'log',
  'logs',
];

export const commands = {
  // `cluster` is a passthrough command (see the metadata): `args` is the raw
  // argv tail after `cluster` with c8ctl's global flags already removed, and
  // `ctx` is the plugin host context. No need to re-read process.argv.
  cluster: async (args, _flags, ctx) => {
    const logger = getLogger();

    // Local management passthrough is intercepted before parsePluginArgs:
    // its arguments (verbs, flags, positionals) belong to c8run, not to
    // c8ctl's own version/--debug/--purge parsing.
    if (args[0] === 'secrets' || args[0] === 'physical-tenants') {
      const command = args[0] === 'secrets' ? 'secrets' : 'physical-tenants';
      let parsedLocal;
      try {
        parsedLocal = parseSecretsArgs(withForwardedYes(args.slice(1), ctx, command), command);
        // Reject an invalid --c8-version up front, so the real run and the
        // dry run fail alike with a clean error instead of a stack trace or
        // a successful preview.
        if (parsedLocal.version) validateVersionSpec(parsedLocal.version);
      } catch (error) {
        logger.error(errorMessage(error));
        process.exit(1);
        return;
      }
      if (ctx?.dryRun) {
        // Local-only lookup (no download) so the preview shows the c8run that would run.
        let version = null;
        try {
          version = await selectSecretsVersion(getCacheDir(), { explicit: parsedLocal.version, persist: false });
        } catch {
          version = parsedLocal.version;
        }
        printLine(
          JSON.stringify({ dryRun: true, command: `cluster ${command}`, version, args: parsedLocal.passthrough }),
        );
        return;
      }
      await runClusterLocalCommand(command, getCacheDir(), parsedLocal.passthrough, {
        explicitVersion: parsedLocal.version,
      });
      return;
    }

    let parsed;
    try {
      parsed = parsePluginArgs(args);
    } catch (error) {
      logger.error(errorMessage(error));
      process.exit(1);
      return;
    }

    if (!parsed.subcommand || !VALID_SUBCOMMANDS.includes(parsed.subcommand)) {
      // Help is rendered by the host from `metadata`, the single
      // source of truth for usage, subcommands, flags and examples.
      if (parsed.subcommand) logger.error(`Unknown subcommand "${parsed.subcommand}".`);
      if (typeof ctx?.showHelp === 'function') {
        await ctx.showHelp();
      } else {
        printLine('Usage: c8ctl cluster <subcommand> — run "c8ctl help cluster" for details');
      }
      if (parsed.subcommand) process.exitCode = 1;
      return;
    }

    if (parsed.purge && parsed.subcommand !== 'stop') {
      logger.error('--purge can only be used with the stop subcommand. Example: c8ctl cluster stop --purge');
      process.exit(1);
    }

    if (parsed.subcommand === 'status') {
      try {
        await clusterStatus(getCacheDir());
      } catch (error) {
        logger.error(`Failed to get cluster status: ${error}`);
        process.exit(1);
      }
      return;
    }

    if (parsed.subcommand === 'list') {
      try {
        await listInstalledVersions(getCacheDir());
      } catch (error) {
        logger.error(`Failed to list versions: ${error}`);
        process.exit(1);
      }
      return;
    }

    if (parsed.subcommand === 'list-remote') {
      try {
        await listRemoteVersions();
      } catch (error) {
        logger.error(`Failed to list remote versions: ${error}`);
        process.exit(1);
      }
      return;
    }

    if (parsed.subcommand === 'log' || parsed.subcommand === 'logs') {
      try {
        await streamLogs(getCacheDir());
      } catch (error) {
        logger.error(`Failed to stream logs: ${error}`);
        process.exit(1);
      }
      return;
    }

    // install --from: link a locally built c8run into the cache (#623).
    if (parsed.subcommand === 'install' && parsed.from !== undefined) {
      try {
        const version = parsed.as ?? deriveLinkedVersion(parsed.from);
        if (!version) {
          throw new Error(
            'Cannot derive a version from the directory name. Name the build with --as, for example: --as 8.10.0',
          );
        }
        validateVersionSpec(version);
        if (isVersionAlias(version)) {
          throw new Error(`--as must be a version, not the alias "${version}". Example: --as 8.10.0`);
        }
        const cacheDir = getCacheDir();
        if (ctx?.dryRun) {
          printLine(
            JSON.stringify({
              dryRun: true,
              command: 'cluster install',
              version,
              from: resolve(parsed.from),
              installDir: join(cacheDir, `c8run-${version}`),
              args: ['install', '--from', parsed.from, '--as', version],
            }),
          );
          return;
        }
        // Hold the per-version lock a start holds, so registration never repoints
        // a link while a start of this version is between spawn and its record.
        await withVersionLock(cacheDir, version, 'cluster install', () =>
          linkLocalBuild(cacheDir, parsed.from, version),
        );
        logger.info(
          `Linked local build ${resolve(parsed.from)} as c8run ${version}. Start it with: c8ctl cluster start ${version}`,
        );
      } catch (error) {
        logger.error(`Failed to link local build: ${errorMessage(error)}`);
        process.exit(1);
      }
      return;
    }

    // install, delete, and purge require an explicit version argument
    if (
      !parsed.version &&
      (parsed.subcommand === 'install' || parsed.subcommand === 'delete' || parsed.subcommand === 'purge')
    ) {
      const example =
        parsed.subcommand === 'delete'
          ? 'c8ctl cluster delete 8.8'
          : parsed.subcommand === 'purge'
            ? 'c8ctl cluster purge 8.8'
            : 'c8ctl cluster install stable';
      logger.error(`Please specify a version. Example: ${example}`);
      process.exit(1);
    }

    // Dry-run delete/purge: preview the target and change nothing (#927).
    // Aliases resolve as the real command does, without persisting (#927).
    if (parsed.subcommand === 'delete' || parsed.subcommand === 'purge') {
      const theCache = getCacheDir();
      // Resolve the target installation once (#927): the preview shows it, and
      // the real command acts on that same plan, aborting if it went stale.
      let plan;
      try {
        plan = await planInstallTarget(theCache, parsed.version, { persist: !ctx?.dryRun });
      } catch (error) {
        logger.error(errorMessage(error));
        process.exit(1);
      }
      if (ctx?.dryRun) {
        printLine(
          JSON.stringify({
            dryRun: true,
            command: `cluster ${parsed.subcommand}`,
            version: plan.version,
            requestedVersion: parsed.version,
            installDir: plan.installDir,
            source: plan.source,
            sourceDir: plan.sourceDir,
            args: [parsed.subcommand, parsed.version],
          }),
        );
        return;
      }
      try {
        if (parsed.subcommand === 'delete') {
          await deleteVersion(theCache, parsed.version, plan);
        } else {
          await purgeClusterData(theCache, parsed.version, plan);
        }
      } catch (error) {
        logger.error(
          `Failed to ${parsed.subcommand === 'delete' ? 'delete version' : 'purge cluster data'}: ${errorMessage(error)}`,
        );
        process.exit(1);
      }
      return;
    }

    const versionSpec = parsed.version || 'stable';
    if (!parsed.version && parsed.subcommand === 'start') {
      logger.info(`No version specified, using default: "${versionSpec}"`);
    }
    try {
      validateVersionSpec(versionSpec);
    } catch (error) {
      logger.error(errorMessage(error));
      process.exit(1);
    }
    const theCacheDir = getCacheDir();
    const isStart = parsed.subcommand === 'start';
    const version = await resolveVersion(versionSpec, {
      // start: use cached alias if installed (deterministic behavior)
      preferLocal: isStart,
      // stop acts only on local installs and live pidfiles: never query the
      // Download Center, so it works offline.
      offline: parsed.subcommand === 'stop',
      cacheDir: theCacheDir,
      // dry-run must not write the alias cache (#927).
      persist: !ctx?.dryRun,
    });

    // c8run added --disable-connectors in 8.10. Reject older versions before
    // the download and the dry-run preview.
    const resolvedMinor = majorMinorOf(version);
    if (
      parsed.disableConnectors &&
      resolvedMinor &&
      (resolvedMinor.major < 8 || (resolvedMinor.major === 8 && resolvedMinor.minor < 10))
    ) {
      logger.error(
        `--disable-connectors requires Camunda 8 Run 8.10 or newer (selected: ${version}). Run "c8ctl cluster start 8.10 --disable-connectors".`,
      );
      process.exit(1);
    }

    // Dry-run start: report the version a real start would select (same
    // local-preferred resolution), but skip install and launch.
    if (ctx?.dryRun && isStart) {
      const { cachedVersion, note } = resolveCachedStartVersion(theCacheDir, version, {
        requireGA: versionSpec === 'stable',
      });
      /** @type {{ dryRun: true, command: string, version: string, requestedVersion: string, cachedVersion: string | null, args: string[], note?: string | null }} */
      const preview = {
        dryRun: true,
        command: 'cluster start',
        version,
        requestedVersion: versionSpec,
        // The exact cached build a real start would launch, or null.
        cachedVersion,
        args: ['start', ...(parsed.startArgs || [])],
      };
      if (note) preview.note = note;
      printLine(JSON.stringify(preview));
      return;
    }

    // Dry-run stop/install: report the resolved target, but do not stop the
    // cluster, purge data or download c8run (#927).
    if (ctx?.dryRun && (parsed.subcommand === 'stop' || parsed.subcommand === 'install')) {
      /** @type {{ dryRun: true, command: string, version: string | null, requestedVersion: string, installDir: string | null, args: string[], purge?: boolean }} */
      const preview = {
        dryRun: true,
        command: `cluster ${parsed.subcommand}`,
        version,
        requestedVersion: versionSpec,
        installDir: join(theCacheDir, `c8run-${version}`),
        args: [parsed.subcommand],
      };
      if (parsed.subcommand === 'stop') {
        preview.purge = parsed.purge === true;
        // Report the installation a real stop would act on: the live
        // cluster's version, not the requested one (null if undeterminable).
        const target = previewStopTarget(theCacheDir) ?? null;
        preview.version = target;
        preview.installDir = target ? join(theCacheDir, `c8run-${target}`) : null;
      }
      printLine(JSON.stringify(preview));
      return;
    }

    if (isVersionAlias(versionSpec)) {
      logger.info(`Resolved alias "${versionSpec}" → ${version}`);
    }

    const rolling = isRollingVersion(versionSpec);
    const config = {
      cacheDir: theCacheDir,
      version,
      isRolling: rolling,
      // install: check remote for updates when version is rolling (blocks until done)
      checkForUpdates: parsed.subcommand === 'install' && rolling,
      // start: soft hint about available updates for rolling versions (non-blocking)
      checkForUpdateHint: parsed.subcommand === 'start' && rolling,
      // --verbose: detailed HTTP diagnostics for the c8run download
      verbose: ctx?.verbose === true,
      // start: the "already installed" notice is only shown with --verbose
      quietIfInstalled: parsed.subcommand === 'start',
      // stable: reject (and replace) an install whose build is a prerelease
      requireGA: versionSpec === 'stable',
    };

    // For start with a named alias, check in the background whether the
    // remote resolves to a different (newer) version and hint if so.
    if (isStart && isVersionAlias(versionSpec)) {
      config._aliasHintPromise = checkBackgroundAliasFreshness(versionSpec, version, theCacheDir);
    }

    if (parsed.subcommand === 'start') {
      try {
        // Hold the version lock across install and spawn until the running
        // record is published, so no concurrent install/delete/purge can
        // remove the install mid-start.
        await withVersionLock(theCacheDir, version, 'cluster start', async () => {
          await ensureC8RunInstalled(config);
          await startC8Run(config, parsed.debug, parsed.startArgs, parsed.port);
        });
      } catch (error) {
        logger.error(`Failed to start cluster: ${formatErrorWithCause(error)}`);
        await flushStartHints(config);
        process.exit(1);
      }
    } else if (parsed.subcommand === 'stop') {
      try {
        // Internal override lets tests bound stop confirmation and purge waits.
        const override = Number(process.env.C8CTL_STOP_WAIT_TIMEOUT_MS);
        const timeoutMs = Number.isFinite(override) && override > 0 ? override : undefined;
        const stoppedVersion = await stopC8Run(config, parsed.debug, {
          timeoutMs,
          purge: parsed.purge,
        });
        if (parsed.purge) {
          if (!stoppedVersion) {
            logger.warn(
              'Cannot determine a single version to purge. ' + 'To purge manually, run: c8ctl cluster purge <version>',
            );
          } else if (!existsSync(join(theCacheDir, `c8run-${stoppedVersion}`))) {
            // The install dir itself is already gone — e.g. the orphan case
            // where it was removed out from under a running cluster (#560).
            // There is genuinely no runtime data left to purge, so treat it as
            // already purged rather than letting purgeClusterData exit "not
            // installed" and fail the combined command. If the install dir
            // still exists (even with its binary missing), fall through to
            // purgeClusterData so any leftover data is not silently retained.
            logger.info(
              `Version ${stoppedVersion} is no longer installed; its runtime data is already gone. Nothing to purge.`,
            );
          } else {
            if (!(await waitForClusterExit(theCacheDir, { timeoutMs }))) {
              throw new Error(
                'Cluster processes are still shutting down, so runtime data was not purged. ' +
                  `Once they have exited, run: c8ctl cluster purge ${stoppedVersion}`,
              );
            }
            await purgeClusterData(theCacheDir, stoppedVersion);
          }
        }
      } catch (error) {
        logger.error(`Failed to stop cluster: ${error}`);
        process.exit(1);
      }
    } else if (parsed.subcommand === 'install') {
      try {
        await withVersionLock(theCacheDir, version, 'cluster install', () => ensureC8RunInstalled(config));
        logger.info(`Version ${version} is ready. Start it with: c8ctl cluster start ${parsed.version || ''}`);
      } catch (error) {
        logger.error(`Failed to install version: ${formatErrorWithCause(error)}`);
        process.exit(1);
      }
    }
  },
};
