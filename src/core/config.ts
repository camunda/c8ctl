/**
 * Configuration and session state management for c8ctl
 *
 * c8ctl stores its own profiles in DATA_DIR/c8ctl/profiles.json
 * Modeler connections are read from settings.json (read-only) with "modeler:" prefix
 */

import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	constants as fsConstants,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { C8ctlError } from "./c8ctl-error.ts";
import { resolveEnvBaseUrl, resolveEnvBasicAuth } from "./env-address.ts";
import type { OutputMode } from "./logger.ts";
import { getLogger, isRecord } from "./logger.ts";
import { c8ctl } from "./runtime.ts";
import {
	hasStoredLogin,
	type UserLogin,
	userLoginBaseUrl,
} from "./user-login.ts";

// ============================================================================
// Constants - matching Camunda Modeler exactly
// ============================================================================

export const TARGET_TYPES = {
	CAMUNDA_CLOUD: "camundaCloud",
	SELF_HOSTED: "selfHosted",
} as const;

export type TargetType = (typeof TARGET_TYPES)[keyof typeof TARGET_TYPES];

export function isTargetType(value: unknown): value is TargetType {
	return Object.values(TARGET_TYPES).some((type) => type === value);
}

export const AUTH_TYPES = {
	NONE: "none",
	BASIC: "basic",
	OAUTH: "oauth",
} as const;

export type AuthType = (typeof AUTH_TYPES)[keyof typeof AUTH_TYPES];

// ============================================================================
// Connection Types - matching Camunda Modeler's connection-manager-plugin
// ============================================================================

/**
 * Connection structure matching Camunda Modeler's ConnectionManagerSettingsProperties
 * @see https://github.com/camunda/camunda-modeler/blob/main/client/src/plugins/zeebe-plugin/connection-manager-plugin/ConnectionManagerSettingsProperties.js
 */
export interface Connection {
	/** Unique identifier (UUID) */
	id: string;
	/** Human-readable connection name */
	name?: string;
	/** Target environment type */
	targetType: TargetType;

	// Camunda Cloud (SaaS) properties
	/** Camunda Cloud cluster URL (e.g., https://xxx.bru-2.zeebe.camunda.io/xxx) */
	camundaCloudClusterUrl?: string;
	/** Camunda Cloud client ID */
	camundaCloudClientId?: string;
	/** Camunda Cloud client secret */
	camundaCloudClientSecret?: string;

	// Self-Hosted properties
	/** Self-hosted cluster URL (e.g., http://localhost:8080/v2) */
	contactPoint?: string;
	/** Authentication type for self-hosted */
	authType?: AuthType;
	/** Tenant ID (optional) */
	tenantId?: string;
	/** Operate URL (optional) */
	operateUrl?: string;

	// Basic Auth (self-hosted)
	basicAuthUsername?: string;
	basicAuthPassword?: string;

	// OAuth (self-hosted)
	clientId?: string;
	clientSecret?: string;
	oauthURL?: string;
	audience?: string;
	scope?: string;
}

/**
 * c8ctl Profile interface - stored in DATA_DIR/c8ctl/profiles.json
 * This is c8ctl's native profile format
 */
export interface Profile {
	name: string;
	baseUrl: string;
	/**
	 * Stable identity, kept across renames, e.g. to remember which profile a
	 * diagram uses. Generated when a profile is created, unless a host sets
	 * its own. Profiles created before c8ctl generated ids have none.
	 */
	id?: string;
	/** Whether the cluster is SaaS or self-managed, for hosts that ask. */
	targetType?: TargetType;
	/** Operate web app URL, when it cannot be derived from `baseUrl`. */
	operateUrl?: string;
	/** Tasklist web app URL, when it cannot be derived from `baseUrl`. */
	tasklistUrl?: string;
	clientId?: string;
	clientSecret?: string;
	audience?: string;
	oAuthUrl?: string;
	scope?: string;
	username?: string;
	password?: string;
	defaultTenantId?: string;
	/**
	 * Custom HTTP headers attached to every REST request made under this
	 * profile (e.g. a gateway API key or correlation ID). Keyed by header
	 * name.
	 */
	headers?: Record<string, string>;
	/**
	 * When true, `baseUrl` is used exactly as given for every request —
	 * c8ctl does not append `/v2`. For gateway-fronted clusters whose base
	 * path does not match c8ctl's assumed suffixing.
	 */
	exactBaseUrl?: boolean;
	/**
	 * Explicit SDK authentication strategy (from `CAMUNDA_AUTH_STRATEGY` on
	 * `--from-file` / `--from-env` import). When set it wins over the
	 * strategy derived from whichever credentials the profile carries.
	 */
	authStrategy?: CamundaAuthStrategy;
	/**
	 * Where this profile reaches each runtime extension, keyed by extension
	 * name (#1422). An extension with no entry keeps the endpoint it was
	 * added with.
	 */
	extensions?: Record<string, ProfileExtensionEndpoint>;
}

/** A profile as `getProfileOrModeler` finds it. */
export interface ResolvedProfile extends Profile {
	/** The id of the Modeler connection it was read from. Never stored. */
	connectionId?: string;
}

/**
 * The credentials an extension endpoint authenticates with, in place of
 * its profile's (OAuth client credentials, basic auth, or none, plus
 * custom headers).
 */
export interface ProfileExtensionAuth {
	clientId?: string;
	clientSecret?: string;
	audience?: string;
	oAuthUrl?: string;
	scope?: string;
	username?: string;
	password?: string;
	headers?: Record<string, string>;
	authStrategy?: CamundaAuthStrategy;
}

/** A profile's endpoint for one runtime extension. */
export interface ProfileExtensionEndpoint {
	/**
	 * The extension API's base URL: absolute (`https://host/app/api`), or a
	 * root-relative path (`/app/api`) on this profile's host. Default: the
	 * extension's own (its add-time base URL).
	 */
	baseUrl?: string;
	/** Credentials for this endpoint. Default: the profile's own. */
	auth?: ProfileExtensionAuth;
}

export interface SessionState {
	activeProfile?: string;
	/**
	 * Id of the active profile, when it has one. Follows the profile when a
	 * host (Desktop Modeler) renames it; the name stays the fallback for
	 * sessions and profiles without an id.
	 */
	activeProfileId?: string;
	activeTenant?: string;
	outputMode: OutputMode;
	/** When true, deploy skips the profile-selection prompt and uses the active profile. */
	skipDeployConfirm?: boolean;
}

/**
 * The output mode persisted on disk in `session.json`.
 *
 * Tracked separately from `c8ctl.outputMode` (which reflects the *effective*
 * mode for this invocation) so that per-invocation overrides like `--json`
 * or `C8CTL_OUTPUT_MODE` do not leak into `saveSessionState()` when other
 * commands (e.g. `use profile`, `use tenant`) write the file. See #356.
 *
 * Initialised by `loadSessionState()`; updated by `setOutputMode()` (the
 * persistent setter behind `c8ctl output json|text`).
 */
let persistedOutputMode: OutputMode = "text";

export interface ClusterConfig {
	baseUrl: string;
	clientId?: string;
	clientSecret?: string;
	audience?: string;
	oAuthUrl?: string;
	scope?: string;
	username?: string;
	password?: string;
	/**
	 * Explicit SDK authentication strategy from `CAMUNDA_AUTH_STRATEGY`
	 * (NONE/BASIC/OAUTH). When set, `createClient` uses it verbatim instead
	 * of deriving the strategy from whichever credentials are present.
	 */
	authStrategy?: CamundaAuthStrategy;
	/** See `Profile.headers`. */
	headers?: Record<string, string>;
	/** See `Profile.exactBaseUrl`. */
	exactBaseUrl?: boolean;
	/**
	 * The stored user login of the profile. Requests then authenticate with
	 * its token only, and the credentials above are not used.
	 */
	userLogin?: UserLogin;
}

// ============================================================================
// Validation - matching Camunda Modeler's validation rules
// ============================================================================

const VALIDATION_PATTERNS = {
	URL: /^https?:\/\//,
	CAMUNDA_CLOUD_REST_URL:
		/^https:\/\/[a-z]+-\d+\.zeebe\.camunda\.io(:443|)\/[a-z\d-]+\/?$/,
};

// Cloud URLs must be REST URLs (HTTP-based)
const CAMUNDA_CLOUD_URL_PATTERN = VALIDATION_PATTERNS.CAMUNDA_CLOUD_REST_URL;

/**
 * Validate a connection configuration
 * Returns array of error messages (empty if valid)
 */
export function validateConnection(conn: Partial<Connection>): string[] {
	const errors: string[] = [];

	if (!conn) {
		errors.push("Connection configuration is required");
		return errors;
	}

	if (!conn.id) {
		errors.push("Connection must have an ID");
	}

	if (!conn.targetType) {
		errors.push("Target type is required (camundaCloud or selfHosted)");
		return errors;
	}

	if (conn.targetType === TARGET_TYPES.CAMUNDA_CLOUD) {
		if (!conn.camundaCloudClusterUrl) {
			errors.push("Cluster URL is required for Camunda Cloud");
		} else if (!CAMUNDA_CLOUD_URL_PATTERN.test(conn.camundaCloudClusterUrl)) {
			errors.push("Cluster URL must be a valid Camunda 8 SaaS URL");
		}
		if (!conn.camundaCloudClientId) {
			errors.push("Client ID is required for Camunda Cloud");
		}
		if (!conn.camundaCloudClientSecret) {
			errors.push("Client Secret is required for Camunda Cloud");
		}
	} else if (conn.targetType === TARGET_TYPES.SELF_HOSTED) {
		if (!conn.contactPoint) {
			errors.push("Cluster URL (contactPoint) is required for Self-Hosted");
		} else if (!VALIDATION_PATTERNS.URL.test(conn.contactPoint)) {
			errors.push("Cluster URL must start with http:// or https://");
		}

		if (conn.authType === AUTH_TYPES.BASIC) {
			if (!conn.basicAuthUsername) {
				errors.push("Username is required for Basic authentication");
			}
			if (!conn.basicAuthPassword) {
				errors.push("Password is required for Basic authentication");
			}
		} else if (conn.authType === AUTH_TYPES.OAUTH) {
			if (!conn.clientId) {
				errors.push("Client ID is required for OAuth authentication");
			}
			if (!conn.clientSecret) {
				errors.push("Client Secret is required for OAuth authentication");
			}
			if (!conn.oauthURL) {
				errors.push("OAuth URL is required for OAuth authentication");
			}
			if (!conn.audience) {
				errors.push("Audience is required for OAuth authentication");
			}
		}
	} else {
		errors.push(`Unknown target type: ${conn.targetType}`);
	}

	return errors;
}

// ============================================================================
// Directory and Path Utilities
// ============================================================================

