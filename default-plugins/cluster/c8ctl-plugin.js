/**
 * c8ctl-plugin-cluster
 *
 * Download, start, and stop a local Camunda 8 cluster via c8run.
 *
 * Usage:
 *   c8ctl cluster start [<version>] [--debug]
 *   c8ctl cluster stop  [<version>]
 */

import { spawn, execFileSync } from 'node:child_process';
import {
  closeSync,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
  renameSync,
  rmSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import { homedir, platform as osPlatform, arch as osArch, constants as osConstants } from 'node:os';
import { join, dirname, basename, isAbsolute, relative, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { emitSetupProgress } from '../shared/setup-progress.js';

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

const DOWNLOAD_BASE_URL = `${stripTrailingSlashes(
  process.env.C8CTL_C8RUN_DOWNLOAD_URL || 'https://downloads.camunda.cloud/release/camunda/c8run/'
)}/`;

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
  return (
    remote.major > resolved.major ||
    (remote.major === resolved.major && remote.minor > resolved.minor)
  );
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
  const minorMatches = [...html.matchAll(/href="(\d+\.\d+)\/"/g)].map(m => m[1]);
  // Match alpha directories like "8.9.0-alpha5/"
  const alphaMatches = [...html.matchAll(/href="(\d+\.\d+)\.0-alpha\d+\/"/g)].map(m => m[1]);
  // Match GA release directories like "8.9.0/" or "8.10.4/". Any non-prerelease
  // X.Y.Z directory proves the minor has shipped: a listing can contain a patch
  // release without the X.Y.0 directory (e.g. "8.6.11/" without "8.6.0/").
  const gaMatches = [...html.matchAll(/href="(\d+\.\d+)\.\d+\/"/g)].map(m => m[1]);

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
  const alphaOnlyMinors = [...new Set(alphaMatches)].filter(v => !gaSet.has(v));
  const alphaSet = new Set(alphaOnlyMinors);

  const highestMinor = sortedMinors[sortedMinors.length - 1];

  // Stable = highest minor that is NOT in the alpha train
  const stable = sortedMinors.filter(v => !alphaSet.has(v)).pop() || highestMinor;

  return {
    stable,
    alpha: highestMinor,
  };
}

// Cache the discovery result for the process lifetime
let _dynamicAliases = undefined;

async function getDynamicAliases() {
  if (_dynamicAliases === undefined) {
    _dynamicAliases = await discoverLatestVersions();
  }
  return _dynamicAliases;
}

export async function resolveVersion(
  versionSpec,
  { preferLocal = false, offline = false, cacheDir } = {},
) {
  if (!isVersionAlias(versionSpec)) return versionSpec;

  // offline: commands that act only on local installs (stop) never query the
  // Download Center. Use the persisted mapping, then the bundled fallback.
  if (offline) {
    return (cacheDir && readLocalAliasMapping(cacheDir, versionSpec)) ??
      _fallbackAliases[versionSpec] ??
      versionSpec;
  }

  // start: use cached alias if the version is installed (deterministic)
  if (preferLocal && cacheDir) {
    const local = readLocalAliasMapping(cacheDir, versionSpec);
    if (local) return local;
  }

  // Try remote discovery
  const dynamic = await getDynamicAliases();

  if (dynamic?.[versionSpec]) {
    // Persist for offline use and future preferLocal lookups
    if (cacheDir) {
      storeLocalAliasMapping(cacheDir, versionSpec, dynamic[versionSpec]);
    }
    return dynamic[versionSpec];
  }

  // Remote unavailable — fall back to persisted alias if the version is installed
  if (!preferLocal && cacheDir) {
    const local = readLocalAliasMapping(cacheDir, versionSpec);
    if (local) return local;
  }

  // Last resort: hardcoded fallback from package.json
  return _fallbackAliases[versionSpec] ?? versionSpec;
}

function getAliasMappingPath(cacheDir, alias) {
  return join(cacheDir, `alias-${alias}.resolved`);
}

function readLocalAliasMapping(cacheDir, alias) {
  const filePath = getAliasMappingPath(cacheDir, alias);
  if (!existsSync(filePath)) return null;
  try {
    // Only use the cached mapping if the version is actually installed
    return findInstalledAliasTarget(cacheDir, readFileSync(filePath, 'utf-8').trim(), alias);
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
function findInstalledAliasTarget(cacheDir, value, alias) {
  const accepts = (version) => {
    const build = installedBuildName(cacheDir, version);
    if (!build) return false;
    return alias !== 'stable' || !isPrereleaseBuild(build);
  };

  if (accepts(value)) return value;

  if (isMinorVersionPattern(value)) {
    const installedVersions = getInstalledVersionsList(cacheDir)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const match = installedVersions
      .filter((v) => v.startsWith(value + '.'))
      .reverse()
      .find(accepts);
    if (match) return match;
  }

  return null;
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
function installedBuildName(cacheDir, version) {
  const binaryPath = findC8RunBinaryPath({ cacheDir, version });
  return binaryPath ? basename(dirname(binaryPath)) : null;
}

/** The prerelease build installed for `version`, or null when none is installed or it is GA. */
function installedPrereleaseBuild(cacheDir, version) {
  const build = installedBuildName(cacheDir, version);
  return build && isPrereleaseBuild(build) ? build : null;
}

/**
 * Explain why `stable` has no usable local install when the version it would
 * resolve to only holds a prerelease build — either `version` itself or the
 * cached `stable` mapping (which resolution skips for that reason). Null otherwise.
 */
function describePrereleaseOnlyStable(cacheDir, version) {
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
      .then((res) => res.ok ? res.text() : null)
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
    'cluster': {
      description:
        'Manage local Camunda 8 cluster — start, stop, status, logs, install, delete, or list versions',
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
        '--purge, --debug, --port, --physical-tenants and --c8-version are read by the plugin. For local management, physical-tenants and --physical-tenant are forwarded unchanged to a compatible c8run release.',
      flagsHint: [
        '--c8-version <version>  Camunda version, alias or major.minor (alternative to the positional <version>)',
        '--debug                 (start, stop) Stream raw c8run output',
        '--purge                 (stop only) Also delete runtime data after stopping',
        '--physical-tenants <ids> (start only) Comma-separated physical tenants for this run (repeatable; Camunda 8.10+)',
        '--port <number>          (start only) Main Camunda HTTP port (default 8080; gRPC 26500 and health 9600 stay fixed)',
        '--physical-tenant <id>   (secrets only) Scope secrets to one physical tenant (also --physical-tenant=<id>)',
      ],
      subcommands: [
        { name: 'start', description: 'Start local Camunda 8 cluster' },
        { name: 'stop', description: 'Stop local Camunda 8 cluster' },
        { name: 'status', description: 'Show cluster status' },
        { name: 'list', description: 'List locally cached versions' },
        { name: 'list-remote', description: 'List remote versions' },
        { name: 'install', description: 'Download a version' },
        { name: 'delete', description: 'Remove a cached version' },
        { name: 'log', description: 'Stream cluster logs' },
        { name: 'logs', description: 'Stream cluster logs' },
        { name: 'purge', description: 'Delete runtime data (keeps binary) so the next start is fresh' },
        { name: 'secrets', description: 'Manage local development secrets (passed through to c8run)' },
        { name: 'physical-tenants', description: 'Manage local physical tenants (passed through to c8run; Camunda 8.10+)' },
      ],
      examples: [
        { command: 'c8ctl cluster start', description: 'Start a local Camunda 8 cluster (latest stable)' },
        { command: 'c8ctl cluster start 8.8', description: 'Start the latest cached 8.8.x release' },
        { command: 'c8ctl cluster start 8.9.0-alpha5', description: 'Start a specific version' },
        { command: 'c8ctl cluster start --port 9091', description: 'Start a local cluster serving HTTP on port 9091' },
        { command: 'c8ctl cluster stop', description: 'Stop the running cluster' },
        { command: 'c8ctl cluster status', description: 'Show whether a cluster is running and how to connect' },
        { command: 'c8ctl cluster logs', description: 'Stream log output from the running cluster' },
        { command: 'c8ctl cluster list', description: 'List locally cached versions and available aliases' },
        { command: 'c8ctl cluster list-remote', description: 'List all versions available on the remote download server' },
        { command: 'c8ctl cluster install 8.8', description: 'Download a version without starting it' },
        { command: 'c8ctl cluster delete 8.8', description: 'Remove a locally cached version' },
        { command: 'c8ctl cluster purge 8.8', description: 'Delete runtime data for a version (binary stays intact)' },
        { command: 'c8ctl cluster stop --purge', description: 'Stop the running cluster and delete its runtime data' },
        { command: 'c8ctl cluster secrets set OPENAI_API_KEY', description: 'Store a secret (prompts, no-echo)' },
        { command: 'c8ctl cluster secrets list', description: 'List secret names (values are never shown)' },
        { command: 'c8ctl cluster secrets import .env.secrets', description: 'Import secrets from a dotenv file' },
        { command: 'c8ctl cluster secrets delete OPENAI_API_KEY --yes', description: 'Delete a secret without prompting' },
        { command: 'c8ctl cluster physical-tenants --c8-version 8.10 add sales', description: 'Save a physical tenant using an installed 8.10 build' },
        { command: 'c8ctl cluster start 8.10 --physical-tenants sales,hr', description: 'Start physical tenants for one run only' },
        { command: 'c8ctl cluster secrets --physical-tenant sales set OPENAI_API_KEY', description: 'Store a secret for one physical tenant' },
      ],
    },
  },
};

// ---------------------------------------------------------------------------
// Helpers – logger wrapper
// ---------------------------------------------------------------------------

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
  };
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const ACTIVE_MARKER_FILE = 'cluster.active';
const VERSION_MARKER_FILE = 'cluster.version';
const PORT_MARKER_FILE = 'cluster.port';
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

export function getCacheDir() {
  const envDir = process.env.C8RUN_CACHE_DIR;
  if (envDir) {
    return envDir;
  }

  const platform = osPlatform();
  const home = homedir();

  switch (platform) {
    case 'darwin':
      return join(home, 'Library', 'Caches', 'c8run');
    case 'win32':
      return join(
        process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'),
        'c8run',
        'cache',
      );
    default:
      return join(
        process.env.XDG_CACHE_HOME || join(home, '.cache'),
        'c8run',
      );
  }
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
      `Invalid version string: "${versionSpec}". ` +
        'Version must contain only alphanumeric characters, dots, hyphens, and underscores.',
    );
  }
}

// ---------------------------------------------------------------------------
// Download & installation
// ---------------------------------------------------------------------------

function getInstalledVersionsList(cacheDir) {
  if (!existsSync(cacheDir)) return [];
  return readdirSync(cacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('c8run-'))
    .map((entry) => entry.name.slice('c8run-'.length))
    .sort();
}

function formatLocalVersionsHint(cacheDir) {
  const versions = getInstalledVersionsList(cacheDir);
  if (versions.length === 0) {
    return 'No versions are installed locally.';
  }
  return `Locally available versions:\n${versions.map(v => `  ${v}`).join('\n')}`;
}

function getArchiveName(version) {
  const platformInfo = getPlatformIdentifier();
  return `camunda8-run-${version}-${platformInfo.platform}-${platformInfo.arch}.${platformInfo.extension}`;
}

function getDownloadUrl(version) {
  return `${DOWNLOAD_BASE_URL}${version}/${getArchiveName(version)}`;
}

// A c8run archive is several hundred MB, so a single dropped connection (a
// proxy or load balancer closing the socket, a Wi-Fi hiccup) must not fail
// the whole `cluster start`. downloadWithRetry() makes one initial attempt
// plus up to DOWNLOAD_MAX_RETRIES retries, resuming with an HTTP Range request
// where the server allows it, and aborts an attempt that receives no data for
// DOWNLOAD_STALL_TIMEOUT_MS (undici's own body timeout is 300s).
const DOWNLOAD_MAX_RETRIES = 3;
const DOWNLOAD_RETRY_BASE_DELAY_MS = 2_000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const MB = 1024 * 1024;
const PROGRESS_STEP_PERCENT = 5;
const PROGRESS_INTERVAL_MS = 5_000;

// TLS certificate errors, which a retry cannot fix (Node's X509 verification
// codes, see https://nodejs.org/api/tls.html#x509-certificate-error-codes,
// except OUT_OF_MEM). File-system failures are tagged by fileSystemError().
const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_CRL',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CRL_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CRL_NOT_YET_VALID',
  'CRL_HAS_EXPIRED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'ERROR_IN_CRL_LAST_UPDATE_FIELD',
  'ERROR_IN_CRL_NEXT_UPDATE_FIELD',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Read a millisecond override from the environment. These are internal knobs
 * (like C8CTL_STOP_WAIT_TIMEOUT_MS) so tests can keep backoff and stall
 * detection fast; unset, empty or invalid values fall back to the default.
 */
function msFromEnv(name, fallback, { allowZero = true } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) return fallback;
  return value;
}

function formatMB(bytes) {
  return `${Math.floor(bytes / MB)} MB`;
}

/** Like formatMB, but shows KB below 1 MB so small amounts don't read as "0 MB". */
function formatSize(bytes) {
  return bytes > 0 && bytes < MB ? `${Math.max(1, Math.floor(bytes / 1024))} KB` : formatMB(bytes);
}

function formatMBPrecise(bytes) {
  return `${(bytes / MB).toFixed(1)} MB`;
}