/**
 * Get platform-specific user data directory for c8ctl
 */
export function getUserDataDir(): string {
	if (process.env.C8CTL_DATA_DIR) {
		return process.env.C8CTL_DATA_DIR;
	}

	const plat = platform();
	const home = homedir();

	switch (plat) {
		case "win32":
			return join(
				process.env.APPDATA || join(home, "AppData", "Roaming"),
				"c8ctl",
			);
		case "darwin":
			return join(home, "Library", "Application Support", "c8ctl");
		default:
			return join(
				process.env.XDG_CONFIG_HOME || join(home, ".config"),
				"c8ctl",
			);
	}
}

/**
 * Get platform-specific Camunda Modeler data directory
 * Modeler stores connections in settings.json
 */
export function getModelerDataDir(): string {
	// Allow override for testing
	if (process.env.C8CTL_MODELER_DIR) {
		return process.env.C8CTL_MODELER_DIR;
	}

	const plat = platform();
	const home = homedir();

	switch (plat) {
		case "win32":
			return join(
				process.env.APPDATA || join(home, "AppData", "Roaming"),
				"camunda-modeler",
			);
		case "darwin":
			return join(home, "Library", "Application Support", "camunda-modeler");
		default:
			return join(
				process.env.XDG_CONFIG_HOME || join(home, ".config"),
				"camunda-modeler",
			);
	}
}

/**
 * Error codes that mean the data directory (or a file in it) cannot be
 * created or written by this user — a configuration problem, not a bug.
 * ENOENT and ELOOP cover a data directory that is a dangling or looping
 * symlink, which `mkdirSync({ recursive: true })` cannot create through.
 */
const DATA_DIR_WRITE_ERRORS = new Set([
	"EACCES",
	"EPERM",
	"EROFS",
	"ENOTDIR",
	"ENOENT",
	"ELOOP",
	"ENOSPC",
	"EDQUOT",
]);

/** Error codes that mean a path in the data directory cannot be looked up. */
const DATA_DIR_READ_ERRORS = new Set(["EACCES", "EPERM"]);

/**
 * The c8ctl data directory (or a file in it) cannot be created, read or
 * written. A `C8ctlError` with the stable code `data-dir-unavailable`, so
 * hosts can branch on it; `details` keeps the path and the filesystem code,
 * and `cause` the original error. The message is host-neutral: the CLI adds
 * its `C8CTL_DATA_DIR` hint when rendering (`dataDirErrorMessage`).
 */
export class DataDirWriteError extends C8ctlError {
	readonly path: string;
	readonly fsCode: string;
	constructor(
		path: string,
		fsCode: string,
		cause?: unknown,
		operation: "write to" | "read" = "write to",
	) {
		super(
			"data-dir-unavailable",
			`Cannot ${operation} the c8ctl data directory ${path} (${fsCode}).`,
			{ details: { path, fsCode, operation }, cause },
		);
		this.name = "DataDirWriteError";
		this.path = path;
		this.fsCode = fsCode;
	}
}

/** The CLI rendering of a `DataDirWriteError`: its message plus the fix. */
export function dataDirErrorMessage(error: DataDirWriteError): string {
	return `${error.message} Set C8CTL_DATA_DIR to a directory you can write to.`;
}

function fsCodeOf(err: unknown): string {
	return isRecord(err) && typeof err.code === "string" ? err.code : "";
}

function dataDirError(err: unknown, path: string): unknown {
	const code = fsCodeOf(err);
	if (!DATA_DIR_WRITE_ERRORS.has(code)) return err;
	return new DataDirWriteError(path, code, err);
}

/**
 * Create the user data directory if needed. Only call this on a WRITE path:
 * reads must work (and see "nothing saved yet") when the directory does not
 * exist, so commands that need no saved state still run.
 */
function ensureUserDataDir(): string {
	const dir = getUserDataDir();
	if (!existsSync(dir)) {
		try {
			mkdirSync(dir, { recursive: true });
		} catch (err) {
			throw dataDirError(err, dir);
		}
	}
	return dir;
}

/**
 * Get the global plugins directory for c8ctl
 * This is where plugins are installed globally, independent of any project
 */
export function getPluginsDir(): string {
	return join(getUserDataDir(), "plugins");
}

/**
 * Ensure plugins directory exists
 */
export function ensurePluginsDir(): string {
	const dir = getPluginsDir();
	if (!existsSync(dir)) {
		try {
			mkdirSync(dir, { recursive: true });
		} catch (err) {
			throw dataDirError(err, getUserDataDir());
		}
	}
	return dir;
}

function getSessionStatePath(create = true): string {
	return join(create ? ensureUserDataDir() : getUserDataDir(), "session.json");
}

function getProfilesPath(dataDir?: string, create = true): string {
	return join(
		dataDir ?? (create ? ensureUserDataDir() : getUserDataDir()),
		"profiles.json",
	);
}

/**
 * c8ctl's persisted internal state (`state.json`, next to `session.json`).
 * Holds `defaultProfileRemoved`: the tombstone that records a deliberate
 * `remove profile local`, so `ensureDefaultProfile()` does not reseed it.
 */
function getStatePath(dataDir?: string): string {
	return join(dataDir ?? getUserDataDir(), "state.json");
}

/**
 * Read `state.json`. A MISSING file is empty state. Any other failure — an
 * unreadable or malformed file, or a non-regular entry such as a FIFO
 * (opened non-blocking, so it cannot hang startup) — throws: it is not
 * "no tombstone", and treating it so would reseed a removed profile.
 */
function readState(dataDir?: string): Record<string, unknown> {
	const path = getStatePath(dataDir);
	let fd: number | undefined;
	let raw: string;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
		if (!fstatSync(fd).isFile()) {
			throw new Error(`${path} is not a regular file`);
		}
		raw = readFileSync(fd, "utf-8");
	} catch (err) {
		// A dangling symlink also opens as ENOENT; only a genuinely absent
		// entry (lstat fails too) is empty state.
		if (
			isRecord(err) &&
			(err.code === "ENOENT" || err.code === "ENOTDIR") &&
			!pathEntryExists(path)
		)
			return {};
		throw new Error(
			`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`,
		);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`${path} is not valid JSON`);
	}
	if (!isRecord(parsed)) throw new Error(`${path} is not a JSON object`);
	return parsed;
}

/** Whether the user deliberately removed the default 'local' profile. */
export function isDefaultProfileRemoved(dataDir?: string): boolean {
	return readState(dataDir).defaultProfileRemoved === true;
}

/** Set or clear the default-profile tombstone in `state.json`. */
export function setDefaultProfileRemoved(
	removed: boolean,
	dataDir?: string,
): void {
	let state: Record<string, unknown>;
	let unreadable = false;
	try {
		state = readState(dataDir);
	} catch {
		// An unreadable or malformed state.json is replaced atomically below.
		state = {};
		unreadable = true;
	}
	if (!unreadable && (state.defaultProfileRemoved === true) === removed) return;
	if (removed) state.defaultProfileRemoved = true;
	else delete state.defaultProfileRemoved;
	const path = getStatePath(dataDir);
	try {
		mkdirSync(dirname(path), { recursive: true });
		// Atomic replace (temp file + rename), like session.json: a reader never
		// sees a truncated state.json, which would read as "not removed".
		writeSessionFile(path, JSON.stringify(state, null, 2));
	} catch (err) {
		throw dataDirError(err, dirname(path));
	}
}

function getModelerSettingsPath(modelerDir?: string): string {
	return join(modelerDir ?? getModelerDataDir(), "settings.json");
}

/**
 * Data directories passed explicitly by a host (a service's context).
 * A missing entry falls back to the platform default; reading through an
 * explicit directory never creates it.
 */
export interface DataDirs {
	dataDir?: string;
	modelerDir?: string;
}

// ============================================================================
// c8ctl Profile Management - stored in DATA_DIR/c8ctl/profiles.json
// ============================================================================

interface ProfilesFile {
	profiles: Profile[];
}

/**
 * The permission bits (0oNNN) of an existing file, or `undefined` if it cannot
 * be stat'd. Used to carry a user-protected `profiles.json` mode (e.g. 0600 —
 * it holds client secrets and passwords) onto its backups and atomic-replace
 * temp files, so persistence never silently widens the file to the umask
 * default and exposes credentials to other local users.
 */
function fileMode(path: string): number | undefined {
	try {
		return statSync(path).mode & 0o777;
	} catch {
		return undefined;
	}
}

/** True on native Windows, where POSIX permission bits do not apply. */
const isWindows = platform() === "win32";

/**
 * Re-tighten an open fd to `mode` THROUGH THE FD — but only where the platform
 * implements it. `fchmodSync` throws `ERR_METHOD_NOT_IMPLEMENTED` on Windows
 * (access there is governed by ACLs, not POSIX mode bits), so an unconditional
 * call would throw on every profile save and corrupt-file recovery on the
 * Windows CI leg — the catch would then delete the staged temp and report that
 * no backup was written. The create-time `mode` already covers the only bit
 * Windows honours (read-only), so skipping the fd chmod there loses nothing.
 */
function pinFdMode(fd: number, mode: number): void {
	if (!isWindows) fchmodSync(fd, mode);
}

/** The optional, string-typed fields of a `Profile`. */
const OPTIONAL_STRING_PROFILE_FIELDS = [
	"id",
	"operateUrl",
	"tasklistUrl",
	"clientId",
	"clientSecret",
	"audience",
	"oAuthUrl",
	"scope",
	"username",
	"password",
	"defaultTenantId",
] as const;

/** A `Record<string, string>` — every value is a string. */
function isStringRecord(value: unknown): value is Record<string, string> {
	return (
		isRecord(value) && Object.values(value).every((v) => typeof v === "string")
	);
}

/**
 * A well-formed `Profile`. Validates the required `name`/`baseUrl` AND every
 * optional field's runtime type: a syntactically valid file whose optional
 * fields have the wrong type (a non-string credential, a non-map `headers`, a
 * non-boolean `exactBaseUrl`) is schema corruption, not a healthy profile —
 * accepting it would let `profileToClusterConfig`/the request layer later
 * mishandle authentication, headers, or URL suffixing instead of the file
 * being rejected up front.
 */
function isValidProfile(value: unknown): value is Profile {
	if (
		!isRecord(value) ||
		typeof value.name !== "string" ||
		typeof value.baseUrl !== "string"
	) {
		return false;
	}
	for (const field of OPTIONAL_STRING_PROFILE_FIELDS) {
		if (value[field] !== undefined && typeof value[field] !== "string") {
			return false;
		}
	}
	if (
		value.exactBaseUrl !== undefined &&
		typeof value.exactBaseUrl !== "boolean"
	) {
		return false;
	}
	if (value.headers !== undefined && !isStringRecord(value.headers)) {
		return false;
	}
	if (value.targetType !== undefined && !isTargetType(value.targetType)) {
		return false;
	}
	if (
		value.authStrategy !== undefined &&
		!CAMUNDA_AUTH_STRATEGIES.some((s) => s === value.authStrategy)
	) {
		return false;
	}
	return true;
}

/**
 * Runtime schema validation for a parsed profiles.json. A compile-time
 * `ProfilesFile` annotation is erased at runtime, so a syntactically valid but
 * schema-corrupt file (`{}`, `{"profiles": null}`, `[]`, or entries missing a
 * name/baseUrl) would otherwise slip through `profilesFile.profiles || []` as
 * an "empty" store and reopen the silent-wipe path. Returns the validated
 * profiles array, or `null` when the value is not a valid profiles file.
 */
function extractValidProfiles(parsed: unknown): Profile[] | null {
	if (!isRecord(parsed)) return null;
	const rawProfiles = parsed.profiles;
	if (!Array.isArray(rawProfiles)) return null;
	if (!rawProfiles.every(isValidProfile)) return null;
	return rawProfiles;
}

/**
 * Preserve the original bytes of a corrupt profiles.json in a content-addressed,
 * mode-preserving backup (best-effort). Returns the backup path and whether it
 * actually exists on disk afterwards.
 *
 * - Deduplicates: `loadProfiles` runs on virtually every CLI startup (via
 *   `loadSessionState`), so leaving the corrupt file in place would otherwise
 *   spew a fresh full copy on every command and eventually fill the disk. The
 *   backup name is the SHA-256 of the corrupt bytes, so a
 *   `profiles.json.corrupt-<sha256>` backup already holding the exact same
 *   bytes is reused instead of writing another.
 * - Restrictive mode: the backup carries credentials, so it inherits the source
 *   file's permission bits (e.g. 0600) rather than the umask default — and is
 *   CREATED with that mode (or a 0600 fallback), never briefly world-readable.
 * - Byte-exact: takes the raw `Buffer` read off disk (never a UTF-8-decoded
 *   string), so a torn write ending mid-multibyte-sequence is backed up and
 *   deduplicated by its true bytes, not lossily re-encoded replacement chars.
 */
function backupCorruptProfiles(
	profilesPath: string,
	data: Buffer,
): { backup: string; backedUp: boolean } {
	// The mode a credential backup must carry: the source file's bits (e.g.
	// 0600) or a restrictive 0600 fallback. Computed up front so a REUSED
	// backup can be re-tightened too, not just a freshly created one.
	const mode = fileMode(profilesPath) ?? 0o600;

	// CONTENT-ADDRESSED canonical name: the backup filename is a pure function
	// of the corrupt BYTES (their SHA-256), so identical corruption always maps
	// to exactly ONE file. This is what bounds the credential copies across
	// processes: N c8ctl children racing on the same corrupt profiles.json all
	// derive the same name, and an EXCLUSIVE (`wx`) create lets exactly one win
	// — every other loses with EEXIST and REUSES that single canonical backup,
	// instead of each writing its own random-suffixed copy. A cross-process
	// readdir/dedup scan could NOT prevent that fan-out (every child can finish
	// scanning empty before any has written); a content-addressed name closes
	// the race deterministically with no lock, and subsumes the old dedup scan
	// for free (same bytes → same name).
	const hash = createHash("sha256").update(data).digest("hex");
	const backup = `${profilesPath}.corrupt-${hash}`;

	// Stage the bytes in a private temp file FIRST, fully written and mode-pinned,
	// then publish the canonical name with an atomic `link()`. This is what makes
	// the canonical backup safe to reuse under concurrency: `link()` only ever
	// exposes `backup` once it points at fully written content, so a losing racer
	// that observes EEXIST reads COMPLETE bytes (never a half-finished write that
	// would fail the equality check and fan out into a second copy). `link()`
	// also refuses to follow or overwrite a pre-existing symlink at the canonical
	// name, and the reuse read below opens with O_NOFOLLOW — so a symlink
	// squatting the canonical path can neither redirect the reused read nor a
	// chmod outside the profile store.
	const tmp = `${profilesPath}.corrupt-tmp-${randomUUID()}`;
	let stagedFd: number | undefined;
	try {
		// Create-exclusive (O_EXCL) + no-follow (O_NOFOLLOW) with a restrictive
		// mode up front (never the 0666 umask default), so a credential temp is
		// never briefly world-readable and a symlink can neither be followed nor
		// pre-created at the temp path. Then write and re-tighten the exact mode
		// (create mode is umask-masked) THROUGH THE FD via `fchmodSync` — never a
		// pathname `chmodSync`, which a symlink swapped in after the file closed
		// could redirect to a target outside the profile store.
		stagedFd = openSync(
			tmp,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			mode,
		);
		writeFileSync(stagedFd, data);
		pinFdMode(stagedFd, mode);
	} catch {
		// Could not even stage the temp copy — best-effort, give up cleanly.
		if (stagedFd !== undefined) closeQuietly(stagedFd);
		removeQuietly(tmp);
		return { backup, backedUp: false };
	}
	closeQuietly(stagedFd);

	try {
		// Publish under a BOUNDED, DETERMINISTIC set of content-addressed names:
		// the canonical name first, then a single `.dup` fallback for the
		// (astronomically unlikely) case where the canonical name is squatted by
		// a non-matching or symlinked file. Both names are pure functions of the
		// corrupt bytes, so repeated recoveries of the same corruption always map
		// to the SAME (at most two) files and REUSE them — never a fresh
		// random-suffixed copy per run. If BOTH names are unusable (e.g. an
		// attacker squatting both with symlinks), we stop after preserving the
		// original on disk rather than accumulate unbounded credential copies.
		for (const name of [backup, `${backup}.dup`]) {
			if (publishBackup(tmp, name, data, mode)) {
				return { backup: name, backedUp: true };
			}
		}
		return { backup, backedUp: false };
	} finally {
		// Drop the temp NAME. Whether we linked (content also at a published
		// name) or gave up, unlinking the temp name never removes the
		// hard-linked content it published elsewhere.
		removeQuietly(tmp);
	}
}

/**
 * Publish the mode-pinned `tmp` under content-addressed `name` via an atomic
 * `link()`, or REUSE `name` if it already holds these exact bytes. Returns
 * `true` when `name` ends up as a usable regular-file backup of `data`, `false`
 * when `name` is unusable (squatted by a symlink / non-matching file, or a
 * non-EEXIST link error) so the caller can try the next name.
 *
 * `link()` never follows or overwrites a pre-existing symlink at `name`, and the
 * hard link inherits `tmp`'s already-pinned mode — so no post-publish
 * pathname-based chmod (which a symlink swap could redirect outside the store)
 * is needed.
 */
function publishBackup(
	tmp: string,
	name: string,
	data: Buffer,
	mode: number,
): boolean {
	try {
		linkSync(tmp, name);
		return true;
	} catch (err) {
		// EEXIST: the name already exists. Reuse it iff it is a regular file with
		// these exact bytes (and a repairable mode); otherwise it is unusable.
		if (isRecord(err) && err.code === "EEXIST") {
			return reuseCanonicalBackup(name, data, mode);
		}
		return false;
	}
}

/** Best-effort unlink that swallows ENOENT and any other error. */
function removeQuietly(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		/* best-effort cleanup */
	}
}

/**
 * Does the path ENTRY itself exist, without following a final symlink? Uses
 * `lstatSync`, so a DANGLING symlink (link present, target absent) counts as
 * "exists" — distinguishing a broken/unreadable profiles path from a genuinely
 * absent one when a `readFileSync` returns ENOENT.
 */
/** Error codes from `lstatSync` that prove the entry is absent. */
const ABSENT_ENTRY_CODES = new Set(["ENOENT", "ENOTDIR"]);

/** How often `pathEntryExists` re-stats after an inconclusive failure. */
const LSTAT_ATTEMPTS = 5;
const LSTAT_RETRY_MS = 20;

/**
 * Whether a path entry is present (not following symlinks).
 *
 * Only ENOENT, or ENOTDIR (a parent is a regular file, so nothing can be
 * stored there), from `lstat` PROVES the entry is absent. Any OTHER failure
 * (EACCES, EPERM, EBUSY, EIO…) means the path may be present but
 * unstattable: treat it as "exists/unreadable" so `loadProfiles` routes it
 * to the protected throw path instead of seeding over an unreadable store.
 *
 * Such a failure can also be transient: on Windows, a file system filter
 * (an antivirus scanning a freshly created data directory) briefly makes
 * `lstat` of an absent file fail with EPERM or EBUSY. Taken at face value,
 * that reported a never-created profiles.json as "exists but unreadable" and
 * skipped seeding with a warning. So re-stat a few
 * times before concluding; a persistent failure still counts as present.
 */
export function pathEntryExists(
	path: string,
	lstat: (path: string) => unknown = lstatSync,
	pause: (ms: number) => void = sleepSync,
): boolean {
	for (let attempt = 1; ; attempt++) {
		try {
			lstat(path);
			return true;
		} catch (err) {
			if (isRecord(err) && ABSENT_ENTRY_CODES.has(String(err.code)))
				return false;
			if (attempt >= LSTAT_ATTEMPTS) return true;
			pause(LSTAT_RETRY_MS);
		}
	}
}

/** Block the thread for `ms` milliseconds (startup code is synchronous). */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Reuse an existing content-addressed canonical backup iff it is a REGULAR file
 * whose bytes match `data`. Opens with O_NOFOLLOW and operates on the resulting
 * fd (fstat/read/fchmod), so a symlink squatting the canonical name is rejected
 * (ELOOP) and can never redirect the read or a chmod to a target outside the
 * profile store. Re-tightens a stale/world-readable mode on the same fd (an
 * older run may have created it 0644 before profiles.json was locked to 0600).
 */