function formatDuration(ms) {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${Math.round(ms)}ms`;
}

function formatThroughput(bytes, ms) {
  return ms > 0 ? `${((bytes / MB) / (ms / 1000)).toFixed(1)} MB/s` : 'n/a';
}

function formatEta(ms) {
  const s = Math.ceil(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

function downloadError(message, props = {}) {
  const { cause, ...rest } = props;
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), rest);
}

/**
 * Flatten an error and its `cause` chain into `{ name, code, message }`
 * entries, outermost first. Undici reports a dropped download as
 * `TypeError: terminated` whose cause carries the useful part (e.g.
 * `UND_ERR_SOCKET: other side closed`).
 */
export function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current) && chain.length < 10) {
    seen.add(current);
    if (typeof current === 'object') {
      chain.push({
        name: typeof current.name === 'string' ? current.name : 'Error',
        code: typeof current.code === 'string' ? current.code : undefined,
        message: typeof current.message === 'string' ? current.message : String(current),
      });
      current = current.cause;
    } else {
      chain.push({ name: typeof current, code: undefined, message: String(current) });
      break;
    }
  }
  return chain;
}

function formatChainEntry({ name, code, message }) {
  return `${name}${code ? ` [${code}]` : ''}: ${message}`;
}

/** Root cause as "CODE: message" (or just the message when there is no code). */
function rootCauseDetail(error) {
  const root = errorChain(error).at(-1);
  if (!root) return String(error);
  return root.code ? `${root.code}: ${root.message}` : root.message;
}

/** Map a network failure to plain words a user can act on. */
export function describeDownloadFailure(error) {
  if (typeof error?.reason === 'string') return error.reason;
  const chain = errorChain(error);
  const codes = new Set(chain.map((entry) => entry.code).filter(Boolean));
  const has = (...candidates) => candidates.some((code) => codes.has(code));
  if (has('UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'UND_ERR_CLOSED', 'ECONNABORTED')) {
    return 'the connection was closed by the server or a proxy';
  }
  if (has('UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT')) {
    return 'the connection timed out';
  }
  if (has('ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN')) return 'the network is unreachable';
  if (has('ENOTFOUND', 'EAI_AGAIN')) return 'the server name could not be resolved (DNS lookup failed)';
  if (has('ECONNREFUSED')) return 'the connection was refused';
  if ([...codes].some((code) => TLS_ERROR_CODES.has(code))) {
    return 'the server certificate could not be verified';
  }
  if (chain.some((entry) => entry.message === 'terminated')) return 'the connection was closed unexpectedly';
  return chain.at(-1)?.message ?? String(error);
}

/** Wrap a failure of fetch() or of reading the body as a classified download error. */
function networkError(error) {
  const codes = errorChain(error).map((entry) => entry.code);
  return downloadError(describeDownloadFailure(error), {
    cause: error,
    reason: describeDownloadFailure(error),
    retryable: !codes.some((code) => code && TLS_ERROR_CODES.has(code)),
  });
}

/** Wrap a failure of the file stream: local, so neither retried nor a network problem. */
function fileSystemError(error) {
  return downloadError(error.message, { cause: error, reason: error.message, retryable: false, fileSystem: true });
}

function isRetryableDownloadError(error) {
  return error?.retryable === true;
}

function parseContentRange(header) {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec((header || '').trim());
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? 0 : Number(match[3]),
  };
}

function fileSizeOrZero(file) {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Show a URL without credentials: userinfo becomes `***`, and the query
 * (e.g. a signed CDN redirect) and fragment are replaced by `?<redacted>`.
 */
function redactUrl(value, fallback = '(invalid URL)') {
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = '***';
      url.password = '';
    }
    const query = url.search || url.hash ? '?<redacted>' : '';
    url.search = '';
    url.hash = '';
    return `${url.toString()}${query}`;
  } catch {
    return fallback;
  }
}

const PROXY_ENV_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'];

function isHttpsProxyConfigured() {
  return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
}

function isEnvProxyEnabled() {
  return process.env.NODE_USE_ENV_PROXY === '1';
}

function proxyHint() {
  if (isHttpsProxyConfigured() && !isEnvProxyEnabled()) {
    return (
      'HTTPS_PROXY is set, but Node.js only uses it when NODE_USE_ENV_PROXY=1 is set as well ' +
      '(Node.js 22.21+ or 24.5+). Set NODE_USE_ENV_PROXY=1 and try again.'
    );
  }
  return 'Behind a proxy? Set HTTPS_PROXY together with NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24.5+).';
}

function mirrorHint() {
  const override = process.env.C8CTL_C8RUN_DOWNLOAD_URL;
  if (override) {
    return (
      `C8CTL_C8RUN_DOWNLOAD_URL points the download at ${redactUrl(override)}. ` +
      'Make sure that server is reachable, or unset it to use the Camunda Download Center.'
    );
  }
  return 'Use a mirror: set C8CTL_C8RUN_DOWNLOAD_URL to a base URL with the same layout as the Camunda Download Center.';
}

function buildDownloadFailureMessage({
  error,
  url,
  attempts,
  connected,
  maxBytesReceived,
  total,
  targetFile,
  keptFileNote,
  extraHints,
}) {
  const codes = errorChain(error).map((entry) => entry.code).filter(Boolean);

  // A local file-system failure has nothing to do with the network.
  if (error?.fileSystem === true) {
    return (
      `Could not save the download to ${targetFile}: ${rootCauseDetail(error)}\n` +
      (keptFileNote ? `${keptFileNote}\n` : '') +
      `URL: ${redactUrl(url)}\n` +
      'What you can try:\n' +
      '  - Check that there is enough free disk space and that you can write to that directory.\n' +
      '  - Set C8RUN_CACHE_DIR to a different directory to download there instead.'
    );
  }

  const reason = describeDownloadFailure(error);
  const detail = rootCauseDetail(error);
  const attemptsText = `${attempts} attempt${attempts === 1 ? '' : 's'}`;
  const lines = [
    connected
      ? `Download failed after ${attemptsText}: ${reason}.`
      : `Cannot reach the Camunda Download Center (${attemptsText}): ${reason}.`,
  ];
  // Our own errors (stall, HTTP status, size mismatch) are fully described by `reason`.
  if (errorChain(error).length > 1 && detail !== reason) lines.push(`Cause: ${detail}`);
  lines.push(`URL: ${redactUrl(url)}`);
  if (maxBytesReceived > 0) {
    lines.push(
      `Received ${formatSize(maxBytesReceived)}${total > 0 ? ` of ${formatSize(total)}` : ''} before giving up` +
        (keptFileNote ? '.' : '; the incomplete download was removed.'),
    );
  }
  if (keptFileNote) lines.push(keptFileNote);
  const hints = [
    'Please check your network connection and VPN, then try again.',
    proxyHint(),
    ...(codes.some((code) => TLS_ERROR_CODES.has(code))
      ? ['If your network inspects HTTPS traffic, point NODE_EXTRA_CA_CERTS at your organization\'s CA certificate file.']
      : []),
    mirrorHint(),
    ...extraHints,
  ];
  lines.push('What you can try:', ...hints.map((hint) => `  - ${hint}`));
  return lines.join('\n');
}

/**
 * Download `url` to `targetFile`, surviving dropped connections.
 *
 * - One initial attempt plus up to `maxRetries` retries, with exponential
 *   backoff (`retryDelayMs`, doubled per retry), for transient failures only:
 *   network errors, dropped or stalled connections, HTTP 5xx and 429, and an
 *   archive whose final size does not match what the server announced.
 * - Resumes with `Range: bytes=<written>-` and `If-Range: <validator>` when
 *   the first response carried a strong ETag or a Last-Modified date. A 206
 *   answer is appended to the partial file; a 200 answer restarts from zero.
 * - An attempt fails when no bytes arrive for `stallTimeoutMs`.
 * - Other HTTP errors (e.g. 404) are not retried: the thrown error carries
 *   `status` so the caller can explain it.
 * - The partial file is kept between retries and deleted when giving up.
 * - With `verbose`, logs request/response details, per-attempt timing,
 *   and full error cause chains.
 *
 * Resolves to `{ bytes, etag }`, where `etag` is the ETag (or Last-Modified)
 * of the downloaded content, or null.
 */
export async function downloadWithRetry({
  url,
  targetFile,
  logger = getLogger(),
  verbose = false,
  maxRetries = DOWNLOAD_MAX_RETRIES,
  retryDelayMs = DOWNLOAD_RETRY_BASE_DELAY_MS,
  stallTimeoutMs = DOWNLOAD_STALL_TIMEOUT_MS,
  progressIntervalMs = PROGRESS_INTERVAL_MS,
  extraHints = [],
  progressLabel,
  onSetupProgress,
}) {
  const vlog = verbose ? (message) => logger.info(`[verbose] ${message}`, { stream: 'stderr', essential: true }) : () => {};
  const invalid = invalidDownloadUrlReason(url);
  if (invalid) {
    throw downloadError(
      `Cannot download from ${redactUrl(url)}: ${invalid}.` +
        (process.env.C8CTL_C8RUN_DOWNLOAD_URL ? ' Check C8CTL_C8RUN_DOWNLOAD_URL.' : ''),
      { reason: invalid, retryable: false },
    );
  }
  const totalAttempts = maxRetries + 1;
  const state = {
    written: 0,
    total: 0,
    validator: null,
    etag: null,
    reportedPercent: 0,
    reportedBytes: 0,
    reportedAt: Date.now(),
    connected: false,
    maxBytesReceived: 0,
    attemptBytes: 0,
  };

  if (verbose) {
    const proxyVars = PROXY_ENV_VARS.filter((name) => process.env[name]).map((name) =>
      name.toLowerCase() === 'no_proxy' ? `${name}=${process.env[name]}` : `${name}=${redactUrl(process.env[name], '(set)')}`,
    );
    vlog(`Download URL: ${redactUrl(url)}`);
    vlog(`Target file: ${targetFile}`);
    vlog(`Node.js ${process.version}; NODE_USE_ENV_PROXY=${process.env.NODE_USE_ENV_PROXY ?? '(not set)'}`);
    vlog(`Proxy environment: ${proxyVars.length > 0 ? proxyVars.join(', ') : '(none set)'}`);
    vlog(
      `Retry policy: up to ${maxRetries} retries (backoff starting at ${formatDuration(retryDelayMs)}), ` +
        `stall timeout ${formatDuration(stallTimeoutMs)}`,
    );
  }

  const reportSetupProgress = (event) => {
    if (!progressLabel || process.env.C8CTL_SETUP_PROGRESS !== '1') return;
    if (typeof onSetupProgress === 'function') onSetupProgress(event);
    else emitSetupProgress(event);
  };
  if (progressLabel) {
    reportSetupProgress({
      version: 1,
      type: 'download',
      phase: 'start',
      label: progressLabel,
      received: 0,
      total: 0,
    });
  }

  let lastError;
  let attempt = 0;
  while (attempt < totalAttempts) {
    attempt += 1;
    const startedAt = Date.now();
    state.attemptBytes = 0;
    vlog(`Attempt ${attempt}/${totalAttempts} started`);
    try {
      await downloadAttempt({
        url,
        targetFile,
        state,
        stallTimeoutMs,
        progressIntervalMs,
        logger,
        vlog,
        startedAt,
        progressLabel,
        reportSetupProgress,
      });
      const elapsed = Date.now() - startedAt;
      vlog(
        `Attempt ${attempt}/${totalAttempts} completed after ${formatDuration(elapsed)}: ` +
          `${formatMBPrecise(state.attemptBytes)} received (${formatThroughput(state.attemptBytes, elapsed)}), ` +
          `${formatMBPrecise(state.written)} total`,
      );
      reportSetupProgress({
        version: 1,
        type: 'download',
        phase: 'end',
        label: progressLabel,
        received: state.written,
        total: state.total,
        success: true,
      });
      return { bytes: state.written, etag: state.etag };
    } catch (error) {
      lastError = error;
      const elapsed = Date.now() - startedAt;
      vlog(
        `Attempt ${attempt}/${totalAttempts} failed after ${formatDuration(elapsed)}: ` +
          `${formatMBPrecise(state.attemptBytes)} received in this attempt, ${formatMBPrecise(state.written)} on disk`,
      );
      const chain = errorChain(error);
      chain.forEach((entry, index) => vlog(`${index === 0 ? 'Error details' : '  caused by'}: ${formatChainEntry(entry)}`));

      if (!isRetryableDownloadError(error) || attempt >= totalAttempts) break;

      const retry = attempt;
      const delay = retryDelayMs * 2 ** (retry - 1);
      const reason = describeDownloadFailure(error);
      const resumable = state.written > 0 && state.validator !== null;
      const next = resumable
        ? `, resuming from ${formatSize(state.written)}...`
        : state.written > 0
          ? ', restarting from the beginning (the server did not send an ETag or Last-Modified header, so the download cannot be resumed safely)...'
          : '...';
      logger.warn(
        state.written > 0
          ? `Download interrupted at ${formatSize(state.written)}${state.total > 0 ? ` / ${formatSize(state.total)}` : ''} (${reason}). ` +
              `Retrying (${retry}/${maxRetries}) in ${formatDuration(delay)}${next}`
          : `Download failed (${reason}). Retrying (${retry}/${maxRetries}) in ${formatDuration(delay)}...`,
      );
      if (!resumable) state.written = 0;
      await sleep(delay);
    }
  }

  // An unremovable file must not hide why the download failed; the message says
  // it was kept (only if it is really there, e.g. not for ENAMETOOLONG).
  let cleanupError;
  try {
    rmSync(targetFile, { force: true });
  } catch (error) {
    if (existsSync(targetFile)) cleanupError = error;
  }
  const keptFileNote = cleanupError
    ? `The incomplete download could not be removed (${cleanupError.code ?? cleanupError.message}); delete it yourself: ${targetFile}`
    : undefined;

  reportSetupProgress({
    version: 1,
    type: 'download',
    phase: 'end',
    label: progressLabel,
    received: state.written,
    total: state.total,
    success: false,
  });

  if (lastError?.status !== undefined && !isRetryableDownloadError(lastError)) {
    throw Object.assign(lastError, { keptFileNote });
  }

  throw downloadError(
    buildDownloadFailureMessage({
      error: lastError,
      url,
      attempts: attempt,
      connected: state.connected,
      maxBytesReceived: state.maxBytesReceived,
      total: state.total,
      targetFile,
      keptFileNote,
      extraHints,
    }),
    { cause: lastError, attempts: attempt },
  );
}

/** Why fetch() would reject `url` before sending anything, or null if it would not. */
function invalidDownloadUrlReason(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'not a valid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `unsupported protocol ${parsed.protocol} (use http or https)`;
  }
  if (parsed.username || parsed.password) return 'the URL contains credentials, which fetch() does not send';
  return null;
}

/** One HTTP request; updates `state` and throws a classified error on failure. */
async function downloadAttempt({
  url,
  targetFile,
  state,
  stallTimeoutMs,
  progressIntervalMs,
  logger,
  vlog,
  startedAt,
  progressLabel,
  reportSetupProgress,
}) {
  const controller = new AbortController();
  let stallTimer;
  let stalled = false;
  const armStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, stallTimeoutMs);
  };
  const disarmStallTimer = () => clearTimeout(stallTimer);
  const classify = (error) => {
    if (stalled) {
      const reason = `no data received for ${formatDuration(stallTimeoutMs)}`;
      return downloadError(reason, { reason, retryable: true });
    }
    return networkError(error);
  };

  const resume = state.written > 0 && state.validator !== null;
  // fetch() decodes a Content-Encoding transparently, while Content-Length and
  // byte ranges count encoded bytes; ask for the raw bytes so both match the file.
  const headers = {
    'Accept-Encoding': 'identity',
    ...(resume ? { Range: `bytes=${state.written}-`, 'If-Range': state.validator } : {}),
  };
  vlog(`GET ${redactUrl(url)}`);
  vlog(`Request headers: ${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join(', ')}`);

  let response;
  armStallTimer();
  try {
    response = await fetch(url, { headers, signal: controller.signal });
  } catch (error) {
    throw classify(error);
  } finally {
    disarmStallTimer();
  }
  state.connected = true;

  const header = (name) => response.headers.get(name);
  vlog(
    `Response: HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''} from ${redactUrl(response.url || url)}` +
      `${response.redirected ? ' (after redirect)' : ''}`,
  );
  vlog(
    `Response headers: ${['content-length', 'content-range', 'content-encoding', 'etag', 'last-modified', 'accept-ranges']
      .map((name) => `${name}: ${header(name) ?? '(none)'}`)
      .join(', ')}`,
  );

  const discardBody = () => response.body?.cancel().catch(() => {});
  let append = false;
  // Where a 206 body must end; the only size check when the total is `*`.
  let rangeEnd = 0;
  // A server may encode the body anyway; its sizes and ranges then don't apply.
  const encoded = !['', 'identity'].includes((header('content-encoding') ?? '').trim().toLowerCase());

  if (response.status === 206) {
    const range = parseContentRange(header('content-range'));
    if (!resume || !range || range.start !== state.written || encoded) {
      await discardBody();
      state.written = 0;
      const reason = `the server sent an unexpected byte range (${header('content-range') ?? 'no Content-Range header'})`;
      throw downloadError(reason, { reason, retryable: true });
    }
    if (range.total > 0) state.total = range.total;
    rangeEnd = range.end + 1;
    append = true;
  } else if (response.ok) {
    if (resume) {
      logger.info('The server did not resume the download; restarting from the beginning.');
    }
    state.written = 0;
    state.reportedPercent = 0;
    state.reportedBytes = 0;
    state.total = encoded ? 0 : Number.parseInt(header('content-length') || '0', 10) || 0;
    // Note: 'etag' values are quoted strings (e.g. '"abc123"') while 'last-modified'
    // values are date strings. Both are used as opaque version tokens for equality
    // comparison — the format difference does not affect correctness.
    state.etag = header('etag') || header('last-modified') || null;
    // If-Range needs a strong validator; a weak ETag (W/"...") must not be used.
    const strongEtag = header('etag') && !header('etag').startsWith('W/') ? header('etag') : null;
    state.validator = encoded ? null : strongEtag || header('last-modified') || null;
  } else {
    await discardBody();
    if (response.status === 416 && resume) {
      state.written = 0;
      const reason = 'the server rejected the request to resume the download (HTTP 416)';
      throw downloadError(reason, { status: 416, reason, retryable: true });
    }
    const reason = `the server responded with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    throw downloadError(reason, {
      status: response.status,
      reason,
      retryable: response.status >= 500 || response.status === 429,
    });
  }

  if (!response.body) {
    const reason = 'the server sent an empty response';
    throw downloadError(reason, { reason, retryable: true });
  }

  const fileStream = createWriteStream(targetFile, { flags: append ? 'a' : 'w' });
  let fileError;
  fileStream.on('error', (error) => {
    fileError = error;
  });
  const reader = response.body.getReader();

  try {
    while (true) {
      let chunk;
      armStallTimer();
      try {
        chunk = await reader.read();
      } catch (error) {
        throw classify(error);
      } finally {
        disarmStallTimer();
      }
      if (chunk.done) break;

      // The stream may have failed while we awaited the read; writing to it then
      // returns false and 'drain' never comes.
      if (fileError) throw fileError;
      if (!fileStream.write(chunk.value)) {
        await once(fileStream, 'drain');
      }
      if (fileError) throw fileError;
      state.written += chunk.value.length;
      state.attemptBytes += chunk.value.length;
      state.maxBytesReceived = Math.max(state.maxBytesReceived, state.written);
      reportDownloadProgress({
        state,
        logger,
        startedAt,
        progressIntervalMs,
        progressLabel,
        reportSetupProgress,
      });
    }
    fileStream.end();
    await finished(fileStream);
  } catch (error) {
    disarmStallTimer();
    await reader.cancel().catch(() => {});
    if (!fileStream.destroyed) fileStream.end();
    await finished(fileStream).catch(() => {});
    // What actually reached the disk is what a resume continues from.
    state.written = fileSizeOrZero(targetFile);
    throw fileError ? fileSystemError(fileError) : error;
  }

  state.written = fileSizeOrZero(targetFile);
  const expected = state.total > 0 ? state.total : rangeEnd;
  if (expected > 0 && state.written !== expected) {
    const reason =
      state.written < expected
        ? `the download ended early (received ${formatSize(state.written)} of ${formatSize(expected)})`
        : `the download is larger than announced (${formatSize(state.written)} instead of ${formatSize(expected)})`;
    // An oversized file cannot be repaired by resuming; start over.
    if (state.written > expected) state.written = 0;
    throw downloadError(reason, { reason, retryable: true });
  }
}

function reportDownloadProgress({
  state,
  logger,
  startedAt,
  progressIntervalMs,
  progressLabel,
  reportSetupProgress,
}) {
  const now = Date.now();
  const percentage = state.total > 0 ? Math.floor((state.written / state.total) * 100) : 0;
  const stepReached = state.total > 0 && percentage >= state.reportedPercent + PROGRESS_STEP_PERCENT;
  const intervalPassed = now - state.reportedAt >= progressIntervalMs && state.written > state.reportedBytes;
  if (!stepReached && !intervalPassed) return;

  const elapsed = now - startedAt;
  const rate = formatThroughput(state.attemptBytes, elapsed);
  const remaining = state.total - state.written;
  const eta =
    state.total > 0 && remaining > 0 && state.attemptBytes > 0 && elapsed > 0
      ? `, ETA ${formatEta((remaining * elapsed) / state.attemptBytes)}`
      : '';
  if (progressLabel) {
    const speedBytesPerSecond = elapsed > 0
      ? Math.round((state.attemptBytes * 1000) / elapsed)
      : undefined;
    const etaSeconds =
      state.total > 0 && remaining > 0 && state.attemptBytes > 0 && elapsed > 0
        ? Math.ceil((remaining * elapsed) / (state.attemptBytes * 1000))
        : undefined;
    reportSetupProgress({
      version: 1,
      type: 'download',
      phase: 'progress',
      label: progressLabel,
      received: state.written,
      total: state.total,
      ...(Number.isSafeInteger(speedBytesPerSecond)
        ? { speedBytesPerSecond }
        : {}),
      ...(Number.isSafeInteger(etaSeconds) ? { etaSeconds } : {}),
    });
  }
  logger.info(
    state.total > 0
      ? `//> ${percentage}% (${formatMBPrecise(state.written)} / ${formatMBPrecise(state.total)}) at ${rate}${eta}`
      : `//> ${formatMBPrecise(state.written)} (total size unknown) at ${rate}`,
  );
  state.reportedPercent = percentage;
  state.reportedBytes = state.written;
  state.reportedAt = now;
}

/**
 * Render an error for a "Failed to ...:" line without losing its cause.
 * `${error}` alone hides `error.cause`, which is where undici puts the useful
 * part of a network failure (e.g. "TypeError: terminated" is caused by
 * "UND_ERR_SOCKET: other side closed").
 */
export function formatErrorWithCause(error) {
  const base = `${error}`;
  if (error?.cause === undefined || error?.cause === null) return base;
  const detail = rootCauseDetail(error);
  return base.includes(detail) ? base : `${base} (cause: ${detail})`;
}

/** Shell-quote a path for display in a hint when it contains spaces. */
/** Quote a path for a copy-paste command: single quotes for POSIX shells, double quotes on Windows. */
export function quoteForHint(path, platform = osPlatform()) {
  if (platform === 'win32') {
    // Windows paths cannot contain `"`; cmd and PowerShell both accept double quotes.
    return /^[\w.:\\/-]+$/.test(path) ? path : `"${path}"`;
  }
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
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
      verbose: config.verbose === true,
      progressLabel: `Camunda ${version} for ${platformInfo.platform}`,
      retryDelayMs: msFromEnv('C8CTL_C8RUN_DOWNLOAD_RETRY_DELAY_MS', DOWNLOAD_RETRY_BASE_DELAY_MS),
      stallTimeoutMs: msFromEnv('C8CTL_C8RUN_DOWNLOAD_STALL_TIMEOUT_MS', DOWNLOAD_STALL_TIMEOUT_MS, {
        allowZero: false,
      }),
      extraHints: [manualHint],
    });
  } catch (error) {
    if (error.status !== undefined && !isRetryableDownloadError(error)) {
      throw new Error(
        `Failed to download c8run ${version}: HTTP ${error.status}\n` +
          `URL: ${redactUrl(downloadUrl)}\n` +
          (error.keptFileNote ? `${error.keptFileNote}\n` : '') +
          `Please check the version exists or try a different version.\n\n` +
          formatLocalVersionsHint(cacheDir),
      );
    }
    throw new Error(`${error.message}\n\n${formatLocalVersionsHint(cacheDir)}`, { cause: error.cause ?? error });
  }

  logger.info(
    `Downloaded and saved to ${targetFile} (${formatMB(result.bytes)})`,
  );

  return { archivePath: targetFile, etag: result.etag };
}

// How long an aborted extractor gets to exit before it is killed outright.
const EXTRACTOR_KILL_GRACE_MS = 3000;

/** Aborting `abortSignal` terminates the extractor; the promise settles once it has exited. */
async function extractArchive(archivePath, targetDir, { abortSignal } = {}) {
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
        resolve();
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
  const installDir = join(config.cacheDir, `c8run-${config.version}`);
  const platformInfo = getPlatformIdentifier();

  if (!existsSync(installDir)) {
    return null;
  }

  const entries = readdirSync(installDir, { withFileTypes: true });

  const versionDirs = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name.startsWith(`c8run-${config.version}`),
    )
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
    throw new Error(
      `c8run ${config.version} binary not found in cache directory`,
    );
  }
  return binaryPath;
}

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
      `Refusing to remove c8run ${config.version}: an instance started from this version is still running. ` +
        'Stop it first with "c8ctl cluster stop".',
    );
  }

  const installDir = join(config.cacheDir, `c8run-${config.version}`);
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
  const logger = getLogger();

  // `stable` must never launch a prerelease, e.g. a rolling dir still holding
  // the alpha build installed through `alpha` before that minor went GA.
  const prereleaseBuild = config.requireGA ? installedPrereleaseBuild(config.cacheDir, config.version) : null;
  // Checked before downloading anything, and again right before the swap.
  if (config.requireGA) refuseIfClusterDataAtRisk(config);

  if (prereleaseBuild) {
    logger.info(
      `c8run ${config.version} holds a prerelease build (${prereleaseBuild.slice('c8run-'.length)}); ` +
        '"stable" needs a GA build, so it will be replaced.',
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
      // Use local installation as-is (start subcommand, or pinned version)
      logger.info(`c8run ${config.version} is already installed.`);

      // For rolling versions on start, do a bounded non-blocking check and hint.
      // We store the promise so tests can await it, but we don't block the caller.
      if (config.checkForUpdateHint) {
        config._hintPromise = fireAndForget(
          hasNewerVersionAvailable(config)
            .then((hasUpdate) => {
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
    if (note) throw new Error(`${note} ${error?.message ?? error}`, { cause: error?.cause });
    throw error;
  }
  const { archivePath, etag } = download;

  const installDir = join(config.cacheDir, `c8run-${config.version}`);

  if (config.requireGA) {
    await installGABuild(config, archivePath, installDir);
  } else {
    await extractArchive(archivePath, installDir);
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
  // The swap below is synchronous, so a signal can only land while extracting.
  const extraction = new AbortController();
  let extracting = Promise.resolve();
  let interrupted = false;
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
    extracting = extractArchive(archivePath, stagedDir, { abortSignal: extraction.signal });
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
        `Refusing to replace c8run ${config.version}: an instance started from it is still running. ` +
          'Stop it first with "c8ctl cluster stop".',
      );
    }

    // Rechecked here too: data may have been created during the download.
    refuseIfClusterDataAtRisk(config);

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
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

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
    }
  }
}

// ---------------------------------------------------------------------------
// Process management
// ---------------------------------------------------------------------------

const STARTUP_SUMMARY_MARKER = '- Operate:';
const ANSI_SGR = /\u001b\[[0-9;]*m/g;

/**
 * c8run's zerolog console lines (`9:57AM INF …`). The summary is printed
 * as soon as Camunda is healthy, but the captured output continues with
 * these log lines while the Connectors runtime still starts. Cut there —
 * printing them after the summary looks like the cluster started twice.
 */
const C8RUN_LOG_LINE =
  /^\d{1,2}:\d{2}(?::\d{2})?(?:AM|PM)?\s+(?:DBG|INF|WRN|ERR|FTL|PNC|TRC)\s/;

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

async function waitForClusterReady(maxWaitMs = CLUSTER_STARTUP_TIMEOUT_MS) {
  const logger = getLogger();
  const startTime = Date.now();
  const healthUrl = 'http://localhost:9600/actuator/health';
  const progressLabel = 'Waiting for Camunda 8 Run to become healthy';
  const reportSetupProgress = process.env.C8CTL_SETUP_PROGRESS === '1';

  logger.info('Waiting for cluster to be ready...');
  if (reportSetupProgress) {
    emitSetupProgress({
      version: 1,
      type: 'activity',
      phase: 'start',
      label: progressLabel,
    });
  }

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) {
        const data = await response.json();
        if (data.status === 'UP') {
          logger.info('Cluster is ready!');
          if (reportSetupProgress) {
            emitSetupProgress({
              version: 1,
              type: 'activity',
              phase: 'end',
              label: progressLabel,
              success: true,
            });
          }
          return true;
        }
      }
    } catch {
      // Cluster not ready yet, continue polling
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  logger.warn('Cluster did not become ready within timeout.');
  if (reportSetupProgress) {
    emitSetupProgress({
      version: 1,
      type: 'activity',
      phase: 'end',
      label: progressLabel,
      success: false,
    });
  }
  return false;
}

function printSummary(rawOutput, version, port = DEFAULT_HTTP_PORT) {
  const summary = extractStartupSummary(rawOutput);

  if (summary) {
    console.log(`\n${summary}\n`);
  } else {
    // c8run daemonizes so captured output is often empty — print known defaults
    const urls = clusterUrls(port);
    console.log('');
    console.log(`Camunda 8 (${version}) is running:`);
    console.log('');
    console.log(`  - Operate:    ${urls.operate}`);
    console.log(`  - Tasklist:   ${urls.tasklist}`);
    console.log(`  - Zeebe GRPC: ${urls.zeebeGrpc}`);
    console.log(`  - Zeebe REST: ${urls.zeebeRest}`);
    console.log(`  - Health:     ${urls.health}`);
    console.log('');
    console.log('  Default credentials: demo / demo');
    console.log('');
  }

  if (port !== DEFAULT_HTTP_PORT) {
    // The built-in 'local' profile targets the default port; tell the user how
    // to point c8ctl at this cluster rather than rewriting their profile.
    console.log(`  c8ctl's 'local' profile targets port ${DEFAULT_HTTP_PORT}. To use this cluster, either:`);
    console.log(`    c8ctl add profile local-${port} --baseUrl=http://localhost:${port}/v2 --username=demo --password=demo`);
    console.log(`    c8ctl use profile local-${port}`);
    console.log(`  or, with no active profile, set CAMUNDA_BASE_URL=http://localhost:${port}/v2`);
    console.log('');
  }
}

async function startC8Run(config, debug = false, startArgs = [], port = DEFAULT_HTTP_PORT) {
  const logger = getLogger();
  const binaryPath = getC8RunBinaryPath(config);
  const logDir = join(dirname(binaryPath), 'log');

  if (!existsSync(binaryPath)) {
    throw new Error(`c8run binary not found at ${binaryPath}`);
  }

  const markerFile = join(config.cacheDir, ACTIVE_MARKER_FILE);
  const versionFile = join(config.cacheDir, VERSION_MARKER_FILE);
  const portFile = join(config.cacheDir, PORT_MARKER_FILE);

  if (existsSync(markerFile)) {
    // Check whether actual cluster processes are still alive.
    // If they are, refuse to start a second instance.
    // If not, the marker is stale (e.g. crash, WSL restart, force-kill)
    // — clean it up automatically and proceed with the start.
    if (hasRunningClusterPidfiles(config.cacheDir)) {
      logger.warn('A cluster appears to be running already.');
      if (existsSync(versionFile)) {
        const runningVersion = readFileSync(versionFile, 'utf-8').trim();
        if (runningVersion) {
          logger.info(`Detected running version marker: ${runningVersion}`, { essential: true });
        }
      }
      logger.info(
        `Use "c8ctl cluster stop" to stop it first.${stalePidfileHint(config.cacheDir)}`,
        { essential: true },
      );
      return;
    }

    // Stale marker — no live processes found. Clean up and continue.
    logger.warn('Found stale cluster marker (no running processes detected). Cleaning up.');
    if (existsSync(markerFile)) rmSync(markerFile);
    if (existsSync(versionFile)) rmSync(versionFile);
    rmSync(portFile, { force: true });
  } else if (hasRunningClusterPidfiles(config.cacheDir)) {
    // No active marker, but a live process is still tracked — typically an
    // orphan recorded only in the durable cache-root PID record after its
    // install dir was replaced/removed (#560). Refuse rather than launch a
    // second instance: a successful start would overwrite the record with a
    // fresh snapshot (losing the orphan's PID), and on the default ports it
    // would collide with the still-running process. Preserve the record so
    // "c8ctl cluster stop" can still find and reap the orphan.
    logger.warn(
      'A cluster process appears to be running already (no active marker, but a live tracked process was found).',
    );
    const record = readRunningClusterRecord(config.cacheDir);
    if (record?.version) {
      logger.info(`Detected running version from the durable PID record: ${record.version}`, { essential: true });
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

  // Persist the chosen port BEFORE spawning c8run. If c8ctl is interrupted
  // while the launcher is still running (SIGINT/SIGTERM, crash), c8run's
  // `.process` pidfiles can remain live without the success/failure writes
  // below ever running — and `cluster status` reads the recorded port whenever
  // tracked processes survive. Without this early write, recovery status would
  // advertise the default port for a cluster actually serving on the custom
  // one.
  writeFileSync(portFile, String(port));

  // c8run passes its environment to every Java process it launches. An
  // inherited SERVER_PORT would therefore move the bundled Connectors runtime
  // onto the Camunda port as well (port clash) — use --port instead. On Windows
  // the variable name is case-insensitive, so the exclusion must be too.
  const launchEnv = buildC8RunLaunchEnv(resolveLocalStoreEnv(process.env, process.cwd()));
  const proc = spawn(binaryPath, ['start', ...startArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: dirname(binaryPath),
    env: { ...launchEnv, C8RUN_CLI_NAME },
  });

  if (typeof proc.pid !== 'number') {
    // spawn() reports this failure via an async 'error' event. Wait for it so
    // the actionable OS error is logged before the process exits.
    const spawnError = await new Promise((resolve) => {
      proc.once('error', resolve);
    });
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      rmSync(portFile, { force: true });
    }
    logger.error(`Failed to spawn c8run: ${spawnError.message}`);
    logger.error('Failed to start cluster process: no PID received from c8run.');
    logger.error(`Check logs in: ${logDir}`);
    logger.info(`Print logs with: cat "${logDir}"/*.log`, { essential: true });
    await flushStartHints(config);
    process.exit(1);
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
  let exitCode = null;
  let exitSignal = null;

  try {
    await new Promise((resolve, reject) => {
      proc.on('error', (err) => {
        reject(new Error(`Failed to spawn c8run: ${err.message}`));
      });
      proc.on('close', (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        resolve();
      });
    });
  } catch (error) {
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      rmSync(portFile, { force: true });
    }
    throw error;
  }

  if (exitCode !== 0) {
    // A failed tenant probe leaves healthy engines alive; preserve their identity
    // for stop/status even if the installation directory is subsequently replaced.
    try {
      recordRunningClusterPids(config, { skipEmpty: true, startupFailed: true });
      // Persist the port for the survivors too: the success-only marker write
      // below never runs on this path, so without it a failed custom-port
      // start would leave status reporting the default port for processes
      // that actually serve on the custom one.
      writeFileSync(portFile, String(port));
    } catch (error) {
      logger.warn(`Could not record surviving cluster processes: ${formatErrorWithCause(error)}. Use "c8ctl cluster stop" while the installation is still present.`);
    }
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      rmSync(portFile, { force: true });
    }
    if (startupOutput.trim()) {
      logger.error(`c8run output:\n${startupOutput.trim()}`);
    }
    if (startArgs.length > 0 && /flag provided but not defined: -physical-tenants/.test(startupOutput)) {
      logger.error('This cached c8run build lacks --physical-tenants. Install a Camunda 8.10+ build containing physical-tenant CLI support with "c8ctl cluster install 8.10".');
    }
    if (/flag provided but not defined: -port\b/.test(startupOutput)) {
      logger.error('This cached c8run build does not support --port. Install a newer Camunda 8 Run build (for example "c8ctl cluster install 8.10") or start without --port.');
    }
    logger.error(
      `c8run start exited with code ${exitCode ?? 'unknown'}${exitSignal ? ` (signal: ${exitSignal})` : ''}. Cluster will not be marked as running.`,
    );
    await flushStartHints(config);
    process.exit(typeof exitCode === 'number' && exitCode > 0 ? exitCode : 1);
  }

  logger.info('Cluster process launched, waiting for cluster to be ready...');

  const isReady = await waitForClusterReady();

  if (isReady) {
    // Publish the durable PID record BEFORE the active marker. If c8ctl is
    // interrupted between these writes, a record-without-marker is recoverable
    // (status/stop still see the live process via the record), whereas a
    // marker-without-record would let the stale-marker cleanup path drop the
    // markers and leave the process orphaned with no handle to reap it (#560).
    //
    // The record write is nevertheless best-effort: if it throws (e.g. the
    // cache root is unwritable / disk full), we must NOT abort here and leave a
    // just-started, healthy cluster with NEITHER a record NOR markers — that
    // strands it for both `status` and `stop`. The install dir still exists at
    // this point, so the markers + c8run's own `.process` pidfiles keep the
    // cluster fully trackable and stoppable; only the extra orphan-recovery
    // handle (needed later, if the dir is removed) is missing, which we warn on.
    try {
      recordRunningClusterPids(config);
    } catch (error) {
      logger.warn(
        `Could not persist the durable cluster PID record (${
          error instanceof Error ? error.message : String(error)
        }); the cluster is still tracked via its markers and pidfiles.`,
      );
    }
    writeFileSync(markerFile, 'running');
    writeFileSync(versionFile, config.version);
    writeFileSync(portFile, String(port));
    printSummary(startupOutput, config.version, port);
  } else {
    // Readiness can fail even after c8run exits successfully. Retain the same
    // recovery handle as a nonzero launcher exit before reporting failure.
    try {
      recordRunningClusterPids(config, { skipEmpty: true, startupFailed: true });
      // Persist the port for the survivors too (same reason as the nonzero
      // launcher exit path above): without it, status would report the
      // default port for processes serving on the custom one.
      writeFileSync(portFile, String(port));
    } catch (error) {
      logger.warn(`Could not record surviving cluster processes: ${formatErrorWithCause(error)}. Use "c8ctl cluster stop" while the installation is still present.`);
    }
    if (!hasRunningClusterPidfiles(config.cacheDir)) {
      rmSync(portFile, { force: true });
    }
    logger.error(
      'Cluster failed to start within timeout.',
    );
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
    return Boolean(error && error.code === 'EPERM');
  }
}

/**
 * A best-effort, platform-native "start signature" for a PID — enough to tell
 * the ORIGINAL process apart from an unrelated one that reused the same numeric
 * PID after the original exited. Returns a stable string, or null when the
 * platform/environment gives us nothing to fingerprint with (in which case
 * callers fall back to a liveness-only check). Never throws.
 */
/**
 * True on platforms where `processStartSignature()` can produce a real
 * fingerprint (Linux, macOS/BSD, Windows). On any other platform no PID can be
 * fingerprinted, so callers must degrade to a liveness-only reuse guard rather
 * than dropping otherwise-trackable PIDs (#560).
 */
export function platformSupportsProcessSignature() {
  const platform = osPlatform();
  return (
    platform === 'linux' ||
    platform === 'darwin' ||
    platform.endsWith('bsd') ||
    platform === 'win32'
  );
}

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
      const fields = stat.slice(rparen + 1).trim().split(/\s+/);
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
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
            `if ($p) { $p.CreationDate.ToString('o') }`,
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

function getProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  const platform = osPlatform();
  try {
    if (platform === 'linux') {
      const commandLine = readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
        .split('\0');
      if (commandLine.at(-1) === '') {
        commandLine.pop();
      }
      return commandLine.length ? commandLine : null;
    }
    if (platform === 'darwin' || platform.endsWith('bsd')) {
      const commandLine = execFileSync(
        'ps',
        ['-o', 'command=', '-p', String(pid)],
        { encoding: 'utf-8', timeout: 3000 },
      ).trim();
      return commandLine || null;
    }
    if (platform === 'win32') {
      const commandLine = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
            'if ($p) { $p.CommandLine }',
        ],
        { encoding: 'utf-8', timeout: 10000 },
      ).trim();
      return commandLine || null;
    }
  } catch {
    // Failure to inspect a process is not proof that it belongs to c8run.
  }
  return null;
}