function reuseCanonicalBackup(
	backup: string,
	data: Buffer,
	mode: number,
): boolean {
	let fd: number | undefined;
	try {
		// O_NONBLOCK so a canonical name pre-created as a FIFO (or other blocking
		// special file) can NEVER hang this open indefinitely waiting for a peer
		// — with O_NONBLOCK the open returns at once, `fstatSync` sees a
		// non-regular entry, and we reject it below. For a regular file
		// O_NONBLOCK is a no-op (reads are unaffected), and we never `readFileSync`
		// a candidate that failed the `isFile()` gate, so a FIFO is never read.
		fd = openSync(
			backup,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const st = fstatSync(fd);
		if (!st.isFile()) return false; // reject symlink target / non-regular / FIFO
		// Reject a HARD-LINK squat: O_NOFOLLOW blocks symlinks but not a
		// pre-existing hard link to a same-byte file OUTSIDE this directory —
		// reusing it would report a foreign inode as our backup and let the
		// `fchmodSync` below change that outside inode's permissions. A backup we
		// published (link → unlink temp) settles at nlink === 1, so anything with
		// extra links is not an independently owned copy. (A racer reusing the
		// canonical name in the microscopic window before the publisher unlinks
		// its temp may see nlink === 2 and fall through to the bounded `.dup`
		// name — a spurious second file at worst, never an unbounded fan-out.)
		if (st.nlink !== 1) return false;
		if (!readFileSync(fd).equals(data)) return false;
		if ((st.mode & 0o777) !== mode) {
			try {
				pinFdMode(fd, mode);
			} catch {
				// Could not re-tighten a stale/world-readable candidate. Do NOT
				// claim it as a safe backup — reporting it as reused would leave
				// credentials at a wider mode than promised. Return false so the
				// caller publishes a freshly mode-pinned copy under the next name.
				return false;
			}
		}
		return true;
	} catch {
		// ELOOP (symlink, blocked by O_NOFOLLOW), ENOENT, unreadable, etc.
		return false;
	} finally {
		if (fd !== undefined) closeQuietly(fd);
	}
}

/** Best-effort fd close that swallows any error. */
function closeQuietly(fd: number): void {
	try {
		closeSync(fd);
	} catch {
		/* best-effort close */
	}
}

/** Back up the corrupt file (best-effort) and throw a recoverable error. */
function throwCorruptProfiles(
	profilesPath: string,
	data: Buffer,
	detail: string,
): never {
	const { backup, backedUp } = backupCorruptProfiles(profilesPath, data);
	const backupNote = backedUp
		? `Its contents were backed up to ${backup}. `
		: `A backup could not be written, but the original file is still on disk untouched. `;
	throw new Error(
		`profiles.json at ${profilesPath} is corrupt (${detail}). ${backupNote}` +
			`Refusing to overwrite it to avoid destroying your saved profiles — ` +
			`fix or remove the file, then re-run.`,
	);
}

/**
 * Load c8ctl profiles from profiles.json.
 *
 * A MISSING file legitimately means "no profiles yet" → `[]`. But a file that
 * exists and cannot be read/parsed is NOT empty — it is corrupt or transiently
 * unreadable (e.g. a torn write from a crash or two c8ctl processes racing).
 * Returning `[]` in that case is catastrophic: the very next `saveProfiles`
 * (via `addProfile`/`ensureDefaultProfile`/`removeProfile`) would overwrite the
 * file with a truncated set, silently DESTROYING every saved profile. So we
 * distinguish the two: absent → `[]`; present-but-unreadable → THROW (after
 * preserving the original bytes in a content-addressed backup), so no caller can
 * mistake corruption for emptiness and clobber the user's profiles.
 */
export function loadProfiles(dataDir?: string): Profile[] {
	const profilesPath = getProfilesPath(dataDir, false);

	let data: Buffer;
	let fd: number | undefined;
	try {
		// Open the PRIMARY profiles path NON-BLOCKING before reading: a
		// profiles.json pre-created as a FIFO (or other blocking special file)
		// would make a plain `readFileSync` hang startup FOREVER waiting for a
		// writer. With O_NONBLOCK the open returns at once and the `fstatSync`
		// gate below rejects a non-regular entry before any read — mirroring the
		// canonical-backup reuse path. O_NONBLOCK is a no-op for regular files
		// (reads are unaffected). We deliberately DO follow symlinks here (no
		// O_NOFOLLOW): reading THROUGH a valid symlink to a regular file is the
		// documented behaviour, and a DANGLING symlink still surfaces as ENOENT
		// and is handled below.
		fd = openSync(profilesPath, constants.O_RDONLY | constants.O_NONBLOCK);
		const st = fstatSync(fd);
		if (!st.isFile()) {
			// A non-regular entry (FIFO, device, socket, directory) squats the
			// profiles path. This is NOT "no profiles yet" — refuse to proceed so
			// a later save cannot replace it and silently lose the user's intent.
			throw new Error(
				`profiles file at ${profilesPath} is not a regular file (e.g. a ` +
					`FIFO, device, or directory). Refusing to treat it as empty (that ` +
					`would overwrite your saved profiles) — fix or remove it, then ` +
					`re-run.`,
			);
		}
		data = readFileSync(fd);
	} catch (err) {
		// A MISSING file (ENOENT) legitimately means "no profiles yet" → [].
		// Any OTHER read error (permissions, a transiently inaccessible parent,
		// an I/O fault) is NOT emptiness: `existsSync` can't tell these apart —
		// it returns false for an unstattable path too — so we key strictly on
		// ENOENT and route every other failure to the protected throw path, so
		// seeding can never proceed from a false "empty" state and clobber the
		// user's saved profiles.
		// ENOTDIR: a parent of the profiles path is a regular file, so no
		// profiles can be stored there — "no profiles yet", provided `lstatSync`
		// confirms the entry is absent. A later write reports the bad directory
		// through `DataDirWriteError`.
		if (
			isRecord(err) &&
			err.code === "ENOTDIR" &&
			!pathEntryExists(profilesPath)
		) {
			return [];
		}
		if (isRecord(err) && err.code === "ENOENT") {
			// `openSync` also returns ENOENT for a DANGLING symlink (the link
			// exists, its target does not). That is NOT "no profiles yet": a
			// later `saveProfiles` rename would replace the link and the user's
			// intended target is lost. `lstatSync` inspects the path entry
			// ITSELF without following it — if it succeeds, something is present
			// (a broken symlink or other non-regular entry) and we must NOT treat
			// it as empty. Only a genuinely absent entry (lstat also ENOENT)
			// means "no profiles yet".
			if (pathEntryExists(profilesPath)) {
				throw new Error(
					`profiles file at ${profilesPath} exists but its contents could not ` +
						`be read (e.g. a dangling symlink). Refusing to treat it as empty ` +
						`(that would overwrite your saved profiles) — fix or remove it, ` +
						`then re-run.`,
				);
			}
			return [];
		}
		// A well-formed error we threw ourselves (the non-regular-entry gate
		// above) carries no fs `code` — surface it verbatim rather than
		// re-wrapping it as a raw read failure.
		if (!(isRecord(err) && typeof err.code === "string")) {
			throw err;
		}
		// A permission problem on the data directory or a parent: report it
		// as a data-directory error (still a throw, never "empty").
		if (DATA_DIR_READ_ERRORS.has(err.code)) {
			throw new DataDirWriteError(dirname(profilesPath), err.code, err, "read");
		}
		throw new Error(
			`Failed to read profiles at ${profilesPath}: ${err instanceof Error ? err.message : String(err)}. ` +
				`Refusing to treat an unreadable profiles file as empty (that would ` +
				`overwrite your saved profiles).`,
		);
	} finally {
		if (fd !== undefined) closeQuietly(fd);
	}

	try {
		// Decode with FATAL UTF-8: a lenient `Buffer.toString("utf-8")` silently
		// replaces malformed bytes with U+FFFD, so invalid bytes inside a quoted
		// JSON value would still `JSON.parse` and validate as a healthy profile —
		// letting a later save rewrite the file and lose the original bytes with
		// no `.corrupt-*` backup. Route a decode failure through the same backup
		// + throw path as a parse failure.
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(data);
		} catch {
			throwCorruptProfiles(
				profilesPath,
				data,
				"contains invalid UTF-8 byte sequences",
			);
		}
		const parsed: unknown = JSON.parse(text);
		const profiles = extractValidProfiles(parsed);
		if (profiles === null) {
			// Syntactically valid JSON, but not a valid profiles file. Treating
			// this as "no profiles" would let a subsequent save clobber it, so
			// back it up and throw exactly as for an unparseable file.
			throwCorruptProfiles(
				profilesPath,
				data,
				'does not contain a valid "profiles" array',
			);
		}
		return profiles;
	} catch (err) {
		if (err instanceof SyntaxError) {
			// The file exists but is corrupt/torn. Preserve the original bytes in
			// a backup (best-effort) so nothing is lost, then throw — never treat
			// corruption as "no profiles", which would let a subsequent save
			// clobber the file.
			throwCorruptProfiles(
				profilesPath,
				data,
				`could not be parsed: ${err.message}`,
			);
		}
		throw err;
	}
}

/**
 * Save c8ctl profiles to profiles.json ATOMICALLY.
 *
 * A bare `writeFileSync` truncates the target and then streams the new bytes, so
 * a crash, a full disk, or a second c8ctl process reading mid-write can observe
 * a TORN file — which `loadProfiles` then can't parse, and (pre-fix) treated as
 * "no profiles", cascading into a total wipe. Writing to a same-directory temp
 * file and `rename`-ing over the target makes the swap atomic: a reader sees
 * either the whole old file or the whole new one, never a partial one.
 */
export function saveProfiles(profiles: Profile[], dataDir?: string): void {
	if (dataDir !== undefined) {
		try {
			mkdirSync(dataDir, { recursive: true });
		} catch (err) {
			throw dataDirError(err, dataDir);
		}
	}
	const profilesPath = getProfilesPath(dataDir);
	const profilesFile: ProfilesFile = { profiles };
	// Randomise the temp name and open it EXCLUSIVE + no-follow (O_EXCL |
	// O_NOFOLLOW) below. The old `<pid>.<ms>.tmp` name was predictable, so in a
	// writable/shared data directory an attacker could pre-create a symlink at
	// that path; a default truncating open would then FOLLOW it and redirect the
	// serialized credentials outside the profile store. A random name is
	// unguessable and O_EXCL|O_NOFOLLOW refuses to open an existing entry
	// (symlink included), so the temp file can neither be redirected nor
	// clobbered by another entry.
	const tmp = `${profilesPath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
	// Preserve the existing file's permission bits (e.g. 0600) so an atomic
	// replace never silently widens a user-protected profiles.json — it holds
	// client secrets and passwords — to the umask default.
	const mode = fileMode(profilesPath);
	let fd: number | undefined;
	try {
		// Create-exclusive (O_EXCL) + no-follow (O_NOFOLLOW) with a restrictive
		// mode up front (never the 0666 umask default): a crash between write and
		// rename otherwise leaves a `.tmp` holding credentials with broader
		// permissions, and O_EXCL never truncates/follows a pre-existing entry
		// (symlink included). Write and re-tighten the exact source mode THROUGH
		// THE FD via `fchmodSync` (create mode is umask-masked) — never a pathname
		// `chmodSync`, which a symlink swapped in after the file closed could
		// redirect outside the profile store. Close before the rename so Windows
		// (which refuses to rename an open file) can swap it atomically.
		fd = openSync(
			tmp,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			mode ?? 0o600,
		);
		writeFileSync(fd, JSON.stringify(profilesFile, null, 2));
		if (mode !== undefined) pinFdMode(fd, mode);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, profilesPath);
	} catch (err) {
		// Any failure — including the initial write (e.g. a full disk) — must not
		// leave the temp file (or its fd) behind.
		if (fd !== undefined) closeQuietly(fd);
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		throw dataDirError(err, dirname(profilesPath));
	}
}

/**
 * Get a c8ctl profile by name
 */
export function getProfile(
	name: string,
	dataDir?: string,
): Profile | undefined {
	const profiles = loadProfiles(dataDir);
	return profiles.find((p) => p.name === name);
}

/**
 * Add a c8ctl profile, replacing one with the same name. A profile without
 * an `id` keeps the id of the profile it replaces, or gets a new one.
 */
export function addProfile(profile: Profile, dataDir?: string): void {
	const profiles = loadProfiles(dataDir);

	// Check if profile already exists
	const existingIndex = profiles.findIndex((p) => p.name === profile.name);
	const id = profile.id ?? profiles[existingIndex]?.id ?? randomUUID();
	if (existingIndex >= 0) {
		profiles[existingIndex] = { ...profile, id };
	} else {
		profiles.push({ ...profile, id });
	}

	// Clear the tombstone BEFORE writing 'local': if the state write fails,
	// nothing is saved, so add reports failure truthfully and a retry does not
	// hit profile-exists. If the profile write then fails, put the tombstone
	// back (best effort) so the removed profile is not reseeded.
	let clearsTombstone = false;
	if (profile.name === DEFAULT_PROFILE) {
		try {
			clearsTombstone = isDefaultProfileRemoved(dataDir);
		} catch {
			// Unreadable state.json suppresses seeding just like a tombstone, and
			// setDefaultProfileRemoved replaces it below: restore a tombstone if
			// the profile write then fails, so 'local' is not reseeded.
			clearsTombstone = true;
		}
	}
	if (profile.name === DEFAULT_PROFILE) {
		setDefaultProfileRemoved(false, dataDir);
	}
	try {
		saveProfiles(profiles, dataDir);
	} catch (err) {
		if (clearsTombstone) {
			try {
				setDefaultProfileRemoved(true, dataDir);
			} catch {
				/* best effort */
			}
		}
		throw err;
	}
}

/**
 * Remove a c8ctl profile by name from profiles.json only; the CLI session
 * is left as is.
 */
export function removeStoredProfile(name: string, dataDir?: string): boolean {
	const profiles = loadProfiles(dataDir);
	const filtered = profiles.filter((p) => p.name !== name);

	if (filtered.length === profiles.length) {
		return false;
	}

	// Publish the tombstone BEFORE deleting 'local': if the state write fails,
	// the profile is still saved and a retry can repair it; and a concurrent
	// ensureDefaultProfile() that sees 'local' missing already sees the
	// tombstone, so it does not reseed it.
	if (name === DEFAULT_PROFILE) {
		setDefaultProfileRemoved(true, dataDir);
	}
	saveProfiles(filtered, dataDir);
	return true;
}

/**
 * Remove a c8ctl profile by name, and clear the CLI session's active
 * profile when it was this one. With an explicit `dataDir`, the session
 * (which lives in the default data dir) is left as is.
 */
export function removeProfile(name: string, dataDir?: string): boolean {
	const active = dataDir === undefined && isActiveProfile(name);

	if (!removeStoredProfile(name, dataDir)) {
		return false;
	}

	// If the removed profile was the active session profile, clear it
	// so `which profile` doesn't report a ghost profile.
	if (active) {
		clearActiveProfile();
	}

	return true;
}

/**
 * Whether the session's active profile is this profile, by its name or, for
 * an imported Modeler connection, by `modeler:<name or id>`.
 */
export function isActiveProfile(name: string): boolean {
	const { activeProfile } = c8ctl;
	if (activeProfile == null) {
		return false;
	}
	return (
		activeProfile === name || getProfileOrModeler(activeProfile)?.name === name
	);
}

// ============================================================================
// Modeler Connection Management - READ-ONLY from settings.json
// ============================================================================

export const MODELER_PREFIX = "modeler:";

interface ModelerSettingsFile {
	"connectionManagerPlugin.c8connections"?: Connection[];
	/** Set by a Modeler that copied its connections into c8ctl profiles. */
	"connectionManagerPlugin.c8connectionsImported"?: boolean;
	[key: string]: unknown;
}

function loadModelerSettings(modelerDir?: string): ModelerSettingsFile {
	const settingsPath = getModelerSettingsPath(modelerDir);

	if (!existsSync(settingsPath)) {
		return {};
	}

	try {
		const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
		return isRecord(settings) ? settings : {};
	} catch {
		return {};
	}
}

/**
 * Load connections from Modeler's settings.json (read-only)
 * These are NOT modified by c8ctl
 */
export function loadModelerConnections(modelerDir?: string): Connection[] {
	const connections =
		loadModelerSettings(modelerDir)["connectionManagerPlugin.c8connections"];

	if (!connections || !Array.isArray(connections)) {
		return [];
	}

	// Filter out invalid connections (must have id)
	return connections.filter((c) => c?.id);
}

/**
 * Whether the Modeler copied its connections into c8ctl profiles. Its
 * `settings.json` then keeps an old copy for earlier Modeler versions, which
 * c8ctl no longer offers: the profiles are the connections.
 */
export function isModelerImported(modelerDir?: string): boolean {
	return (
		loadModelerSettings(modelerDir)[
			"connectionManagerPlugin.c8connectionsImported"
		] === true
	);
}

/**
 * The Modeler connections c8ctl offers next to its profiles: none once the
 * Modeler imported them, and none that a profile took over (same id).
 */
export function loadBridgedModelerConnections(
	profiles: Profile[],
	modelerDir?: string,
): Connection[] {
	if (isModelerImported(modelerDir)) {
		return [];
	}
	const ids = new Set(profiles.map((p) => p.id).filter((id) => id));
	return loadModelerConnections(modelerDir).filter((c) => !ids.has(c.id));
}

/** A Modeler connection as the `modeler:` profile that commands resolve. */
function modelerProfileOf(connection: Connection): ResolvedProfile {
	const profile = connectionToProfile(connection);
	return {
		...profile,
		name: `${MODELER_PREFIX}${profile.name}`,
		connectionId: connection.id,
	};
}

/**
 * Get all profiles including c8ctl profiles and Modeler connections
 * Modeler connections are prefixed with "modeler:" and keep their
 * connection's id, which is the key of their stored login.
 */
export function getAllProfiles(): ResolvedProfile[] {
	const c8ctlProfiles = loadProfiles();
	const modelerConnections = loadBridgedModelerConnections(c8ctlProfiles);

	// Convert Modeler connections to Profile format with "modeler:" prefix
	const modelerProfiles = modelerConnections.map(modelerProfileOf);

	return [...c8ctlProfiles, ...modelerProfiles];
}

/**
 * Get a profile by name, checking both c8ctl and Modeler sources
 * For Modeler profiles, accepts name with or without "modeler:" prefix.
 * A Modeler connection that a profile took over (same id) resolves to
 * that profile; once the Modeler imported its connections, only those do.
 */
export function getProfileOrModeler(
	name: string,
	dirs: DataDirs = {},
): ResolvedProfile | undefined {
	// Try c8ctl profiles first
	const c8ctlProfile = getProfile(name, dirs.dataDir);
	if (c8ctlProfile) {
		return c8ctlProfile;
	}

	// Try Modeler connections (with or without prefix)
	const modelerName = name.startsWith(MODELER_PREFIX)
		? name.slice(MODELER_PREFIX.length)
		: name;
	const modelerConnections = loadModelerConnections(dirs.modelerDir);
	const modelerConnection = modelerConnections.find(
		(c) => c.name === modelerName || c.id === modelerName,
	);

	if (modelerConnection) {
		const takenOver = findTakenOverProfile(modelerConnection, dirs.dataDir);
		if (takenOver) {
			return takenOver;
		}
		if (isModelerImported(dirs.modelerDir)) {
			return undefined;
		}

		return modelerProfileOf(modelerConnection);
	}

	return undefined;
}

/**
 * The c8ctl profile that took a Modeler connection over: the one with the
 * connection's id.
 */
export function findTakenOverProfile(
	connection: Connection,
	dataDir?: string,
): Profile | undefined {
	if (!connection.id) {
		return undefined;
	}
	return loadProfiles(dataDir).find((p) => p.id === connection.id);
}

// ============================================================================
// Conversion Utilities
// ============================================================================

/**
 * Convert a Connection to ClusterConfig for API client use
 */
export function connectionToClusterConfig(conn: Connection): ClusterConfig {
	if (conn.targetType === TARGET_TYPES.CAMUNDA_CLOUD) {
		const audience = conn.audience?.trim();
		const oAuthUrl = conn.oauthURL?.trim();
		const scope = conn.scope?.trim();

		return {
			baseUrl: conn.camundaCloudClusterUrl || "",
			clientId: conn.camundaCloudClientId,
			clientSecret: conn.camundaCloudClientSecret,
			audience: audience || undefined,
			oAuthUrl: oAuthUrl || "https://login.cloud.camunda.io/oauth/token",
			scope: scope || undefined,
		};
	}

	// Self-hosted
	const config: ClusterConfig = {
		baseUrl: conn.contactPoint || "http://localhost:8080/v2",
	};

	if (conn.authType === AUTH_TYPES.BASIC) {
		config.username = conn.basicAuthUsername;
		config.password = conn.basicAuthPassword;
	} else if (conn.authType === AUTH_TYPES.OAUTH) {
		config.clientId = conn.clientId;
		config.clientSecret = conn.clientSecret;
		config.oAuthUrl = conn.oauthURL;
		config.audience = conn.audience;
		config.scope = conn.scope;
	}

	return config;
}

/**
 * Convert Connection to Profile format
 * Used to convert read-only Modeler connections to c8ctl Profile format
 */
export function connectionToProfile(conn: Connection): Profile {
	const config = connectionToClusterConfig(conn);

	return {
		name: conn.name || conn.id,
		baseUrl: config.baseUrl,
		clientId: config.clientId,
		clientSecret: config.clientSecret,
		audience: config.audience,
		oAuthUrl: config.oAuthUrl,
		scope: config.scope,
		username: config.username,
		password: config.password,
		defaultTenantId: conn.tenantId,
	};
}

/**
 * The stored login of a profile. Its key is the profile's id, or the id of
 * the Modeler connection, as in `services/auth.ts`.
 */
function userLoginOf(
	profile: ResolvedProfile,
	dataDir: string,
): UserLogin | undefined {
	const key = profile.connectionId ?? profile.id;
	return key !== undefined && hasStoredLogin(key, dataDir)
		? { key, dataDir, profile: profile.name }
		: undefined;
}

/**
 * Convert Profile to ClusterConfig for API client use. `dirs.dataDir` is
 * where the profile's login is stored, if the user logged in.
 */
export function profileToClusterConfig(
	profile: ResolvedProfile,
	dirs: DataDirs = {},
): ClusterConfig {
	const userLogin = userLoginOf(profile, dirs.dataDir ?? getUserDataDir());
	return {
		...(userLogin && { userLogin }),
		baseUrl: userLogin ? userLoginBaseUrl(profile.baseUrl) : profile.baseUrl,
		clientId: profile.clientId,
		clientSecret: profile.clientSecret,
		audience: profile.audience,
		oAuthUrl: profile.oAuthUrl,
		scope: profile.scope,
		username: profile.username,
		password: profile.password,
		headers: profile.headers,
		exactBaseUrl: profile.exactBaseUrl,
		authStrategy: profile.authStrategy,
	};
}

/**
 * Get display label for a connection
 */
export function getConnectionLabel(conn: Connection): string {
	if (conn.name) {
		return conn.name;
	}

	// Fallback to URL-based label like Modeler does
	const url =
		conn.targetType === TARGET_TYPES.CAMUNDA_CLOUD
			? conn.camundaCloudClusterUrl
			: conn.contactPoint;

	return url ? `Unnamed (${url})` : "Unnamed connection";
}

/**
 * Get auth type label for display
 */
export function getAuthTypeLabel(conn: Connection): string {
	if (conn.targetType === TARGET_TYPES.CAMUNDA_CLOUD) {
		return "OAuth (Cloud)";
	}

	switch (conn.authType) {
		case AUTH_TYPES.BASIC:
			return "Basic";
		case AUTH_TYPES.OAUTH:
			return "OAuth";
		default:
			return "None";
	}
}

/**
 * Get target type label for display
 */
export function getTargetTypeLabel(conn: Connection): string {
	return conn.targetType === TARGET_TYPES.CAMUNDA_CLOUD
		? "Camunda Cloud"
		: "Self-Hosted";
}

// ============================================================================
// Session State Management
// ============================================================================

/** The default profile used when no profile has been explicitly selected */
export const DEFAULT_PROFILE = "local";

/** The default profile configuration that matches the previous localhost fallback */
export const DEFAULT_PROFILE_CONFIG: Profile = {
	name: DEFAULT_PROFILE,
	baseUrl: "http://localhost:8080/v2",
	username: "demo",
	password: "demo",
};

/** A seeding warning, printed by `printSessionNotice()` once the output mode is known. */
let seedingWarning: string | undefined;

/** Whether the data directory itself can be listed. */
function isDataDirReadable(): boolean {
	try {
		// Listing (R) is not enough: a 0400 directory lists but cannot be
		// traversed (X), so reading the files inside it still fails.
		const dir = getUserDataDir();
		accessSync(dir, fsConstants.R_OK | fsConstants.X_OK);
		readdirSync(dir);
		return true;
	} catch {
		return false;
	}
}

/**
 * Keep a seeding failure for later: `ensureDefaultProfile` runs before the
 * global flags apply, so printing now would ignore `--json` and `--quiet`.
 * An unreadable data directory gets no warning at all: a command that needs
 * the profiles reports it with the single `data-dir-unavailable` line, and
 * one that doesn't (`--version`, `help`) should not be noisy about it. A
 * state file that cannot be read inside a readable directory (a directory
 * or dangling symlink in its place) still gets the warning.
 */
function deferSeedingWarning(err: unknown): void {
	if (err instanceof C8ctlError && err.code === "data-dir-unavailable") return;
	const message = err instanceof Error ? err.message : String(err);
	if (message.startsWith("cannot read ") && !isDataDirReadable()) return;
	seedingWarning = `Skipping default-profile seeding: ${message}`;
}

/**
 * Ensure the default 'local' profile exists in profiles.json.
 * If no 'local' profile is configured, creates one with the localhost defaults.
 *
 * Runs on virtually every command (via `loadSessionState`). It MUST NOT be the
 * thing that destroys a user's profiles: if `getProfile` throws because
 * profiles.json is present but unreadable/corrupt, seeding here would reload the
 * (still-unreadable) file, see zero profiles, and overwrite it — wiping every
 * saved profile. So on a read failure we warn and leave the file untouched
 * rather than reseed. `loadProfiles` already preserved the original bytes.
 */
export function ensureDefaultProfile(): void {
	// Seeding is best-effort: when the data directory cannot be created or
	// written, every command must still start (`--version`, `help`, and
	// `setup`, whose preflight reports the problem with its fix). A command
	// that really writes state fails later with an actionable error.
	try {
		ensureUserDataDir();
	} catch (err) {
		if (err instanceof DataDirWriteError) return;
		throw err;
	}
	// A deliberate `remove profile local` sticks: resolution then
	// falls back to the built-in default in memory, without writing it.
	let existing: Profile | undefined;
	try {
		if (isDefaultProfileRemoved()) return;
		existing = getProfile(DEFAULT_PROFILE);
	} catch (err) {
		deferSeedingWarning(err);
		return;
	}
	// Re-check the tombstone right before seeding: a concurrent
	// `remove profile local` writes it before deleting the profile, so a
	// missing 'local' with a tombstone now present is a removal, not a first run.
	if (!existing) {
		try {
			if (isDefaultProfileRemoved()) return;
		} catch (err) {
			deferSeedingWarning(err);
			return;
		}
		try {
			addProfile({ ...DEFAULT_PROFILE_CONFIG });
		} catch (err) {
			if (!(err instanceof DataDirWriteError)) throw err;
		}
	}
}

/**
 * Load session state from disk and populate c8ctl runtime object.
 *
 * activeProfile is left undefined when the user has not explicitly selected
 * one (via `c8ctl use profile`).  resolveClusterConfig() will then fall
 * through to env vars before using the default 'local' profile.
 */
export function loadSessionState(): SessionState {
	// Always make sure the 'local' profile exists in profiles.json
	ensureDefaultProfile();

	const path = getSessionStatePath(false);

	if (!existsSync(path)) {
		return {
			activeProfile: c8ctl.activeProfile,
			activeTenant: c8ctl.activeTenant,
			outputMode: c8ctl.outputMode,
		};
	}

	try {
		const data = readFileSync(path, "utf-8");
		const state: Record<string, unknown> = JSON.parse(data);

		c8ctl.activeProfile =
			typeof state.activeProfile === "string" ? state.activeProfile : undefined;
		c8ctl.activeTenant =
			typeof state.activeTenant === "string" ? state.activeTenant : undefined;
		c8ctl.outputMode = state.outputMode === "json" ? "json" : "text";
		persistedOutputMode = c8ctl.outputMode;

		const session = sessionProfile(
			c8ctl.activeProfile,
			typeof state.activeProfileId === "string"
				? state.activeProfileId
				: undefined,
		);
		if (session) c8ctl.activeProfile = session.name;
		loadedProfile = session?.id
			? { name: c8ctl.activeProfile, id: session.id }
			: undefined;
		if (session?.persist) {
			migrateSessionFile(path, data, state, session.name, session.id);
		}
		if (session?.renamedFrom !== undefined) {
			sessionNotice = `Active profile '${session.renamedFrom}' was renamed to '${session.name}'.`;
		}

		return {
			activeProfile: c8ctl.activeProfile,
			activeTenant: c8ctl.activeTenant,
			outputMode: c8ctl.outputMode,
			skipDeployConfirm: state.skipDeployConfirm === true,
		};
	} catch {
		return {
			activeProfile: c8ctl.activeProfile,
			activeTenant: c8ctl.activeTenant,
			outputMode: c8ctl.outputMode,
		};
	}
}

/**
 * The active profile and id the session loaded. Saves that don't select a
 * profile keep following this id, so a rename after loading doesn't make
 * the session switch to another profile that took the old name.
 */
let loadedProfile: { name: string | undefined; id: string } | undefined;

/** A notice from `loadSessionState()`, printed once the output mode is known. */
let sessionNotice: string | undefined;

/**
 * Print the notice `loadSessionState()` left, if any. Called after the
 * global flags apply, so `--json` and `--quiet` are honoured.
 */
export function printSessionNotice(): void {
	if (seedingWarning !== undefined) {
		if (!c8ctl.quiet) getLogger().warn(seedingWarning);
		seedingWarning = undefined;
	}
	if (sessionNotice === undefined) return;
	getLogger().info(sessionNotice, { stream: "stderr" });
	sessionNotice = undefined;
}

/**
 * The session's active profile by its stored id, so a profile a host
 * renamed stays active under its new name. A session without an id, an id
 * no profile or several profiles have, resolves by name, as before profiles
 * had ids. `persist` when the session file needs the new name or id;
 * `undefined` when the profiles can't be read, so the session stays as is.
 */
function sessionProfile(
	name: string | undefined,
	id: string | undefined,
):
	| { name?: string; id?: string; renamedFrom?: string; persist: boolean }
	| undefined {
	if (name === undefined) return { name, persist: false };
	try {
		const byId = id ? uniqueProfileWithId(id) : undefined;
		if (byId) {
			return byId.name === name
				? { name, id, persist: false }
				: { name: byId.name, id, renamedFrom: name, persist: true };
		}
		const current = profileIdOf(name);
		return { name, id: current, persist: current !== id };
	} catch {
		return undefined;
	}
}

/** The only c8ctl profile with this id; none when no or several have it. */
function uniqueProfileWithId(id: string): Profile | undefined {
	const matches = loadProfiles().filter((p) => p.id === id);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Id of the profile `name` resolves to, if it has one that no other c8ctl
 * profile shares: an ambiguous id could later follow a different profile.
 */
function profileIdOf(name: string | undefined): string | undefined {
	if (name === undefined) return undefined;
	const id = getProfileOrModeler(name)?.id;
	if (!id) return undefined;
	return loadProfiles().filter((p) => p.id === id).length > 1 ? undefined : id;
}

/**
 * The id to save with the active profile. When the profiles can't be read,
 * the stored id stays for the same profile name: a failed read must not
 * look like a removed profile.
 */
function activeProfileIdToSave(name: string | undefined): string | undefined {
	try {
		return profileIdOf(name);
	} catch {
		try {
			const state: Record<string, unknown> = JSON.parse(
				readFileSync(getSessionStatePath(), "utf-8"),
			);
			return state.activeProfile === name &&
				typeof state.activeProfileId === "string"
				? state.activeProfileId
				: undefined;
		} catch {
			return undefined;
		}
	}
}

/**
 * Read `skipDeployConfirm` from the persisted session file.
 *
 * Unlike `loadSessionState()` this does NOT update `c8ctl.*` or
 * `persistedOutputMode`, so it is safe to call mid-handler without
 * clobbering per-invocation overrides like `--json`.
 *
 * Does not create the user data directory: a missing file reads as `false`.
 */
export function readSkipDeployConfirm(): boolean {
	try {
		const data = readFileSync(getSessionStatePath(false), "utf-8");
		const state: Record<string, unknown> = JSON.parse(data);
		return state.skipDeployConfirm === true;
	} catch {
		return false;
	}
}

/**
 * Write `skipDeployConfirm` to the session file without clobbering
 * any other field.  Reads the existing session file, patches the
 * flag, and writes it back.  Creates the file if it does not exist.
 */
export function saveSkipDeployConfirm(value: boolean): void {
	const path = getSessionStatePath();
	try {
		const data = readFileSync(path, "utf-8");
		const parsed: unknown = JSON.parse(data);
		const state = isRecord(parsed) ? parsed : {};
		state.skipDeployConfirm = value;
		try {
			writeFileSync(path, JSON.stringify(state, null, 2), "utf-8");
		} catch (writeErr) {
			throw dataDirError(writeErr, dirname(path));
		}
	} catch (err: unknown) {
		// Missing file — create with the flag. Any other IO or parse
		// error is unexpected and must not silently clobber the file.
		if (err instanceof DataDirWriteError) throw err;
		if (isRecord(err) && err.code === "ENOENT") {
			try {
				writeFileSync(
					path,
					JSON.stringify({ skipDeployConfirm: value }, null, 2),
					"utf-8",
				);
			} catch (writeErr) {
				throw dataDirError(writeErr, dirname(path));
			}
			return;
		}
		throw err;
	}
}

/** Set while `setActiveProfile` saves: an explicit selection goes by name. */
let selectingProfile = false;

/** The only profile with this id, or none (also when profiles can't be read). */
function keptProfile(id: string): { name: string; id: string } | undefined {
	try {
		const p = uniqueProfileWithId(id);
		return p ? { name: p.name, id } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Save session state from c8ctl runtime object to disk
 */
export function saveSessionState(
	state?: SessionState,
	overrides?: { skipDeployConfirm?: boolean },
): void {
	const selecting = state !== undefined || selectingProfile;
	// Use persistedOutputMode (the on-disk value) by default, NOT
	// c8ctl.outputMode — the latter may carry a per-invocation override
	// from --json or C8CTL_OUTPUT_MODE that must not leak to disk (#356).
	//
	// When called without explicit state (e.g. from setActiveProfile),
	// preserve skipDeployConfirm from disk rather than silently dropping it.
	let activeProfile = state?.activeProfile ?? c8ctl.activeProfile;
	let activeProfileId: string | undefined;
	// A save that doesn't select a profile keeps the loaded profile by id,
	// even if a host renamed it (and gave its old name to another) since.
	const kept =
		!selecting &&
		loadedProfile?.id &&
		activeProfile !== undefined &&
		loadedProfile.name === activeProfile
			? keptProfile(loadedProfile.id)
			: undefined;
	if (kept) {
		activeProfile = kept.name;
		activeProfileId = kept.id;
		c8ctl.activeProfile = kept.name;
	} else {
		activeProfileId = activeProfileIdToSave(activeProfile);
	}
	loadedProfile = activeProfileId
		? { name: activeProfile, id: activeProfileId }
		: undefined;
	const stateToSave: SessionState = {
		activeProfile,
		activeProfileId,
		activeTenant: state?.activeTenant ?? c8ctl.activeTenant,
		outputMode: state?.outputMode ?? persistedOutputMode,
		skipDeployConfirm:
			overrides?.skipDeployConfirm ??
			state?.skipDeployConfirm ??
			readSkipDeployConfirm(),
	};

	if (state) {
		c8ctl.activeProfile = state.activeProfile;
		c8ctl.activeTenant = state.activeTenant;
		c8ctl.outputMode = state.outputMode;
		persistedOutputMode = state.outputMode;
	}

	const path = getSessionStatePath();
	try {
		writeSessionFile(
			path,
			JSON.stringify(
				stateToSave,
				(_, value) => (value === undefined ? null : value),
				2,
			),
		);
	} catch (err) {
		throw dataDirError(err, dirname(path));
	}
}

/**
 * Write session.json atomically (same-directory temp file + rename), so a
 * concurrent reader sees the whole old or the whole new session, never a
 * truncated one that would fall back to env vars or `local`.
 */
function writeSessionFile(path: string, content: string): void {
	const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	// Keep the existing file's exact mode: the create mode is filtered by the
	// umask, so a 0640 session would otherwise become 0600 under umask 0077.
	const mode = fileMode(path);
	try {
		fd = openSync(
			tmp,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW,
			mode ?? 0o644,
		);
		writeFileSync(fd, content, "utf-8");
		if (mode !== undefined) pinFdMode(fd, mode);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, path);
	} catch (err) {
		if (fd !== undefined) closeQuietly(fd);
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		throw err;
	}
}

/**
 * Record a migrated or renamed active profile at startup. Only the name and
 * id change; everything else is kept as read. The write is skipped when the
 * file changed since it was read (another process selected a profile), so a
 * delayed startup write never restores a stale selection. Best effort: a
 * later save or startup migrates again.
 */
function migrateSessionFile(
	path: string,
	readContent: string,
	state: Record<string, unknown>,
	name: string | undefined,
	id: string | undefined,
): void {
	try {
		if (readFileSync(path, "utf-8") !== readContent) return;
		const migrated = { ...state, activeProfile: name, activeProfileId: id };
		writeSessionFile(
			path,
			JSON.stringify(
				migrated,
				(_, value) => (value === undefined ? null : value),
				2,
			),
		);
	} catch {
		/* best effort */
	}
}

/**
 * Set active profile/connection in session and persist to disk.
 *
 * Clears `skipDeployConfirm` so the deploy profile selector re-appears
 * after a profile switch (the user told the prompt "always use X", but
 * now the active profile has changed).
 */
export function setActiveProfile(name: string): void {
	c8ctl.activeProfile = name;
	selectingProfile = true;
	try {
		saveSessionState(undefined, { skipDeployConfirm: false });
	} finally {
		selectingProfile = false;
	}
}

/**
 * Set active tenant in session and persist to disk
 */
export function setActiveTenant(tenantId: string): void {
	c8ctl.activeTenant = tenantId;
	saveSessionState();
}

/**
 * Set output mode in session and persist to disk
 */
export function setOutputMode(mode: OutputMode): void {
	c8ctl.outputMode = mode;
	persistedOutputMode = mode;
	saveSessionState();
}

// ============================================================================
// Cluster Configuration Resolution
// ============================================================================

/**
 * Check whether CAMUNDA_* credential env vars are set in the current environment.
 */
export function hasCamundaEnvVars(): boolean {
	return !!(
		process.env.CAMUNDA_BASE_URL ||
		process.env.CAMUNDA_REST_ADDRESS ||
		process.env.CAMUNDA_CLIENT_ID ||
		process.env.CAMUNDA_CLIENT_SECRET ||
		process.env.CAMUNDA_USERNAME ||
		process.env.CAMUNDA_PASSWORD
	);
}

/**
 * Profile fields whose value is a plain string — the only fields
 * `ENV_VAR_PROFILE_MAP` may target, since every CAMUNDA_* env var maps to a
 * single string value. `headers` (a map) and `exactBaseUrl` (a boolean)
 * have no env-var equivalent and are deliberately excluded; `authStrategy`
 * (a validated union) is set by `envVarsToProfile` after validation.
 */
type StringProfileField = {
	[K in keyof Profile]-?: string extends NonNullable<Profile[K]> ? K : never;
}[keyof Profile];

/**
 * The env var → profile field mapping used by --from-file and --from-env.
 *
 * `CAMUNDA_REST_ADDRESS` is intentionally absent: it is an alias for
 * `CAMUNDA_BASE_URL` (which wins when both are set), resolved by
 * `envVarsToProfile` after this map is applied.
 */
export const ENV_VAR_PROFILE_MAP: Record<string, StringProfileField> = {
	CAMUNDA_BASE_URL: "baseUrl",
	CAMUNDA_CLIENT_ID: "clientId",
	CAMUNDA_CLIENT_SECRET: "clientSecret",
	CAMUNDA_OAUTH_URL: "oAuthUrl",
	CAMUNDA_TOKEN_AUDIENCE: "audience",
	CAMUNDA_OAUTH_SCOPE: "scope",
	CAMUNDA_USERNAME: "username",
	CAMUNDA_PASSWORD: "password",
	CAMUNDA_DEFAULT_TENANT_ID: "defaultTenantId",
};

/**
 * Parse a .env file into a key-value map.
 * Handles # comments, blank lines, optional `export` prefix, single/double quotes.
 */
export function parseEnvFile(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const raw of content.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		// Strip optional `export ` prefix
		const stripped = line.startsWith("export ") ? line.slice(7) : line;
		const eqIdx = stripped.indexOf("=");
		if (eqIdx === -1) continue;
		const key = stripped.slice(0, eqIdx).trim();
		let value = stripped.slice(eqIdx + 1).trim();
		// Strip surrounding quotes
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		result[key] = value;
	}
	return result;
}

/**
 * Set one header on `target`, replacing any existing key that differs only
 * in case rather than adding a second, differently-cased entry. HTTP
 * header names are case-insensitive; a plain `Record<string, string>` is
 * not, so this normalizes that for any code merging header maps built from
 * user input (e.g. `parseHeaderFlags`).
 */
export function setHeaderCaseInsensitive(
	target: Record<string, string>,
	name: string,
	value: string,
): void {
	const existingKey = Object.keys(target).find(
		(k) => k.toLowerCase() === name.toLowerCase(),
	);
	if (existingKey !== undefined && existingKey !== name) {
		delete target[existingKey];
	}
	target[name] = value;
}

/**
 * RFC 7230 `token` grammar — the only characters a valid HTTP header name
 * may contain. Rejects e.g. a space in the name early, rather than letting
 * it reach `Headers.set()` at request time.
 */
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Parse repeatable `--header "Name: value"` flags into a header map.
 * Splits each entry on the first colon; the name and value are trimmed.
 * Throws with a message describing the problem when a header is missing
 * its colon separator, has an empty or malformed name, or has a value
 * containing CR/LF — validating this at parse time surfaces a clean
 * `Invalid --header` error immediately, rather than persisting the
 * profile successfully and only failing later, at request time, when
 * `Headers.set()` itself rejects the same input.
 *
 * Error messages never include the raw entry or its value: a header value
 * is typically a secret (an API key, a bearer token), and echoing it back
 * would leak it into logs or CI output on a typo. Only the header *name*
 * is ever quoted, since it identifies which `--header` was malformed
 * without exposing what it was carrying.
 *
 * Repeating the same header name — even differing only in case, since HTTP
 * header names are case-insensitive — replaces the earlier value (last
 * `--header` wins) rather than persisting both under separate keys.
 */
export function parseHeaderFlags(entries: string[]): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const entry of entries) {
		const colonIndex = entry.indexOf(":");
		if (colonIndex === -1) {
			throw new Error('Invalid --header — expected format "Name: value"');
		}
		const name = entry.slice(0, colonIndex).trim();
		const value = entry.slice(colonIndex + 1).trim();
		if (!name) {
			throw new Error("Invalid --header — header name must not be empty");
		}
		if (!HTTP_HEADER_NAME_RE.test(name)) {
			throw new Error(
				`Invalid --header "${name}" — not a valid HTTP token (letters, digits, and !#$%&'*+-.^_\`|~ only)`,
			);
		}
		if (/[\r\n]/.test(value)) {
			throw new Error(
				`Invalid --header "${name}" — value must not contain a line break`,
			);
		}
		setHeaderCaseInsensitive(headers, name, value);
	}
	return headers;
}