function getProcessExecutablePath(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  const platform = osPlatform();
  try {
    if (platform === 'linux') {
      return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
    }
    if (platform === 'darwin' || platform.endsWith('bsd')) {
      const output = execFileSync(
        'lsof',
        ['-a', '-p', String(pid), '-d', 'txt', '-Fn'],
        { encoding: 'utf-8', timeout: 3000 },
      );
      return /^n(.+)$/m.exec(output)?.[1]?.trim() || null;
    }
    if (platform === 'win32') {
      const output = execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
            'if ($p) { $p.ExecutablePath }',
        ],
        { encoding: 'utf-8', timeout: 10000 },
      ).trim();
      return output || null;
    }
  } catch {
    // Without the OS executable image, command-line text cannot prove ownership.
  }
  return null;
}

function findCommandLinePathMatch(commandLine, path) {
  const expected = stripTrailingSlashes(normalizeProcessPath(resolve(path)));
  const actual = normalizeProcessPath(commandLine);
  let index = actual.indexOf(expected);

  while (index !== -1) {
    const previous = actual[index - 1];
    const next = actual[index + expected.length];
    // BSD ps can flatten argv; paths after JVM options are not classpath evidence.
    const hasJvmOptionBeforePath =
      /(?:^|\s)-{1,2}[A-Za-z]/.test(actual.slice(0, index));
    if (
      (previous === undefined || /[\s"':;]/.test(previous)) &&
      (next === undefined || /[\s"'/:,*;]/.test(next)) &&
      !hasJvmOptionBeforePath
    ) {
      return { start: index, end: index + expected.length };
    }
    index = actual.indexOf(expected, index + 1);
  }

  return null;
}

function originalOffsetForNormalizedProcessPath(value, normalizedOffset) {
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (normalizeProcessPath(value.slice(0, middle)).length < normalizedOffset) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function commandLineIncludesPath(commandLine, path) {
  return findCommandLinePathMatch(commandLine, path) !== null;
}

function normalizeProcessPath(value) {
  const normalized = value.replace(/\\/g, '/');
  return osPlatform() === 'win32' ? normalized.toLowerCase() : normalized;
}

function commandLineArgumentMatchesPath(argument, expected) {
  return (
    stripTrailingSlashes(
      normalizeProcessPath(argument.replace(/^["']+|["']+$/g, '')),
    ) === expected
  );
}

function commandLineStartsWithPath(commandLine, expected) {
  const actual = normalizeProcessPath(commandLine.trimStart()).replace(
    /^["']+/,
    '',
  );
  if (!actual.startsWith(expected)) {
    return false;
  }
  return (
    actual.length === expected.length ||
    /["'\s&|;]/.test(actual[expected.length])
  );
}

function readCommandLineArgument(commandLine) {
  const match = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(commandLine);
  if (!match) {
    return null;
  }
  return {
    argument: match[1] ?? match[2] ?? match[3],
    end: match[0].length,
  };
}

function commandLineExecutableName(argument) {
  return argument.replace(/\\/g, '/').split('/').at(-1).toLowerCase();
}

function commandLineAfterCmdOption(commandLine) {
  let remainder = commandLine.trimStart();
  while (remainder) {
    const parsed = readCommandLineArgument(remainder);
    if (!parsed) {
      return null;
    }
    const option = parsed.argument.toLowerCase();
    const next = remainder.slice(parsed.end);
    if (option === '/c' || option === '/k') {
      return next;
    }
    if (!option.startsWith('/')) {
      return null;
    }
    remainder = next.trimStart();
  }
  return null;
}

function commandLineStartsWithScriptPath(commandLine, expected) {
  if (commandLineStartsWithPath(commandLine, expected)) {
    return true;
  }
  const parsed = readCommandLineArgument(commandLine);
  if (!parsed) {
    return false;
  }
  if (commandLineArgumentMatchesPath(parsed.argument, expected)) {
    return true;
  }
  if (['-c', '-lc', '-ec'].includes(parsed.argument.toLowerCase())) {
    return commandLineStartsWithPath(
      commandLine.slice(parsed.end),
      expected,
    );
  }
  return false;
}

function commandLineIncludesArgumentPath(
  commandLine,
  path,
  { allowArgv0 = true } = {},
) {
  const expected = stripTrailingSlashes(normalizeProcessPath(resolve(path)));
  if (Array.isArray(commandLine)) {
    if (
      commandLine.length === 0 ||
      commandLine[0] === undefined
    ) {
      return false;
    }
    if (
      allowArgv0 &&
      commandLineArgumentMatchesPath(commandLine[0], expected)
    ) {
      return true;
    }

    const executableName = commandLineExecutableName(commandLine[0]);
    if (executableName === 'cmd' || executableName === 'cmd.exe') {
      const optionIndex = commandLine.findIndex(
        (argument, index) => index > 0 && /^\/[ck]$/i.test(argument),
      );
      return (
        optionIndex !== -1 &&
        commandLineStartsWithPath(
          commandLine.slice(optionIndex + 1).join(' '),
          expected,
        )
      );
    }
    if (['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(executableName)) {
      return (
        commandLineArgumentMatchesPath(commandLine[1] ?? '', expected) ||
        commandLineStartsWithScriptPath(
          commandLine.slice(1).join(' '),
          expected,
        )
      );
    }
    return false;
  }

  if (allowArgv0 && commandLineStartsWithPath(commandLine, expected)) {
    return true;
  }
  const firstArgument = readCommandLineArgument(commandLine);
  if (!firstArgument) {
    return false;
  }
  if (
    allowArgv0 &&
    commandLineArgumentMatchesPath(firstArgument.argument, expected)
  ) {
    return true;
  }

  const executableName = commandLineExecutableName(firstArgument.argument);
  const remainder = commandLine.slice(firstArgument.end);
  if (executableName === 'cmd' || executableName === 'cmd.exe') {
    const command = commandLineAfterCmdOption(remainder);
    return command !== null && commandLineStartsWithPath(command, expected);
  }
  if (['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(executableName)) {
    return commandLineStartsWithScriptPath(remainder, expected);
  }
  return false;
}

function componentLauncherPathMatches(
  commandLine,
  componentBin,
  { allowArgv0 = true } = {},
) {
  return (
    commandLineIncludesArgumentPath(commandLine, componentBin, {
      allowArgv0,
    }) ||
    commandLineIncludesArgumentPath(commandLine, `${componentBin}.bat`, {
      allowArgv0,
    })
  );
}

function isInsideQuotedCommandLine(commandLine, position) {
  let quote = null;
  for (let index = 0; index < position; index += 1) {
    const character = commandLine[index];
    if (character !== '"' && character !== "'") {
      continue;
    }

    let backslashCount = 0;
    for (
      let previous = index - 1;
      previous >= 0 && commandLine[previous] === '\\';
      previous -= 1
    ) {
      backslashCount += 1;
    }
    if (backslashCount % 2 !== 0) {
      continue;
    }

    if (quote === character) {
      quote = null;
    } else if (quote === null) {
      quote = character;
    }
  }
  return quote !== null;
}

function findCommandLineMatchOutsideQuotes(commandLine, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  for (const match of commandLine.matchAll(globalPattern)) {
    if (
      match.index !== undefined &&
      !isInsideQuotedCommandLine(commandLine, match.index)
    ) {
      return match;
    }
  }
  return null;
}

function findLastCommandLineMatchOutsideQuotes(commandLine, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  let lastMatch = null;
  for (const match of commandLine.matchAll(globalPattern)) {
    if (
      match.index !== undefined &&
      !isInsideQuotedCommandLine(commandLine, match.index)
    ) {
      lastMatch = match;
    }
  }
  return lastMatch;
}

const JAVA_CLASSPATH_OPTIONS = new Set(['-cp', '-classpath', '--class-path']);
const JAVA_OPTIONS_WITH_ARGUMENTS = new Set([
  ...JAVA_CLASSPATH_OPTIONS,
  '-p',
  '--module-path',
  '--upgrade-module-path',
  '--limit-modules',
  '--add-modules',
  '--add-exports',
  '--add-opens',
  '--add-reads',
  '--patch-module',
  '--enable-native-access',
  '--system',
]);

function isJavaLaunchModeOption(argument) {
  return (
    argument === '-jar' ||
    argument === '-m' ||
    argument === '--module' ||
    argument.startsWith('--module=') ||
    argument.startsWith('-m=') ||
    argument === '--source' ||
    argument.startsWith('--source=')
  );
}

function isJavaExecutable(commandLine) {
  const firstArgument = Array.isArray(commandLine)
    ? commandLine[0]
    : (
        /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(commandLine) || []
      ).slice(1).find(Boolean);
  if (!firstArgument) {
    return false;
  }
  const executableName = firstArgument
    .replace(/\\/g, '/')
    .split('/')
    .at(-1)
    .toLowerCase();
  return /^javaw?(?:\.exe)?$/.test(executableName);
}

function isJavaExecutableImagePath(executablePath) {
  if (typeof executablePath !== 'string') {
    return false;
  }
  const executableName = basename(executablePath.replace(/\\/g, '/')).toLowerCase();
  return /^javaw?(?:\.exe)?$/.test(executableName);
}

function isSupportedScriptInterpreterImagePath(executablePath) {
  if (typeof executablePath !== 'string') {
    return false;
  }
  const executableName = basename(executablePath.replace(/\\/g, '/')).toLowerCase();
  if (osPlatform() === 'win32') {
    return executableName === 'cmd' || executableName === 'cmd.exe';
  }
  return ['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(executableName);
}

function findJavaClassLaunch(commandLine) {
  let classpath;
  for (let index = 1; index < commandLine.length; index += 1) {
    const argument = commandLine[index];
    if (JAVA_CLASSPATH_OPTIONS.has(argument)) {
      classpath = commandLine[index + 1];
      index += 1;
      continue;
    }
    if (argument.startsWith('--class-path=')) {
      classpath = argument.slice('--class-path='.length);
      continue;
    }
    if (isJavaLaunchModeOption(argument)) {
      return null;
    }
    if (JAVA_OPTIONS_WITH_ARGUMENTS.has(argument)) {
      index += 1;
      continue;
    }
    if (argument.startsWith('-')) {
      continue;
    }
    return { classpath, mainClass: argument };
  }
  return null;
}

function hasEarlierJavaLaunchArgument(commandLine) {
  const argumentsList = commandLine.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index].replace(/^(['"])(.*)\1$/, '$2');
    if (isJavaLaunchModeOption(argument)) {
      return true;
    }
    if (JAVA_OPTIONS_WITH_ARGUMENTS.has(argument)) {
      index += 1;
      continue;
    }
    if (argument.startsWith('-')) {
      continue;
    }
    return true;
  }
  return false;
}

function findFirstJavaLaunchArgument(commandLine) {
  const argumentsList = commandLine.matchAll(/"[^"]*"|'[^']*'|\S+/g);
  let skipNext = false;
  for (const match of argumentsList) {
    const rawArgument = match[0];
    const argument = rawArgument.replace(/^(['"])(.*)\1$/, '$2');
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (isJavaLaunchModeOption(argument)) {
      return null;
    }
    if (JAVA_OPTIONS_WITH_ARGUMENTS.has(argument)) {
      skipNext = true;
      continue;
    }
    if (argument.startsWith('-')) {
      continue;
    }
    return { argument, index: match.index };
  }
  return null;
}

function hasAmbiguousJavaArgumentsAfterMainClass(commandLine, mainClassIndex) {
  const argumentsAfterMainClass =
    commandLine.slice(mainClassIndex).match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return argumentsAfterMainClass.slice(1).some((rawArgument) => {
    const argument = rawArgument.replace(/^(['"])(.*)\1$/, '$2');
    return (
      isJavaLaunchModeOption(argument) ||
      JAVA_OPTIONS_WITH_ARGUMENTS.has(argument) ||
      /^-(?:D|X|agentlib:|agentpath:|javaagent:)/.test(argument) ||
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(argument)
    );
  });
}

function matchesJavaMainClass(argument, mainClassPattern) {
  const match = mainClassPattern.exec(argument);
  return match !== null && match[0] === argument;
}

function commandLineIncludesJavaClasspath(
  commandLine,
  classpathPath,
  mainClassPattern,
) {
  if (Array.isArray(commandLine)) {
    if (!isJavaExecutable(commandLine)) {
      return false;
    }
    const launch = findJavaClassLaunch(commandLine);
    return Boolean(
      launch &&
        launch.mainClass &&
        matchesJavaMainClass(launch.mainClass, mainClassPattern) &&
        launch.classpath &&
        !launch.classpath.startsWith('-') &&
        commandLineIncludesPath(launch.classpath, classpathPath),
    );
  }

  if (!isJavaExecutable(commandLine)) {
    return false;
  }
  const classpathOption = findLastCommandLineMatchOutsideQuotes(
    commandLine,
    /(?:^|\s)(?:-cp|-classpath|--class-path)(?:\s+|=)/,
  );
  if (!classpathOption || classpathOption.index === undefined) {
    return false;
  }
  if (
    hasEarlierJavaLaunchArgument(
      commandLine.slice(
        /^\s*(?:"[^"]*"|'[^']*'|\S+)\s*/.exec(commandLine)?.[0].length || 0,
        classpathOption.index,
      ),
    )
  ) {
    return false;
  }

  const classpathStart = classpathOption.index + classpathOption[0].length;
  const classpathAndOptions = commandLine.slice(classpathStart);
  const classpathMatch = findCommandLinePathMatch(
    classpathAndOptions,
    classpathPath,
  );
  if (classpathMatch === null) {
    return false;
  }
  const normalizedClasspathAndOptions =
    normalizeProcessPath(classpathAndOptions);
  const classpathPrefix = normalizedClasspathAndOptions.slice(
    0,
    classpathMatch.start,
  );
  if (
    /\s/.test(classpathPrefix) ||
    /(?:^|[\s"'/:;])\/?-D[^/\s:=;]+[:=]/i.test(classpathPrefix)
  ) {
    return false;
  }
  const argumentsAfterClasspath = classpathAndOptions
    .slice(
      originalOffsetForNormalizedProcessPath(
        classpathAndOptions,
        classpathMatch.end,
      ),
    )
    .replace(/^[/\\*:;][^\s]*\s*/, '')
    .replace(/^["']\s*/, '');
  const launch = findFirstJavaLaunchArgument(argumentsAfterClasspath);
  if (!launch || !matchesJavaMainClass(launch.argument, mainClassPattern)) {
    return false;
  }
  const platform = osPlatform();
  // BSD `ps` flattens argv; later JVM arguments can be hidden behind custom argv[0].
  if (
    (platform === 'darwin' || platform.endsWith('bsd')) &&
    hasAmbiguousJavaArgumentsAfterMainClass(
      argumentsAfterClasspath,
      launch.index,
    )
  ) {
    return false;
  }
  const hasJvmPropertyBeforeMainClass = findCommandLineMatchOutsideQuotes(
    argumentsAfterClasspath.slice(0, launch.index),
    /(?:^|\s)-D(?:[^\s=]+)?(?:=|\s|$)/,
  );
  return !hasJvmPropertyBeforeMainClass;
}

function commandLineIncludesConnectorsClasspath(commandLine, installDir) {
  return commandLineIncludesJavaClasspath(
    commandLine,
    join(installDir, '*'),
    /(?:^|\s)(?:io\.camunda\.connector\.runtime\.app\.ConnectorRuntimeApplication|org\.springframework\.boot\.loader(?:\.launch)?\.PropertiesLauncher)(?=\s|$)/,
  );
}

function commandLineIncludesCamundaClasspath(commandLine, componentDir) {
  // Windows PID files include Java descendants whose command lines omit camunda.bat.
  return commandLineIncludesJavaClasspath(
    commandLine,
    join(componentDir, 'lib'),
    /(?:^|\s)(?:io\.camunda\.[\w.$]+|org\.springframework\.boot\.loader(?:\.launch)?\.PropertiesLauncher)(?=\s|$)/,
  );
}

function pidfileInstallDirs(entry) {
  const installDirs = [dirname(entry.path), dirname(dirname(entry.path))];
  // Launchers report symlink-resolved paths (macOS /tmp is /private/tmp).
  for (const installDir of [...installDirs]) {
    try {
      const realInstallDir = realpathSync(installDir);
      if (!installDirs.includes(realInstallDir)) {
        installDirs.push(realInstallDir);
      }
    } catch {
      // A missing install dir has no resolved alias.
    }
  }
  return installDirs;
}

function hasCommandLineProperty(commandLine, name, value) {
  const expected = normalizeProcessPath(`-D${name}=${value}`);
  if (Array.isArray(commandLine)) {
    return commandLine.some(
      (argument) => normalizeProcessPath(argument) === expected,
    );
  }
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    findCommandLineMatchOutsideQuotes(
      normalizeProcessPath(commandLine),
      new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`),
    ) !== null
  );
}

// c8run's Camunda launch script passes the JVM its own PID and component home.
// A reused PID cannot carry both, so this proves ownership even when flattened
// `ps` output makes the classpath and JVM options ambiguous.
function commandLineIncludesCamundaLaunchIdentity(commandLine, pid, componentDir) {
  return (
    Number.isInteger(pid) &&
    hasCommandLineProperty(commandLine, 'app.pid', String(pid)) &&
    hasCommandLineProperty(commandLine, 'app.home', componentDir)
  );
}

export function commandLineIncludesClusterLauncher(commandLine, entry, version) {
  const processName = basename(entry.path, '.process');
  const component =
    processName === 'camunda' || processName.startsWith('camunda-')
      ? 'camunda-zeebe'
      : processName.startsWith('connectors')
        ? 'connectors'
        : processName;
  const executable = component === 'camunda-zeebe' ? 'camunda' : component;
  const installDirs = pidfileInstallDirs(entry);

  return installDirs.some((installDir) => {
    const installDirName = basename(installDir);
    const installedVersion = installDirName.startsWith('c8run-')
      ? installDirName.slice('c8run-'.length)
      : version;
    const componentDir = join(installDir, `${component}-${installedVersion}`);
    const componentBin = join(componentDir, 'bin', executable);
    if (componentLauncherPathMatches(commandLine, componentBin)) {
      return true;
    }

    return (
      component === 'connectors' &&
      commandLineIncludesConnectorsClasspath(commandLine, installDir)
    ) || (
      component === 'camunda-zeebe' &&
      commandLineIncludesCamundaClasspath(commandLine, componentDir)
    );
  });
}

export function processExecutableMatchesClusterLauncher(
  executablePath,
  commandLine,
  entry,
  version,
) {
  if (typeof executablePath !== 'string') {
    return false;
  }
  const processName = basename(entry.path, '.process');
  const component =
    processName === 'camunda' || processName.startsWith('camunda-')
      ? 'camunda-zeebe'
      : processName.startsWith('connectors')
        ? 'connectors'
        : processName;
  const installDirs = pidfileInstallDirs(entry);

  if (isJavaExecutableImagePath(executablePath)) {
    if (typeof commandLine !== 'string' && !Array.isArray(commandLine)) {
      return false;
    }
    return installDirs.some((installDir) => {
      const installDirName = basename(installDir);
      const installedVersion = installDirName.startsWith('c8run-')
        ? installDirName.slice('c8run-'.length)
        : version;
      const componentDir = join(installDir, `${component}-${installedVersion}`);
      return (
        (component === 'connectors' &&
          commandLineIncludesConnectorsClasspath(commandLine, installDir)) ||
        (component === 'camunda-zeebe' &&
          (commandLineIncludesCamundaClasspath(commandLine, componentDir) ||
            commandLineIncludesCamundaLaunchIdentity(
              commandLine,
              entry.pid,
              componentDir,
            )))
      );
    });
  }

  if (isSupportedScriptInterpreterImagePath(executablePath)) {
    if (typeof commandLine !== 'string' && !Array.isArray(commandLine)) {
      return false;
    }
    return installDirs.some((installDir) => {
      const installDirName = basename(installDir);
      const installedVersion = installDirName.startsWith('c8run-')
        ? installDirName.slice('c8run-'.length)
        : version;
      const componentDir = join(installDir, `${component}-${installedVersion}`);
      const executable = component === 'camunda-zeebe' ? 'camunda' : component;
      return componentLauncherPathMatches(
        commandLine,
        join(componentDir, 'bin', executable),
        { allowArgv0: false },
      );
    });
  }

  const actualPath = stripTrailingSlashes(
    normalizeProcessPath(resolve(executablePath)),
  );
  return installDirs.some((installDir) => {
    const installDirName = basename(installDir);
    const installedVersion = installDirName.startsWith('c8run-')
      ? installDirName.slice('c8run-'.length)
      : version;
    const componentDir = join(installDir, `${component}-${installedVersion}`);
    const executable = component === 'camunda-zeebe' ? 'camunda' : component;
    const expectedPath = stripTrailingSlashes(
      normalizeProcessPath(resolve(componentDir, 'bin', executable)),
    );
    return actualPath === expectedPath;
  });
}

function recordedPidStatus(pid, signature) {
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
    return platformSupportsProcessSignature() ? 'stale' : 'live';
  }
  const current = processStartSignature(pid);
  if (current === null) {
    // Unknown identity stays visible to status/stop, but is never signalable.
    return platformSupportsProcessSignature() ? 'unknown' : 'live';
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

function collectPidfileEntries(cacheDir, { version } = {}) {
  const pidfiles = [];
  if (!existsSync(cacheDir)) {
    return pidfiles;
  }

  let versionDirs;
  if (version) {
    versionDirs = [
      { version, path: join(cacheDir, `c8run-${version}`) },
    ];
  } else {
    versionDirs = readdirSync(cacheDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('c8run-'))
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
    if (error?.code === 'ENOENT') return;
    throw error;
  }

  const pids = parsePidfilePids(contents);
  if (!pids.includes(pid)) {
    return;
  }

  // Keep the process-tree entries that are still live when pruning a stale PID.
  const remainingPids = pids.filter(
    (candidate) => candidate !== pid && isPidAlive(candidate),
  );
  if (remainingPids.length === 0) {
    rmSync(path, { force: true });
    return;
  }

  try {
    writeFileSync(path, remainingPids.join('\n'));
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
}

function livePidfileEntries(
  cacheDir,
  { version, knownSignatures = new Map(), retireStale = false } = {},
) {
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
      signatureChecks.set(
        key,
        recordedPidStatus(entry.pid, recordedSignature) !== 'stale',
      );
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

function revalidatePidfileAttempt(
  cacheDir,
  version,
  pidfileAttempt,
  previousSignatures,
  record,
) {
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
      const recordedIdentity = pidfileRecordIdentity(record, version, entry.pid);
      const recordedSignature = recordedIdentity.signature;
      const signature = recordedSignature ?? processStartSignature(entry.pid);
      pidfileAttempt.set(entry.pid, {
        signature,
        recordedSignature,
        recordedOwnership: recordedIdentity.recordedOwnership,
      });
      previousSignatures.set(entry.pid, recordedSignature ?? signature);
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
        identity.recordedSignature ??
        identity.signature ??
        pidfileRecordIdentity(record, version, pid).signature;
      if (typeof expectedSignature !== 'string') {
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

function hasUnverifiablePidfileOwnership(cacheDir, version, pidfileAttempt) {
  for (const entry of collectPidfileEntries(cacheDir, { version })) {
    if (!isPidAlive(entry.pid)) {
      continue;
    }
    if (pidfileAttempt.get(entry.pid)?.recordedOwnership) {
      continue;
    }
    const executablePath = getProcessExecutablePath(entry.pid);
    const commandLine = getProcessCommandLine(entry.pid);
    if (
      !processExecutableMatchesClusterLauncher(
        executablePath,
        commandLine,
        entry,
        version,
      )
    ) {
      return true;
    }
  }
  return false;
}

function getPidRecordPath(cacheDir) {
  return join(cacheDir, PID_RECORD_FILE);
}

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
      (signature !== null &&
        signature !== undefined &&
        (typeof signature !== 'string' || !signature))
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
        survivor.signalable === true &&
        (!platformSupportsProcessSignature() || typeof signature === 'string'),
    });
  }
  return clean;
}

/**
 * Read the durable running-cluster PID record (see PID_RECORD_FILE). Returns
 * `{ version, pids }` or null when absent/unparseable. This record lives at
 * the cache root, so it survives a running version's install dir being
 * replaced or deleted — the case that otherwise orphans the process (#560).
 */
export function readRunningClusterRecord(cacheDir) {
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
  const pids = Array.isArray(parsed.pids)
    ? parsed.pids.filter((pid) => Number.isInteger(pid) && pid > 0)
    : [];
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
    ...(parsed.startupFailed === true ? { startupFailed: true } : {}),
  };
}

/** Persist the durable running-cluster PID record. */
export function writeRunningClusterRecord(
  cacheDir,
  { version, pids, signatures, pidfileSurvivors, startupFailed },
) {
  mkdirSync(cacheDir, { recursive: true });
  const cleanPids = Array.isArray(pids)
    ? [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))]
    : [];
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

// A pidfile whose PID was reused by an unrelated process blocks start and stop
// fail-closed; name the files to remove once the user has checked the PID.
function stalePidfileHint(cacheDir, pids) {
  const isListed = (pid) => !pids || pids.includes(pid);
  const files = collectPidfileEntries(cacheDir)
    .filter((entry) => isListed(entry.pid) && isPidAlive(entry.pid))
    .map((entry) => `${entry.path} (PID ${entry.pid})`);
  const record = readRunningClusterRecord(cacheDir);
  if (
    liveUnverifiedPidfileSurvivors(cacheDir).some(isListed) &&
    !record?.pids.some(isPidAlive)
  ) {
    files.push(getPidRecordPath(cacheDir));
  }
  const unique = [...new Set(files)];
  return unique.length > 0
    ? ` If a PID no longer belongs to Camunda, delete: ${unique.join(', ')}.`
    : '';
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

function pidfileRecordIdentity(record, version, pid) {
  if (record?.version === version && record.pids.includes(pid)) {
    const signature = record.signatures?.[pid] ?? null;
    return {
      signature,
      recordedOwnership:
        !platformSupportsProcessSignature() || typeof signature === 'string',
    };
  }

  const survivors = record?.pidfileSurvivors ?? [];
  const survivor =
    survivors.find(
      (entry) =>
        entry.version === version && entry.pid === pid && entry.signalable,
    ) ??
    survivors.find((entry) => entry.version === version && entry.pid === pid);
  if (!survivor) {
    return { signature: null, recordedOwnership: false };
  }

  const signature = survivor.signature ?? null;
  return {
    signature,
    recordedOwnership:
      survivor.signalable === true &&
      (!platformSupportsProcessSignature() || typeof signature === 'string'),
  };
}

function pidfileValidationSignatures(record) {
  const signatures = new Map();
  if (!record) {
    return signatures;
  }
  for (const pid of record.pids) {
    signatures.set(
      pidfileIdentityKey(record.version, pid),
      record.signatures?.[pid],
    );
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
      !pidfileRecordIdentity(record, survivor.version, survivor.pid)
        .recordedOwnership &&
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
      if (
        !record?.signatures?.[survivor.pid] &&
        platformSupportsProcessSignature()
      ) {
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
  if (
    record &&
    liveRecordedPids(cacheDir).length === 0 &&
    livePidfileSurvivors(record).length === 0
  ) {
    clearRunningClusterRecord(cacheDir);
  }
}

/** The still-live PIDs from the durable running-cluster record. */
export function liveRecordedPids(cacheDir) {
  const record = readRunningClusterRecord(cacheDir);
  if (!record) {
    return [];
  }
  const livePids = new Set();
  for (const { pid, signature } of recordedClusterPidSignatures(record).values()) {
    if (recordedPidStatus(pid, signature) !== 'stale') {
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
export function recordRunningClusterPids(
  config,
  {
    signatureOf = processStartSignature,
    skipEmpty = false,
    startupFailed = false,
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
      const sig = captureSignature(pid, {
        signatureOf,
        attempts: signatureAttempts,
        retryDelayMs: signatureRetryDelayMs,
      });
      if (sig) {
        signatures[pid] = sig;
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
  writeRunningClusterRecord(config.cacheDir, { version: config.version, pids, signatures, startupFailed });
  return pids.length;
}

/**
 * True when an instance started from the given version is still running,
 * either via a live `.process` pidfile in its install dir or via the durable
 * PID record attributing a live process to that version.
 */
export function isVersionInstanceRunning(cacheDir, version) {
  const record = readRunningClusterRecord(cacheDir);
  const knownSignatures = record
    ? pidfileValidationSignatures(record)
    : new Map();
  if (
    livePidfileEntries(cacheDir, { version, knownSignatures }).length > 0
  ) {
    return true;
  }
  return Boolean(
    record &&
      ((record.version === version &&
        record.pids.some((pid) =>
          recordedPidStatus(pid, record.signatures?.[pid]) !== 'stale',
        )) ||
        livePidfileSurvivors(record).some(
          (survivor) => survivor.version === version,
        )),
  );
}

/**
 * Send SIGTERM to a PID, wait up to `graceMs` for it to exit, then SIGKILL.
 * Returns true once the process is confirmed gone.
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
  if (recordedPidIsLive(pid, signature)) {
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

export function hasRunningClusterPidfiles(cacheDir) {
  if (!existsSync(cacheDir)) {
    return false;
  }

  const record = readRunningClusterRecord(cacheDir);
  const knownSignatures = record
    ? pidfileValidationSignatures(record)
    : new Map();

  // Primary signal: c8run's own .process pidfiles inside the install dirs.
  if (livePidfileEntries(cacheDir, { knownSignatures }).length > 0) {
    return true;
  }

  // Fallback: the durable cache-root PID record. This still resolves after a
  // running version's install dir (and with it the .process pidfiles) has been
  // replaced or deleted, which would otherwise make c8ctl report the live
  // cluster as stopped and leave its process orphaned (#560).
  return (
    liveRecordedPids(cacheDir).length > 0 ||
    livePidfileSurvivors(record).length > 0
  );
}

export function hasLivePidfileProcesses(cacheDir, version, previousSignatures) {
  const currentPids = new Set(collectPidfilePids(cacheDir, { version }));

  for (const pid of previousSignatures.keys()) {
    if (!isPidAlive(pid)) {
      continue;
    }

    const previousSignature = previousSignatures.get(pid);
    if (!previousSignature) {
      return true;
    }

    const currentSignature = processStartSignature(pid);
    if (currentSignature === null || currentSignature === previousSignature) {
      return true;
    }
  }

  return [...currentPids].some(
    (pid) => !previousSignatures.has(pid) && isPidAlive(pid),
  );
}

function findPidfileSurvivors(attempts, cacheDir) {
  const candidates = [];
  const latestRecord = readRunningClusterRecord(cacheDir);
  const knownSignatures = latestRecord
    ? pidfileValidationSignatures(latestRecord)
    : new Map();
  for (const { version, processes } of attempts) {
    for (const [pid, identity] of processes) {
      const signature = identity.recordedSignature ?? identity.signature;
      const key = pidfileIdentityKey(version, pid);
      if (
        typeof signature === 'string' &&
        typeof knownSignatures.get(key) !== 'string'
      ) {
        knownSignatures.set(key, signature);
      }
    }
  }
  const currentVersions = existsSync(cacheDir)
    ? readdirSync(cacheDir, { withFileTypes: true })
        .filter(
          (entry) => entry.isDirectory() && entry.name.startsWith('c8run-'),
        )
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
    const currentSignature = currentPidfileKeys.has(key)
      ? currentSignatures.get(key)
      : processStartSignature(pid);
    if (
      identity.recordedSignature &&
      currentSignature &&
      currentSignature !== identity.recordedSignature
    ) {
      continue;
    }
    if (
      identity.signature &&
      currentSignature &&
      currentSignature !== identity.signature
    ) {
      continue;
    }

    // A pidfile-captured signature identifies a process but does not prove
    // cluster ownership. Only a previously trusted record makes it signalable.
    const signalable =
      identity.recordedOwnership &&
      (!platformSupportsProcessSignature() || Boolean(identity.recordedSignature));
    const survivor = {
      version,
      pid,
      signature:
        identity.recordedSignature ?? identity.signature ?? currentSignature ?? null,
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
    [...new Set([
      ...previousSignatures.keys(),
      ...collectPidfilePids(cacheDir, { version }),
    ])].some((pid) => isPidAlive(pid))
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
export async function waitForClusterExit(cacheDir, { timeoutMs = 60_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (hasRunningClusterPidfiles(cacheDir)) {
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
  return true;
}

export async function stopC8Run(
  config,
  debug = false,
  { timeoutMs = 60_000, purge = false } = {},
) {
  const logger = getLogger();
  const markerFile = join(config.cacheDir, ACTIVE_MARKER_FILE);
  const versionFile = join(config.cacheDir, VERSION_MARKER_FILE);
  const record = readRunningClusterRecord(config.cacheDir);
  const pidfileSignatures = record
    ? pidfileValidationSignatures(record)
    : new Map();
  const nonSignalableSurvivorSignatures = record
    ? nonSignalablePidfileSurvivorSignatures(record)
    : new Map();

  livePidfileEntries(config.cacheDir, {
    knownSignatures: pidfileSignatures,
    retireStale: true,
  });

  const markerExists = existsSync(markerFile);
  const clusterAppearsRunning = hasRunningClusterPidfiles(config.cacheDir);

  if (!markerExists && !clusterAppearsRunning) {
    // Nothing live to stop. Retire any stale record left by a crash/kill so its
    // dead PIDs cannot later be mistaken for this cluster (#560). No process is
    // serving, so the port record is stale too — drop it, otherwise a later
    // status would keep advertising the old custom port for a stopped cluster.
    clearStaleRunningClusterRecord(config.cacheDir);
    rmSync(join(config.cacheDir, PORT_MARKER_FILE), { force: true });
    logger.warn(
      'No cluster is currently running.',
    );
    return;
  }

  if (markerExists && !clusterAppearsRunning) {
    // Stale marker left behind (e.g. crash or forced kill). Clean up and
    // return early — there is nothing to stop.
    logger.warn(
      'Cluster marker file found, but no running cluster processes detected. Cleaning up stale marker.',
    );
    let staleVersion = null;
    if (existsSync(versionFile)) {
      const v = readFileSync(versionFile, 'utf-8').trim();
      if (v) staleVersion = v;
      rmSync(versionFile);
    }
    if (existsSync(markerFile)) {
      rmSync(markerFile);
    }
    rmSync(join(config.cacheDir, PORT_MARKER_FILE), { force: true });
    clearRunningClusterRecord(config.cacheDir);
    return staleVersion;
  }

  if (!markerExists && clusterAppearsRunning) {
    logger.warn(
      'Cluster marker file is missing, but running cluster processes were detected. Proceeding with stop.',
    );
  }

  const installedVersions = existsSync(config.cacheDir)
    ? readdirSync(config.cacheDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() && entry.name.startsWith('c8run-'),
        )
        .map((entry) => entry.name.slice('c8run-'.length))
        .sort()
    : [];
  const livePidfileVersions = installedVersions.filter((version) =>
    livePidfileEntries(config.cacheDir, {
      version,
      knownSignatures: pidfileSignatures,
    }).length > 0,
  );

  const versionsToTry = [];
  const markerVersion = existsSync(versionFile)
    ? readFileSync(versionFile, 'utf-8').trim()
    : '';
  let stoppedVersion = null;

  const addLiveVersion = (version) => {
    if (
      version &&
      livePidfileVersions.includes(version) &&
      !versionsToTry.includes(version)
    ) {
      versionsToTry.push(version);
    }
  };

  // Prefer the requested version, then the marker and durable record. If
  // neither identifies the live process, use the version whose pidfile does.
  addLiveVersion(config.version);
  addLiveVersion(markerVersion);
  addLiveVersion(record?.version);
  for (const version of livePidfileVersions) {
    addLiveVersion(version);
  }

  logger.info('Stopping Camunda 8 local cluster...');

  const pidfileAttempts = livePidfileVersions.map((version) => {
    const processes = new Map();
    for (const { pid } of livePidfileEntries(config.cacheDir, {
      version,
      knownSignatures: pidfileSignatures,
    })) {
      const signature = processStartSignature(pid);
      const recordedIdentity = pidfileRecordIdentity(record, version, pid);
      const recordedSignature = recordedIdentity.signature;
      if (signature || isPidAlive(pid)) {
        processes.set(pid, {
          signature,
          recordedSignature,
          recordedOwnership: recordedIdentity.recordedOwnership,
        });
      }
    }
    return { version, processes };
  });
  const pidfileAttemptsByVersion = new Map(
    pidfileAttempts.map(({ version, processes }) => [version, processes]),
  );

  let attempted = 0;
  let hadSuccessfulStop = false;
  let lastError;

  for (const version of versionsToTry) {
    // A pidfile can become stale between version discovery and execution. Keep
    // the process identity so an unrelated process that reused its PID cannot
    // make an idle c8run stop look successful.
    const pidfileAttempt =
      pidfileAttemptsByVersion.get(version) ?? new Map();
    const previousSignatures = new Map();
    for (const [pid, identity] of pidfileAttempt) {
      if (isPidAlive(pid)) {
        previousSignatures.set(
          pid,
          identity.recordedSignature ?? identity.signature,
        );
      }
    }
    for (const { pid } of livePidfileEntries(config.cacheDir, {
      version,
      knownSignatures: pidfileSignatures,
    })) {
      if (!isPidAlive(pid) || pidfileAttempt.has(pid)) {
        continue;
      }
      const signature = processStartSignature(pid);
      const recordedIdentity = pidfileRecordIdentity(record, version, pid);
      const recordedSignature = recordedIdentity.signature;
      pidfileAttempt.set(pid, {
        signature,
        recordedSignature,
        recordedOwnership: recordedIdentity.recordedOwnership,
      });
      previousSignatures.set(pid, recordedSignature ?? signature);
    }
    if (previousSignatures.size === 0) {
      continue;
    }
    const versionConfig = { cacheDir: config.cacheDir, version };
    let binaryPath;
    try {
      binaryPath = getC8RunBinaryPath(versionConfig);
    } catch {
      continue;
    }

    // c8run stop consumes every pidfile for a version, so do not pass it a
    // non-signalable survivor whose saved process identity cannot be checked.
    if (
      hasUnverifiablePidfileSurvivor(
        config.cacheDir,
        version,
        nonSignalableSurvivorSignatures,
      )
    ) {
      continue;
    }
    if (
      revalidatePidfileAttempt(
        config.cacheDir,
        version,
        pidfileAttempt,
        previousSignatures,
        record,
      )
    ) {
      continue;
    }
    if (
      hasUnverifiablePidfileOwnership(
        config.cacheDir,
        version,
        pidfileAttempt,
      )
    ) {
      continue;
    }
    if (
      previousSignatures.size === 0 ||
      livePidfileEntries(config.cacheDir, {
        version,
        knownSignatures: pidfileSignatures,
        retireStale: true,
      }).length === 0
    ) {
      continue;
    }

    attempted += 1;

    const { code: exitCode, signal: exitSignal, stdout: procStdout, stderr: procStderr } = await new Promise(
      (resolve, reject) => {
        const proc = spawn(binaryPath, ['stop'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: dirname(binaryPath),
        });

        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutLen = 0;
        let stderrLen = 0;
        const MAX_BUFFER = 64 * 1024; // 64 KB cap per stream

        proc.stdout?.on('data', (chunk) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
          if (debug) {
            process.stdout.write(text);
          }
          if (stdoutLen < MAX_BUFFER) {
            stdoutChunks.push(text);
            stdoutLen += text.length;
          }
        });
        proc.stderr?.on('data', (chunk) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
          if (debug) {
            process.stderr.write(text);
          }
          if (stderrLen < MAX_BUFFER) {
            stderrChunks.push(text);
            stderrLen += text.length;
          }
        });

        proc.on('close', (code, signal) =>
          resolve({
            code,
            signal,
            stdout: stdoutChunks.join(''),
            stderr: stderrChunks.join(''),
          }),
        );
        proc.on('error', reject);
      },
    ).catch((error) => {
      lastError = error instanceof Error ? error : new Error(String(error));
      return { code: -1, signal: null, stdout: '', stderr: '' };
    });

    if (exitCode === 0 || (exitCode === null && !exitSignal)) {
      if (
        !(await waitForPidfileProcessesExit(
          config.cacheDir,
          version,
          previousSignatures,
          { timeoutMs },
        ))
      ) {
        const candidatePids = new Set([
          ...previousSignatures.keys(),
          ...collectPidfilePids(config.cacheDir, { version }),
        ]);
        for (const pid of candidatePids) {
          if (!isPidAlive(pid) || pidfileAttempt.has(pid)) {
            continue;
          }
          const recordedIdentity = pidfileRecordIdentity(record, version, pid);
          pidfileAttempt.set(pid, {
            signature: previousSignatures.has(pid)
              ? previousSignatures.get(pid)
              : processStartSignature(pid),
            recordedSignature: recordedIdentity.signature,
            recordedOwnership: recordedIdentity.recordedOwnership,
          });
        }

        const purgeHint = purge
          ? ` Once they exit, run: c8ctl cluster purge ${markerVersion || record?.version || version}.`
          : '';
        lastError = new Error(
          `Stop command reported success, but c8run ${version} processes are still running.${purgeHint}`,
        );
        continue;
      }
      hadSuccessfulStop = true;
      stoppedVersion = version;
      break;
    } else if (exitCode === null && exitSignal) {
      lastError = new Error(
        `Stop command terminated by signal ${exitSignal}`,
      );
    } else if (exitCode !== -1) {
      const output = [procStdout, procStderr].filter(Boolean).join('\n');
      lastError = new Error(
        `Stop command failed with code ${exitCode}${output ? `:\n${output}` : ''}`,
      );
    }
  }

  const pidfileStopCandidates = [];
  for (const { version, processes } of pidfileAttempts) {
    for (const [pid, identity] of processes) {
      // A mismatched signature proves the numeric PID was reused.
      if (
        identity.recordedSignature &&
        identity.signature &&
        identity.recordedSignature !== identity.signature
      ) {
        continue;
      }
      pidfileStopCandidates.push({
        version,
        pid,
        signature:
          identity.recordedSignature ?? identity.signature ?? null,
      });
    }
  }
  const recordBeforeReaping = readRunningClusterRecord(config.cacheDir);
  const signaturesBeforeReaping = recordBeforeReaping
    ? recordedClusterPidSignatures(recordBeforeReaping)
    : new Map();
  const reaperCandidates = recordBeforeReaping
    ? [...signaturesBeforeReaping.values()].filter(({ pid, signature }) =>
        recordedPidIsLive(pid, signature),
      )
    : [];

  // Reap any cluster processes still alive after the c8run stop attempt(s).
  // In the orphan case (#560) the version's install dir — and with it the
  // .process pidfiles c8run's own stop relies on — was replaced or removed
  // while the process kept running, so `c8run stop` cannot see it. The durable
  // cache-root PID record lets us find and terminate the process directly.
  const reaped = await reapClusterProcesses(config.cacheDir);
  if (reaped > 0) {
    hadSuccessfulStop = true;
    logger.warn(
      `Terminated ${reaped} orphaned cluster process${reaped === 1 ? '' : 'es'} that c8run no longer tracked.`,
    );
  }

  const pidfileSurvivors = findPidfileSurvivors(pidfileAttempts, config.cacheDir);
  const latestRecord = readRunningClusterRecord(config.cacheDir);
  const recoveredPidfileSurvivors = mergePidfileSurvivors(
    latestRecord,
    pidfileSurvivors,
  );
  if (latestRecord || recoveredPidfileSurvivors.length > 0) {
    const version =
      latestRecord?.version ?? recoveredPidfileSurvivors[0]?.version;
    if (version) {
      writeRunningClusterRecord(config.cacheDir, {
        version,
        pids: latestRecord?.pids ?? [],
        signatures: latestRecord?.signatures ?? {},
        pidfileSurvivors: recoveredPidfileSurvivors,
        startupFailed: latestRecord?.startupFailed,
      });
    }
  }
  const persistedRecord = readRunningClusterRecord(config.cacheDir);
  livePidfileEntries(config.cacheDir, {
    knownSignatures: persistedRecord
      ? pidfileValidationSignatures(persistedRecord)
      : pidfileSignatures,
    retireStale: true,
  });

  // Markers are always cleared (a stale marker or version file would block
  // future starts). Keep the durable PID record while any tracked process or
  // unverified pidfile survivor may still be alive so a later stop can retry.
  if (existsSync(markerFile)) {
    rmSync(markerFile);
  }
  if (existsSync(versionFile)) {
    rmSync(versionFile);
  }
  const remainingPids = liveRecordedPids(config.cacheDir);
  const unverifiedPidfilePids = liveUnverifiedPidfileSurvivors(config.cacheDir);
  if (remainingPids.length === 0 && unverifiedPidfilePids.length === 0) {
    clearRunningClusterRecord(config.cacheDir);
  } else {
    if (remainingPids.length > 0) {
      logger.warn(
        'Some recorded cluster processes could not be confirmed stopped; keeping the durable ' +
          'PID record so "c8ctl cluster stop" can retry.',
      );
    } else {
      logger.warn(
        'Some live c8run pidfile processes have no verifiable start signature; keeping their ' +
          'version-attributed recovery record without signalling them.',
      );
    }
  }

  // The port record describes the cluster that was just stopped. Only drop it
  // once NOTHING still tracks a live process — neither the durable PID record
  // nor c8run's own `.process` pidfiles. `remainingPids` alone misses a process
  // tracked only by a pidfile (e.g. one the durable record never captured, or
  // whose record was already cleared), so gating on it would delete the port
  // while that survivor still serves — and a later `cluster status` would
  // advertise the default port for a custom-port cluster.
  if (
    pidfileSurvivors.length === 0 &&
    !hasRunningClusterPidfiles(config.cacheDir)
  ) {
    rmSync(join(config.cacheDir, PORT_MARKER_FILE), { force: true });
  }

  if (attempted === 0 && !hadSuccessfulStop) {
    // ...but only when there is nothing left to reap. If a recorded process is
    // still alive (e.g. reaping hit EPERM), the incomplete-stop diagnostic
    // below carries the actionable PID/retry guidance and must win over this
    // generic "no binary" message even though the install dir is gone (#560).
    if (
      remainingPids.length === 0 &&
      unverifiedPidfilePids.length === 0
    ) {
      throw new Error(
        'Could not find an installed c8run binary to execute stop.',
      );
    }
  } else if (
    !hadSuccessfulStop &&
    lastError &&
    remainingPids.length === 0 &&
    unverifiedPidfilePids.length === 0
  ) {
    throw lastError;
  }

  const remainingPidfilePids = [
    ...new Set(
      livePidfileSurvivors(persistedRecord)
        .filter(
          (survivor) =>
            !(
              persistedRecord?.version === survivor.version &&
              persistedRecord.pids.includes(survivor.pid)
            ) &&
            remainingPids.includes(survivor.pid),
        )
        .map((survivor) => survivor.pid),
    ),
  ];
  // A partial stop is still a FAILED stop: if any recorded PID is confirmed
  // alive after reaping, the cluster may still hold its ports, so a fresh start
  // would collide. Surface it as an error (the record was retained above) so
  // the CLI exits non-zero and the user retries, rather than reporting success
  // while an orphan lingers (#560).
  if (remainingPids.length > 0) {
    if (remainingPidfilePids.length === remainingPids.length) {
      const processLabel =
        remainingPidfilePids.length === 1 ? 'process' : 'processes';
      const pidLabel = remainingPidfilePids.length === 1 ? 'PID' : 'PIDs';
      const purgeVersion =
        livePidfileSurvivors(persistedRecord)[0]?.version ||
        markerVersion ||
        persistedRecord?.version ||
        record?.version;
      const purgeHint =
        purge && purgeVersion
          ? ` Once they exit, run: c8ctl cluster purge ${purgeVersion}.`
          : '';
      const lastErrorMessage =
        lastError instanceof Error ? ` ${lastError.message}` : '';
      throw new Error(
        `Stop incomplete: ${remainingPidfilePids.length} c8run pidfile ${processLabel} still running (${pidLabel}: ${remainingPidfilePids.join(', ')}). ` +
          `The durable PID record was kept — retry with "c8ctl cluster stop".${lastErrorMessage}${purgeHint}`,
      );
    }
    throw new Error(
      `Stop incomplete: ${remainingPids.length} recorded cluster process${
        remainingPids.length === 1 ? '' : 'es'
      } could not be confirmed stopped (PID${remainingPids.length === 1 ? '' : 's'}: ${remainingPids.join(', ')}). ` +
        'The durable PID record was kept — retry with "c8ctl cluster stop".',
    );
  }
  if (unverifiedPidfilePids.length > 0) {
    const processLabel =
      unverifiedPidfilePids.length === 1 ? 'process' : 'processes';
    const pidLabel = unverifiedPidfilePids.length === 1 ? 'PID' : 'PIDs';
    const purgeVersion =
      livePidfileSurvivors(persistedRecord)[0]?.version ||
      markerVersion ||
      persistedRecord?.version ||
      record?.version;
    const purgeHint =
      purge && purgeVersion
        ? ` Once they exit, run: c8ctl cluster purge ${purgeVersion}.`
        : '';
    const lastErrorMessage =
      lastError instanceof Error ? ` ${lastError.message}` : '';
    throw new Error(
      `Stop incomplete: ${unverifiedPidfilePids.length} c8run pidfile ${processLabel} could not be safely reaped because cluster ownership could not be verified (${pidLabel}: ${unverifiedPidfilePids.join(', ')}). ` +
        `The version-attributed recovery record was kept; verify and stop these processes manually.${stalePidfileHint(config.cacheDir, unverifiedPidfilePids)}${lastErrorMessage}${purgeHint}`,
    );
  }
  if (pidfileSurvivors.length > 0) {
    const processLabel = pidfileSurvivors.length === 1 ? 'process' : 'processes';
    const pidLabel = pidfileSurvivors.length === 1 ? 'PID' : 'PIDs';
    const lastErrorMessage =
      lastError instanceof Error ? ` ${lastError.message}` : '';
    const survivorPids = pidfileSurvivors.map(({ pid }) => pid);
    throw new Error(
        `Stop incomplete: ${pidfileSurvivors.length} c8run pidfile ${processLabel} still running (${pidLabel}: ${survivorPids.join(', ')}). ` +
        `Retry with "c8ctl cluster stop".${lastErrorMessage}`,
    );
  }

  // A durable record can retain a stale top-level version while its live
  // pidfile survivors belong to other installs. Only return a purge target
  // when every stopped process identity points to the same version.
  const stoppedVersions = new Set(stoppedVersion ? [stoppedVersion] : []);
  for (const candidate of [...pidfileStopCandidates, ...reaperCandidates]) {
    if (recordedPidStatus(candidate.pid, candidate.signature) === 'stale') {
      stoppedVersions.add(candidate.version);
    }
  }
  const purgeVersion =
    stoppedVersions.size === 1
      ? stoppedVersions.values().next().value
      : null;

  logger.info('Cluster stopped.');
  return purgeVersion;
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
  return terminator < 0
    ? [...tail, '--yes']
    : [...tail.slice(0, terminator), '--yes', ...tail.slice(terminator)];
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
export function parseSecretsArgs(tail, command = 'secrets') {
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
      throw new Error(
        `Missing value for --c8-version. Example: c8ctl cluster ${command} --c8-version 8.10 list`,
      );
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
    return Object.fromEntries(
      Object.entries(env).filter(([name]) => name.toUpperCase() !== 'SERVER_PORT'),
    );
  }
  const { SERVER_PORT: _ignoredServerPort, ...launchEnv } = env;
  return launchEnv;
}

/**
 * True when a cluster is currently running, returning its version. Requires
 * both marker files plus a live pidfile — a stale marker with no live
 * process must not misdirect a secrets call at a version that is not
 * actually running.
 */
function runningMarkerVersion(cacheDir) {
  const markerFile = join(cacheDir, ACTIVE_MARKER_FILE);
  const versionFile = join(cacheDir, VERSION_MARKER_FILE);
  if (!existsSync(markerFile) || !existsSync(versionFile)) return null;
  if (!hasRunningClusterPidfiles(cacheDir)) return null;
  const version = readFileSync(versionFile, 'utf-8').trim();
  return version || null;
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
export async function selectSecretsVersion(cacheDir, { explicit } = {}) {
  if (explicit) {
    validateVersionSpec(explicit);
    return resolveVersion(explicit, { preferLocal: true, cacheDir });
  }

  const running = runningMarkerVersion(cacheDir);
  if (running) return running;

  const installed = getInstalledVersionsList(cacheDir)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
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
export async function runClusterSecrets(
  cacheDir,
  tail,
  options = {},
) {
  return runClusterLocalCommand('secrets', cacheDir, tail, options);
}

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
    logger.error(`Failed to run ${command} command: ${error.message}`);
    process.exit(1);
    return;
  }

  const { passthrough, env: resolvedEnv } = command === 'secrets'
    ? resolveSecretsPaths(tail, { cwd, env })
    : { passthrough: tail, env: resolveLocalStoreEnv(env, cwd) };

  const exitCode = await new Promise((resolvePromise, reject) => {
    const proc = spawnFn(binaryPath, [command, ...passthrough], {
      stdio: ['inherit', 'inherit', 'pipe'],
      cwd: dirname(binaryPath),
      env: { ...resolvedEnv, C8RUN_CLI_NAME },
    });

    let stderrTail = '';
    proc.stderr?.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      process.stderr.write(text);
      stderrTail = (stderrTail + text).slice(-4096);
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn c8run: ${err.message}`));
    });
    proc.on('close', (code) => {
      const hint = command === 'secrets'
        ? mapSecretsFailure(code ?? 1, stderrTail, version)
        : code !== 0 && /unsupported operation:\s*physical-tenants/i.test(stderrTail)
          ? `c8run ${version} does not support "physical-tenants" yet. Install a Camunda 8.10+ c8run build containing physical-tenant CLI support with "c8ctl cluster install 8.10"; older cached builds may predate this feature.`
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
  const portFile = join(cacheDir, PORT_MARKER_FILE);
  if (!existsSync(portFile)) return DEFAULT_HTTP_PORT;
  const raw = readFileSync(portFile, 'utf-8').trim();
  const port = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return port >= 1 && port <= 65535 ? port : DEFAULT_HTTP_PORT;
}

export async function clusterStatus(cacheDir) {
  const logger = getLogger();
  const markerFile = join(cacheDir, ACTIVE_MARKER_FILE);
  const versionFile = join(cacheDir, VERSION_MARKER_FILE);

  const markerExists = existsSync(markerFile);
  const record = readRunningClusterRecord(cacheDir);
  // A live process may exist without (or despite) a marker — e.g. after its
  // install dir was replaced/removed, orphaning it (#560). Detect it so status
  // never reports "stopped" while a tracked cluster process is still alive.
  const processesRunning = hasRunningClusterPidfiles(cacheDir);
  // The port is persisted before c8run starts and may be the only surviving
  // endpoint record after an interrupted launch. Trust it whenever present;
  // readClusterPort falls back to the c8run default when it is absent or invalid.
  const CLUSTER_URLS = clusterUrls(readClusterPort(cacheDir));
  const markerVersion = markerExists && existsSync(versionFile)
    ? readFileSync(versionFile, 'utf-8').trim() || null
    : null;
  const version = markerVersion ?? record?.version ?? null;

  // Check live health endpoint regardless of marker
  let isHealthy = false;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);
    try {
      const response = await fetch(CLUSTER_URLS.health, { signal: controller.signal });
      if (response.ok) {
        const data = await response.json();
        isHealthy = data.status === 'UP';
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
  const untracked = !markerExists && processesRunning;

  // Startup failure and missing-marker diagnostics take precedence over shared
  // health: a responding endpoint does not establish readiness of every tenant.
  let status;
  if (startupFailed) {
    status = 'running after failed startup';
  } else if (untracked) {
    status = 'running (untracked)';
  } else if (isHealthy) {
    status = 'running';
  } else if (markerExists) {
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

  if (!markerExists && !isHealthy && !processesRunning) {
    console.log('Cluster status: stopped');
    console.log('');
    console.log('  Start with: c8ctl cluster start');
    return;
  }

  console.log(`Cluster status: ${status}`);
  if (version) {
    console.log(`  Version:    ${version}`);
  }

  if (isHealthy) {
    console.log('');
    console.log('  - Operate:    ' + CLUSTER_URLS.operate);
    console.log('  - Tasklist:   ' + CLUSTER_URLS.tasklist);
    console.log('  - Zeebe GRPC: ' + CLUSTER_URLS.zeebeGrpc);
    console.log('  - Zeebe REST: ' + CLUSTER_URLS.zeebeRest);
    console.log('  - Health:     ' + CLUSTER_URLS.health);
    console.log('');
    console.log('  Default credentials: demo / demo');
  }

  if (recovery) {
    // Keep text and JSON diagnostics identical even when shared health is UP.
    console.log('');
    console.log(`  ${recovery}`);
  } else if (!isHealthy) {
    console.log('');
    console.log('  The cluster appears to have been started but is not yet responding.');
    console.log('  Run "c8ctl cluster status" again in a moment, or check the logs.');
  }
  console.log('');
}

// ---------------------------------------------------------------------------
// List cached versions
// ---------------------------------------------------------------------------

export async function listInstalledVersions(cacheDir) {
  const logger = getLogger();

  const installedVersions = getInstalledVersionsList(cacheDir)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const aliasEntries = await getVersionAliasEntries();

  if (globalThis.c8ctl?.getLogger().mode === 'json') {
    logger.json({
      installed: installedVersions,
      aliases: Object.fromEntries(aliasEntries),
    });
    return;
  }

  if (installedVersions.length === 0) {
    console.log('No versions installed locally.');
    console.log('');
    console.log('  Install one with: c8ctl cluster start [version]');
  } else {
    console.log('Installed versions:');
    for (const v of installedVersions) {
      console.log(`  ${v}`);
    }
  }

  console.log('');
  console.log('Version aliases:');
  for (const [alias, resolved] of aliasEntries) {
    console.log(`  ${alias.padEnd(ALIAS_COLUMN_WIDTH)} → ${resolved}`);
  }
  console.log('');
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
    logger.error(`Failed to query the Camunda Download Center: ${error}`);
    logger.info('Check your network connection and try again.', { essential: true });
    process.exit(1);
  }

  // Extract all versioned directories (minor versions like "8.8/" and alpha like "8.9.0-alpha5/")
  const versionMatches = [...html.matchAll(/href="([\d]+\.[\d]+(?:\.\d+)?(?:-[A-Za-z0-9._-]+)?)\/"/g)]
    .map(m => m[1]);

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

  console.log('Available versions on remote:');
  for (const v of sorted) {
    console.log(`  ${v}`);
  }

  console.log('');
  console.log('Version aliases:');
  for (const [alias, resolved] of aliasEntries) {
    console.log(`  ${alias.padEnd(ALIAS_COLUMN_WIDTH)} → ${resolved}`);
  }
  console.log('');
}

// ---------------------------------------------------------------------------
// Shared helpers for delete / purge
// ---------------------------------------------------------------------------

// Validate and resolve a version spec to the locally installed version name.
// Aliases (stable, alpha) are resolved preferring the local cache so that
// delete/purge operate on what is actually installed.
async function resolveVersionArg(cacheDir, versionSpec) {
  validateVersionSpec(versionSpec);
  return isVersionAlias(versionSpec)
    ? await resolveVersion(versionSpec, { preferLocal: true, cacheDir })
    : versionSpec;
}

// Return true if the given version appears to be currently running.
// Requires both marker files to identify the running version, then confirms
// with live .process pidfiles. Without markers we cannot attribute any
// running process to a specific version, so we return false — consistent
// with stopC8Run treating marker absence as "not running".
function isVersionRunning(cacheDir, version) {
  const markerFile = join(cacheDir, ACTIVE_MARKER_FILE);
  const versionFile = join(cacheDir, VERSION_MARKER_FILE);

  if (!existsSync(markerFile) || !existsSync(versionFile)) return false;

  const markerVersion = readFileSync(versionFile, 'utf-8').trim();
  if (markerVersion !== version) return false;

  return hasRunningClusterPidfiles(cacheDir);
}

// ---------------------------------------------------------------------------
// Delete cached version
// ---------------------------------------------------------------------------

export async function deleteVersion(cacheDir, versionSpec) {
  const logger = getLogger();

  if (!versionSpec) {
    logger.error('Please specify a version to delete. Example: c8ctl cluster delete 8.8');
    process.exit(1);
  }

  // Major.minor patterns like 8.8 are used as-is since the cache dir is named c8run-8.8.
  const resolvedVersion = await resolveVersionArg(cacheDir, versionSpec);

  // Prevent deleting a currently running version
  if (isVersionRunning(cacheDir, resolvedVersion)) {
    logger.error(
      `Version ${resolvedVersion} is currently running. Stop it first with: c8ctl cluster stop`
    );
    process.exit(1);
  }

  // Safety backstop: if processes are running but either marker is absent we
  // cannot confirm the version, so refuse rather than risk deleting a live install.
  if (
    (!existsSync(join(cacheDir, ACTIVE_MARKER_FILE)) || !existsSync(join(cacheDir, VERSION_MARKER_FILE))) &&
    hasRunningClusterPidfiles(cacheDir)
  ) {
    logger.error(
      'A cluster appears to be running (processes detected) but the cluster marker is missing. ' +
      'Run c8ctl cluster stop first.'
    );
    process.exit(1);
  }

  const config = { cacheDir, version: resolvedVersion };

  // Guard on the install dir, not on the binary: the dir can survive
  // without its launcher (partial/corrupt install), and delete should
  // still remove what is left rather than report the version unremovable.
  if (!existsSync(join(cacheDir, `c8run-${resolvedVersion}`))) {
    logger.warn(`Version ${versionSpec} is not installed locally.`);
    return;
  }

  purgeInstalledVersion(config, { reason: 'as requested' });
  // Retire a stale durable record with no live PIDs so its dead (possibly
  // reused) PIDs are not later mistaken for this cluster (#560).
  clearStaleRunningClusterRecord(cacheDir);
  logger.info(`Version ${versionSpec} has been deleted.`);
}

// ---------------------------------------------------------------------------
// Purge cluster data
// ---------------------------------------------------------------------------

export async function purgeClusterData(cacheDir, versionSpec) {
  const logger = getLogger();

  const resolvedVersion = await resolveVersionArg(cacheDir, versionSpec);

  // Prevent purging a currently running version
  if (isVersionRunning(cacheDir, resolvedVersion)) {
    logger.error(
      `Version ${resolvedVersion} is currently running. ` +
      'Stop it first with: c8ctl cluster stop\n' +
      `Or stop and purge in one step: c8ctl cluster stop --purge`
    );
    process.exit(1);
  }

  // Safety backstop: if processes are running but either marker is absent we
  // cannot confirm the version, so refuse rather than risk purging a live cluster.
  if (
    (!existsSync(join(cacheDir, ACTIVE_MARKER_FILE)) || !existsSync(join(cacheDir, VERSION_MARKER_FILE))) &&
    hasRunningClusterPidfiles(cacheDir)
  ) {
    logger.error(
      'A cluster appears to be running (processes detected) but the cluster marker is missing. ' +
      'Run c8ctl cluster stop first.'
    );
    process.exit(1);
  }

  const installDir = join(cacheDir, `c8run-${resolvedVersion}`);
  if (!existsSync(installDir)) {
    logger.error(`Version ${resolvedVersion} is not installed locally.`);
    process.exit(1);
  }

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
function tailStart(file, count) {
  const fd = openSync(file, 'r');
  try {
    const stats = fstatSync(fd, { bigint: true });
    const id = fileIdentity(stats);
    const size = Number(stats.size);
    const buffer = Buffer.alloc(TAIL_BLOCK_BYTES);
    let newlines = 0;
    for (let end = size; end > 0;) {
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

const isMissingFile = error => error?.code === 'ENOENT';

const fileIdentity = stats => `${stats.dev}:${stats.ino}`;

/**
 * Follow log files without `tail`, which Windows does not ship. Prints the
 * last lines of each file (with `==> file <==` headers when there are several,
 * as `tail` does), then polls for appended bytes until `signal` aborts.
 * A file that shrinks or is replaced (truncated or rotated) is re-read from the start.
 */
export async function followLogFiles(files, {
  signal,
  write = chunk => process.stdout.write(chunk),
  intervalMs = 500,
} = {}) {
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
    const settle = error => {
      clearInterval(timer);
      signal?.removeEventListener('abort', stop);
      if (error) reject(error);
      else resolve();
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
  const markerFile = join(cacheDir, ACTIVE_MARKER_FILE);
  const versionFile = join(cacheDir, VERSION_MARKER_FILE);

  if (!existsSync(markerFile)) {
    logger.warn('No cluster is currently running.');
    logger.info('Start one with: c8ctl cluster start', { essential: true });
    return;
  }

  const version = existsSync(versionFile)
    ? readFileSync(versionFile, 'utf-8').trim()
    : null;

  if (!version) {
    logger.error('Cannot determine running cluster version. Try restarting the cluster.');
    process.exit(1);
  }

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

  const existingLogs = LOG_FILES
    .map(f => join(logDir, f))
    .filter(f => existsSync(f));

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
      resolve();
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
      if (!value || value.startsWith('-')) throw new Error('--physical-tenants requires comma-separated physical tenant IDs');
      result.startArgs ??= [];
      result.startArgs.push(arg);
      if (arg === '--physical-tenants') { result.startArgs.push(value); i++; }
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

    if (arg === '--c8-version') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(
          'Missing value for --c8-version. Please provide a version, for example: c8ctl cluster start --c8-version 8.6.0'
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
          'Missing value for --c8-version. Please provide a version, for example: c8ctl cluster start --c8-version 8.6.0'
        );
      }
      result.version = value;
      i += 1;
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

  if (result.port !== undefined && result.subcommand !== 'start') {
    throw new Error('--port can only be used with the start subcommand');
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

const VALID_SUBCOMMANDS = ['start', 'stop', 'status', 'list', 'list-remote', 'install', 'delete', 'purge', 'log', 'logs'];

export const commands = {
  // `cluster` is a passthrough command (see the metadata): `args` is the raw
  // argv tail after `cluster` with c8ctl's global flags already removed, and
  // `ctx` is the plugin host context. No need to re-read process.argv.
  'cluster': async (args, _flags, ctx) => {
    const logger = getLogger();

    // Local management passthrough is intercepted before parsePluginArgs:
    // its arguments (verbs, flags, positionals) belong to c8run, not to
    // c8ctl's own version/--debug/--purge parsing.
    if (args[0] === 'secrets' || args[0] === 'physical-tenants') {
      const command = args[0] === 'secrets' ? 'secrets' : 'physical-tenants';
      let parsedLocal;
      try {
        parsedLocal = parseSecretsArgs(withForwardedYes(args.slice(1), ctx, command), command);
      } catch (error) {
        logger.error(error.message);
        process.exit(1);
        return;
      }
      if (ctx?.dryRun) {
        // Local-only lookup (no download) so the preview shows the c8run that would run.
        let version = null;
        try {
          version = await selectSecretsVersion(getCacheDir(), { explicit: parsedLocal.version });
        } catch {
          version = parsedLocal.version;
        }
        console.log(JSON.stringify({ dryRun: true, command: `cluster ${command}`, version, args: parsedLocal.passthrough }));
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
      logger.error(error.message);
      process.exit(1);
      return;
    }

    if (!parsed.subcommand || !VALID_SUBCOMMANDS.includes(parsed.subcommand)) {
      console.log('Usage:');
      console.log('  c8ctl cluster start [<version>] [--debug]');
      console.log('  c8ctl cluster stop [--purge]');
      console.log('  c8ctl cluster status');
      console.log('  c8ctl cluster logs              (alias: log)');
      console.log('  c8ctl cluster list');
      console.log('  c8ctl cluster list-remote');
      console.log('  c8ctl cluster install <version>');
      console.log('  c8ctl cluster delete <version>');
      console.log('  c8ctl cluster purge <version>');
      console.log('  c8ctl cluster secrets [--c8-version <version>] [--physical-tenant <id>] <set|list|path|delete|import|...>');
      console.log('  c8ctl cluster physical-tenants [--c8-version <version>] <add|list|remove|reset|path|help>');
      console.log('');
      console.log('Subcommands:');
      console.log('  start        Download (if needed) and start a local Camunda 8 cluster');
      console.log('  stop         Stop the running local Camunda 8 cluster (--purge also deletes runtime data)');
      console.log('  status       Show whether a cluster is running and connection details');
      console.log('  logs         Stream log output from the running cluster');
      console.log('  list         List locally cached versions and available version aliases');
      console.log('  list-remote  List all versions available on the remote download server');
      console.log('  install      Download a version without starting it');
      console.log('  delete       Remove a locally cached version to reclaim disk space');
      console.log('  purge        Delete runtime data for a version (binary stays intact, next start is fresh)');
      console.log('  secrets      Manage local development secrets (forwarded to c8run)');
      console.log('  physical-tenants  Manage local physical tenants (Camunda 8.10+; forwarded to c8run)');
      console.log('');
      console.log('Options:');
      console.log('  <version>              Camunda version, alias, or major.minor (default: stable)');
      console.log('  --c8-version <version> Alternative flag form for version');
      console.log('  --debug                Stream raw c8run output during start');
      console.log('  --purge                (stop only) also delete runtime data after stopping');
      console.log('  --physical-tenants <ids> (start only) Extra physical tenants for this run; repeatable');
      console.log('  --physical-tenant <id>   (secrets only) Scope secrets to one physical tenant (also --physical-tenant=<id>)');
      console.log('');
      console.log('A <version> can be:');
      console.log('  stable / alpha         Named aliases');
      console.log('  8.8, 8.9               Major.minor — rolling release for that minor');
      console.log('  8.9.0-alpha5           Exact pinned version');
      console.log('');
      console.log('  start uses a locally installed version if available.');
      console.log('  install always checks the remote for a newer rolling release.');
      console.log('');
      console.log('Version aliases:');
      for (const [alias, resolved] of getVersionAliasEntriesSync()) {
        console.log(`  ${alias.padEnd(ALIAS_COLUMN_WIDTH)} → ${resolved}`);
      }
      console.log('');
      console.log('Examples:');
      console.log('  c8ctl cluster start              # Start using default alias (stable)');
      console.log('  c8ctl cluster start stable       # Start latest stable release');
      console.log('  c8ctl cluster start 8.8           # Start latest cached 8.8.x release');
      console.log('  c8ctl cluster start 8.9.0-alpha5 # Start specific version');
      console.log('  c8ctl cluster stop');
      console.log('  c8ctl cluster status');
      console.log('  c8ctl cluster logs              (alias: log)');
      console.log('  c8ctl cluster list');
      console.log('  c8ctl cluster list-remote');
      console.log('  c8ctl cluster install 8.8');
      console.log('  c8ctl cluster delete 8.8');
      console.log('  c8ctl cluster purge 8.8          # Delete runtime data, keep binary');
      console.log('  c8ctl cluster stop --purge        # Stop cluster and delete its runtime data');
      console.log('  c8ctl cluster secrets set OPENAI_API_KEY  # Prompts, no-echo; use --stdin for automation');
      console.log('  c8ctl cluster secrets list');
      console.log('  c8ctl cluster secrets import .env.secrets');
      console.log('  c8ctl cluster secrets delete OPENAI_API_KEY --yes');
      console.log('  c8ctl cluster physical-tenants --c8-version 8.10 add sales');
      console.log('  c8ctl cluster start 8.10 --physical-tenants sales,hr');
      console.log('  c8ctl cluster secrets --physical-tenant sales set OPENAI_API_KEY');
      console.log('');
      console.log('secrets delegates to c8run\'s own "secrets" command.');
      console.log('physical-tenants and --physical-tenant are forwarded unchanged to a compatible c8run release.');
      console.log('c8ctl never sees or stores a secret value. Run "c8ctl cluster secrets help"');
      console.log('for c8run\'s own secrets help (--help here belongs to c8ctl).');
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

    // install, delete, and purge require an explicit version argument
    if (!parsed.version && (parsed.subcommand === 'install' || parsed.subcommand === 'delete' || parsed.subcommand === 'purge')) {
      const example =
        parsed.subcommand === 'delete'
          ? 'c8ctl cluster delete 8.8'
          : parsed.subcommand === 'purge'
            ? 'c8ctl cluster purge 8.8'
            : 'c8ctl cluster install stable';
      logger.error(`Please specify a version. Example: ${example}`);
      process.exit(1);
    }

    if (parsed.subcommand === 'delete' || parsed.subcommand === 'purge') {
      sweepStaleInstallDirs(getCacheDir());
    }

    if (parsed.subcommand === 'delete') {
      try {
        await deleteVersion(getCacheDir(), parsed.version);
      } catch (error) {
        logger.error(`Failed to delete version: ${error}`);
        process.exit(1);
      }
      return;
    }

    if (parsed.subcommand === 'purge') {
      try {
        await purgeClusterData(getCacheDir(), parsed.version);
      } catch (error) {
        logger.error(`Failed to purge cluster data: ${error}`);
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
      logger.error(error.message);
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
    });

    // Dry-run start: report the version a real start would select (same
    // local-preferred resolution), but skip install and launch.
    if (ctx?.dryRun && isStart) {
      console.log(JSON.stringify({ dryRun: true, command: 'cluster start', version, requestedVersion: versionSpec, args: ['start', ...(parsed.startArgs || [])] }));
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
        await ensureC8RunInstalled(config);
        await startC8Run(config, parsed.debug, parsed.startArgs, parsed.port);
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
            logger.warn('Cannot determine a single version to purge. ' +
                'To purge manually, run: c8ctl cluster purge <version>');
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
        await ensureC8RunInstalled(config);
        logger.info(`Version ${version} is ready. Start it with: c8ctl cluster start ${parsed.version || ''}`);
      } catch (error) {
        logger.error(`Failed to install version: ${formatErrorWithCause(error)}`);
        process.exit(1);
      }
    }
  },
};