/**
 * Build a partial Profile from an env-var map (either from a .env file or process.env).
 * Only keys present in ENV_VAR_PROFILE_MAP are considered, plus the
 * `CAMUNDA_REST_ADDRESS` alias for `CAMUNDA_BASE_URL` (the SDK-standard name;
 * `CAMUNDA_BASE_URL` wins when both are set).
 */
export function envVarsToProfile(
	name: string,
	vars: Record<string, string | undefined>,
): Profile {
	const profile: Profile = { name, baseUrl: "" };
	for (const envKey of Object.keys(ENV_VAR_PROFILE_MAP)) {
		const profileField = ENV_VAR_PROFILE_MAP[envKey];
		const value = vars[envKey];
		if (value) {
			profile[profileField] = value;
		}
	}
	// Address and basic-auth credentials go through the same alias-aware,
	// trimming resolvers as live env resolution, so importing an environment
	// saves exactly the target and credentials that environment would use.
	profile.baseUrl = resolveEnvBaseUrl(vars) ?? "";
	const basic = resolveEnvBasicAuth(vars);
	if (basic.username) profile.username = basic.username;
	if (basic.password) profile.password = basic.password;
	// CAMUNDA_AUTH_STRATEGY is validated (not string-mapped) so an imported
	// profile keeps an explicit NONE/BASIC/OAUTH choice instead of silently
	// re-deriving it from whatever credentials sit alongside it.
	const authStrategy = resolveAuthStrategy(vars.CAMUNDA_AUTH_STRATEGY);
	if (authStrategy) profile.authStrategy = authStrategy;
	return profile;
}

/**
 * Clear the active session profile and persist to disk.
 * Also clears `skipDeployConfirm` (same rationale as `setActiveProfile`).
 */
export function clearActiveProfile(): void {
	c8ctl.activeProfile = undefined;
	saveSessionState(undefined, { skipDeployConfirm: false });
}

/**
 * Clear the active session tenant and persist to disk, so tenant
 * resolution falls back to the profile's `defaultTenantId`.
 */
export function clearActiveTenant(): void {
	c8ctl.activeTenant = undefined;
	saveSessionState();
}

/**
 * Resolve cluster configuration from session, flags, env vars, or defaults
 * Priority: profileFlag → session profile → env vars → default 'local' profile
 */
export function resolveClusterConfig(profileFlag?: string): ClusterConfig {
	const config = _resolveClusterConfig(profileFlag);
	c8ctl.resolvedBaseUrl = config.baseUrl;
	return config;
}

export const CAMUNDA_AUTH_STRATEGIES = ["NONE", "BASIC", "OAUTH"] as const;

/**
 * The values `CAMUNDA_AUTH_STRATEGY` accepts, matching the Camunda SDK.
 */
export type CamundaAuthStrategy = (typeof CAMUNDA_AUTH_STRATEGIES)[number];

/**
 * Normalize a raw `CAMUNDA_AUTH_STRATEGY` value to the SDK's canonical
 * upper-case form. Throws with an actionable message on an unsupported value
 * — silently ignoring a misspelled strategy would authenticate (or not)
 * against the user's intent.
 */
export function resolveAuthStrategy(
	raw: string | undefined,
): CamundaAuthStrategy | undefined {
	if (!raw?.trim()) return undefined;
	const strategy = raw.trim().toUpperCase();
	const match = CAMUNDA_AUTH_STRATEGIES.find(
		(candidate) => candidate === strategy,
	);
	if (!match) {
		throw new Error(
			`Unsupported CAMUNDA_AUTH_STRATEGY '${raw.trim()}' — expected one of ${CAMUNDA_AUTH_STRATEGIES.join(", ")}.`,
		);
	}
	return match;
}

/**
 * Credential-style CAMUNDA_* variables that are silently dropped when no
 * cluster address variable is set (resolution falls through to the default
 * `local` profile). Listing them by name in the warning is what turns a
 * "connection refused on localhost" mystery into an actionable hint.
 */
const SDK_ONLY_ENV_VARS = [
	"CAMUNDA_CLIENT_ID",
	"CAMUNDA_CLIENT_SECRET",
	"CAMUNDA_OAUTH_URL",
	"CAMUNDA_TOKEN_AUDIENCE",
	"CAMUNDA_OAUTH_SCOPE",
	"CAMUNDA_USERNAME",
	"CAMUNDA_PASSWORD",
	"CAMUNDA_BASIC_AUTH_USERNAME",
	"CAMUNDA_BASIC_AUTH_PASSWORD",
	"CAMUNDA_AUTH_STRATEGY",
] as const;

/**
 * Warn when CAMUNDA_* variables are present but cannot take effect because
 * neither address variable is set — the classic case being an SDK project's
 * `.env` that sets credentials while c8ctl quietly connects to localhost.
 */
function warnOnIgnoredSdkEnvVars(fallbackBaseUrl: string): void {
	const ignored = SDK_ONLY_ENV_VARS.filter((name) => process.env[name]?.trim());
	if (ignored.length === 0) return;
	const logger = getLogger();
	logger.warn(
		`${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} set but no cluster address variable is — set CAMUNDA_BASE_URL (or CAMUNDA_REST_ADDRESS) to use them. Falling back to the default 'local' profile (${fallbackBaseUrl}).`,
	);
}

/**
 * Resolve a profile the user explicitly selected (via `--profile` or the
 * session). An unknown name is an error: silently falling back to another
 * cluster would run the command against the wrong target.
 */
function requireExplicitProfile(name: string): ResolvedProfile {
	if (name.trim() === "") {
		throw new C8ctlError(
			"invalid-input",
			"Profile name must not be empty. Check that the value passed to --profile is set.",
			{ field: "profile" },
		);
	}
	const profile = getProfileOrModeler(name);
	if (!profile) {
		throw new C8ctlError(
			"profile-not-found",
			`Profile '${name}' not found. Run 'c8 list profiles' to see available profiles` +
				(c8ctl.activeProfile === name
					? ", or 'c8 use profile --none' to clear the active profile."
					: "."),
			{ field: "profile", details: { profile: name } },
		);
	}
	return profile;
}

function _resolveClusterConfig(profileFlag?: string): ClusterConfig {
	// 1. Try profile flag (profile name, including modeler: prefix)
	if (profileFlag !== undefined) {
		return profileToClusterConfig(requireExplicitProfile(profileFlag));
	}

	// 2. Try session profile (only when user explicitly selected one)
	if (c8ctl.activeProfile) {
		const profile = requireExplicitProfile(c8ctl.activeProfile);
		// Warn when env vars are also present — avoids silent surprise
		// Only warn when a cluster address env var is set, since
		// resolveClusterConfig only uses env vars when one is present
		if (resolveEnvBaseUrl()) {
			const logger = getLogger();
			logger.warn(
				`Active profile '${c8ctl.activeProfile}' is overriding CAMUNDA_* environment variables.`,
			);
			// stderr explicitly: this runs during client construction, including
			// in `mcp-proxy`, where stdout carries the MCP protocol stream.
			logger.info("  To use env vars instead, run: c8 use profile --none", {
				essential: true,
				stream: "stderr",
			});
			logger.info(
				"  To create a profile from env vars: c8 add profile <name> --from-env",
				{ essential: true, stream: "stderr" },
			);
		}
		return profileToClusterConfig(profile);
	}

	// 3. Try environment variables
	const baseUrl = resolveEnvBaseUrl();
	const clientId = process.env.CAMUNDA_CLIENT_ID;
	const clientSecret = process.env.CAMUNDA_CLIENT_SECRET;
	const audience = process.env.CAMUNDA_TOKEN_AUDIENCE;
	const oAuthUrl = process.env.CAMUNDA_OAUTH_URL;
	const scope = process.env.CAMUNDA_OAUTH_SCOPE;
	const { username, password } = resolveEnvBasicAuth();
	const authStrategy = resolveAuthStrategy(process.env.CAMUNDA_AUTH_STRATEGY);

	if (baseUrl) {
		return {
			baseUrl,
			clientId,
			clientSecret,
			audience,
			oAuthUrl,
			scope,
			username,
			password,
			authStrategy,
		};
	}

	// 4. Default 'local' profile (seeded by ensureDefaultProfile, unless the
	// user removed it — then step 5's built-in default applies)
	const localProfile = getProfile(DEFAULT_PROFILE);
	if (localProfile) {
		warnOnIgnoredSdkEnvVars(localProfile.baseUrl);
		return profileToClusterConfig(localProfile);
	}

	// 5. Built-in default (used when the user removed 'local')
	const hardcodedBaseUrl = "http://localhost:8080/v2";
	warnOnIgnoredSdkEnvVars(hardcodedBaseUrl);
	return {
		baseUrl: hardcodedBaseUrl,
		username: "demo",
		password: "demo",
	};
}

/**
 * Resolve tenant ID from session, profile, env vars, or default
 * Priority: session tenant → profile tenant → env var → '<default>'
 */
export function resolveTenantId(profileFlag?: string): string {
	// 1. Try session tenant
	if (c8ctl.activeTenant) {
		return c8ctl.activeTenant;
	}

	// 2. Try profile default tenant (from flag or session)
	const profileName = profileFlag ?? c8ctl.activeProfile;
	if (profileName !== undefined) {
		const profile = requireExplicitProfile(profileName);
		if (profile.defaultTenantId) {
			return profile.defaultTenantId;
		}
		// A selected profile is self-contained: CAMUNDA_DEFAULT_TENANT_ID
		// does not apply to it.
		return "<default>";
	}

	// 3. Try environment variable
	const envTenant = process.env.CAMUNDA_DEFAULT_TENANT_ID;
	if (envTenant) {
		return envTenant;
	}

	// 4. Default tenant
	return "<default>";
}
