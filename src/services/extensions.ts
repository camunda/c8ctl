/**
 * Runtime extensions: point c8ctl at an OpenAPI spec (a URL, a file, or a
 * path on the selected profile's host) and get a command namespace for it.
 *
 * An extension is cached under `<dataDir>/extensions/<name>/`:
 *
 * - `current` names the current cache generation (`g-<unique>`), and is
 *   replaced atomically (written aside, then renamed over), so a reader
 *   never sees a half-written extension;
 * - each generation holds `spec.json` (the downloaded spec, as JSON),
 *   `operations.json` (its catalogue operations, named by
 *   `computeCliNaming`) and `extension.json` (the manifest: where the spec
 *   and the API are, the auth profile, sha256, ETag, fetch time);
 * - `add`, `update` and `remove` of one extension are serialised by a lock
 *   directory (`.<name>.lock`).
 *
 * Running an extension's commands reads the cache only; only `add`,
 * `update` and `list --check` touch the network.
 *
 * Authentication: requests carry the auth (OAuth client credentials, basic
 * or none) and custom headers of a named profile, never its REST address,
 * and never the environment — stray `CAMUNDA_*` variables cannot send
 * credentials to an extension's server.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	assertNoDotSegmentPathValue,
	type C8ctlContext,
	C8ctlError,
	CAMUNDA_AUTH_STRATEGIES,
	type ClusterConfig,
	emit,
	getProfileOrModeler,
	getUserDataDir,
	isRecord,
	loadProfiles,
	MODELER_PREFIX,
	type ProfileExtensionAuth,
	type ProfileExtensionEndpoint,
	parseHeaderFlags,
	resolveTarget,
	saveProfiles,
	throwIfCancelled,
} from "../core/index.ts";
import { type ApiSpecOperation, sanitizeTerminalText } from "../utils/index.ts";
import {
	cliWordsAreSafe,
	parseSpecDocument,
	specOperations,
	specServerUrl,
} from "./extension-spec.ts";
import {
	type RawRequestInput,
	type RawRequestPreview,
	rawRequest,
	rawRequestPreview,
	rawResponse,
	redactUrl,
	redactUrls,
} from "./raw-request.ts";

/**
 * A URL as it may appear in a message: terminal-safe, then redacted. Strip
 * control sequences first: `redactUrl` parses with the WHATWG parser, which
 * percent-encodes ESC (`%1B`), after which a sequence's payload can no longer
 * be recognised and removed.
 */
function shownUrl(url: string): string {
	return redactUrl(sanitizeTerminalText(url));
}

/** `^[a-z][a-z0-9-]{0,31}$`. */
export const EXTENSION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** The largest spec accepted, in bytes. */
export const MAX_SPEC_BYTES = 20 * 1024 * 1024;

/** Where an extension's spec comes from. */
export type ExtensionSpecSource =
	/** An absolute http(s) URL. */
	| { url: string }
	/** A file (absolute path; the host resolves a relative one). */
	| { file: string }
	/**
	 * A root-relative path (`/v2/openapi.json`) on the selected profile's
	 * host, resolved on each call against that profile's origin.
	 */
	| { relative: string };

/** The manifest of an installed extension (`extension.json`). */
export interface ExtensionManifest {
	name: string;
	/** How the spec is found: `url`, `file` or `relative` (to a profile's origin). */
	source: "url" | "file" | "relative";
	/** The spec URL, file path, or (relative) root-relative path. */
	spec: string;
	/**
	 * The API base URL; for a `relative` extension a root-relative path
	 * (`""` is the origin itself).
	 */
	baseUrl: string;
	/** The base URL came from the spec's `servers` (refreshed by `update`), not `--base-url`. */
	baseUrlFromSpec: boolean;
	/** The profile whose auth is used (and, for `relative`, the default route). */
	profile?: string;
	/** Operator-audience operations are included. */
	operator?: boolean;
	/** sha256 (hex) of the downloaded spec bytes. */
	sha256: string;
	/** The ETag the spec server sent, if any. */
	etag?: string;
	/** The resolved spec URL the ETag belongs to. */
	etagUrl?: string;
	/**
	 * The URL that served the spec, when a redirect moved it from `spec`.
	 * A relative `servers` entry resolves against it, so a new redirect
	 * target counts as a change even when the bytes are identical.
	 */
	servedFrom?: string;
	/** When the spec was fetched (ISO 8601). */
	fetchedAt: string;
	/** The spec's `info.title`, naming the API its versions belong to. */
	apiTitle?: string;
}

/** An installed extension: its manifest and catalogue operations. */
export interface InstalledExtension {
	manifest: ExtensionManifest;
	operations: ApiSpecOperation[];
}

/** An extension as `listExtensions` returns it. */
export interface ExtensionSummary {
	name: string;
	source: ExtensionManifest["source"];
	spec: string;
	baseUrl: string;
	profile?: string;
	operator?: boolean;
	sha256: string;
	fetchedAt: string;
	/** Number of commands. */
	commands: number;
	/**
	 * With `check`: `current` (unchanged), `changed` (the spec differs; run
	 * `update`), or `error` (it could not be checked; see `checkError`).
	 */
	status?: "current" | "changed" | "error";
	checkError?: string;
	/**
	 * With `profile` or `activeProfile`: the profile a call uses, and where
	 * it goes (`endpoint`, a root-relative path for the profile's host when
	 * it cannot be resolved; `endpointError` says why).
	 */
	effectiveProfile?: string;
	endpoint?: string;
	/** Whether `endpoint` comes from the profile's own entry for the extension. */
	endpointFromProfile?: boolean;
	endpointError?: string;
	/** With `allProfiles`: every profile's entry for this extension. */
	profileEndpoints?: ProfileEndpointSummary[];
}

/** A profile's entry for an extension, without secrets. */
export interface ProfileEndpointSummary {
	profile: string;
	baseUrl?: string;
	/** Whether the entry carries its own credentials. */
	hasAuth: boolean;
	/** Why the entry is malformed; calls under this profile fail with it. */
	error?: string;
}

function invalid(message: string, field: string): C8ctlError {
	return new C8ctlError("invalid-input", message, { field });
}

function extensionsRoot(ctx: C8ctlContext): string {
	return join(ctx.dataDir ?? getUserDataDir(), "extensions");
}

/**
 * Fail unless `name` is a valid extension name that does not shadow a
 * built-in or plugin command (`reserved`).
 *
 * @throws {C8ctlError} `invalid-input` for field `name`.
 */
export function validateExtensionName(
	name: string,
	reserved: Iterable<string> = [],
): void {
	if (!EXTENSION_NAME_PATTERN.test(name)) {
		throw invalid(
			`Invalid extension name '${name}': use lowercase letters, digits and '-', starting with a letter (at most 32 characters).`,
			"name",
		);
	}
	for (const word of reserved) {
		if (word === name) {
			throw invalid(
				`Extension name '${name}' is taken by a c8ctl command; choose another name.`,
				"name",
			);
		}
	}
}

// ─── Cache ───────────────────────────────────────────────────────────────────

function readJson(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}

function generationDir(root: string, name: string): string {
	const dir = join(root, name);
	const current = readFileSync(join(dir, "current"), "utf8").trim();
	if (!/^g-[a-z0-9-]+$/.test(current)) {
		throw new Error(`${join(dir, "current")} does not name a cache generation`);
	}
	return join(dir, current);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseManifest(value: unknown, name: string): ExtensionManifest {
	if (!isRecord(value)) throw new Error("extension.json is not an object");
	const source = value.source;
	if (source !== "url" && source !== "file" && source !== "relative") {
		throw new Error("extension.json has no valid source");
	}
	const spec = str(value.spec);
	const baseUrl = str(value.baseUrl);
	const sha256 = str(value.sha256);
	const fetchedAt = str(value.fetchedAt);
	if (
		value.name !== name ||
		spec === undefined ||
		baseUrl === undefined ||
		sha256 === undefined ||
		!/^[0-9a-f]{64}$/.test(sha256) ||
		fetchedAt === undefined
	) {
		throw new Error("extension.json is incomplete");
	}
	const profile = str(value.profile);
	const etag = str(value.etag);
	const etagUrl = str(value.etagUrl);
	const servedFrom = str(value.servedFrom);
	const apiTitle = str(value.apiTitle);
	return {
		name,
		source,
		spec,
		baseUrl,
		baseUrlFromSpec: value.baseUrlFromSpec === true,
		...(profile !== undefined && { profile }),
		...(value.operator === true && { operator: true }),
		sha256,
		...(etag !== undefined && { etag }),
		...(etagUrl !== undefined && { etagUrl }),
		...(servedFrom !== undefined && { servedFrom }),
		fetchedAt,
		...(apiTitle !== undefined && { apiTitle }),
	};
}

function isOperation(value: unknown): value is ApiSpecOperation {
	return (
		isRecord(value) &&
		typeof value.operationId === "string" &&
		typeof value.path === "string" &&
		typeof value.method === "string" &&
		Array.isArray(value.queryParams) &&
		Array.isArray(value.requestBodyContentTypes)
	);
}

/**
 * An operation whose spec-derived words are unsafe in a shell completion
 * script gets no command, even from a cache written by an older c8ctl.
 */
function withSafeCli(op: ApiSpecOperation): ApiSpecOperation {
	return op.cli && !cliWordsAreSafe(op.cli, op.queryParams)
		? { ...op, cli: null }
		: op;
}

/**
 * A manifest written before `apiTitle` was stored takes its title from the
 * cached `spec.json`, so legacy installs name their API without an update.
 */
function withCachedTitle(
	manifest: ExtensionManifest,
	gen: string,
): ExtensionManifest {
	let doc: unknown;
	try {
		doc = readJson(join(gen, "spec.json"));
	} catch {
		return manifest;
	}
	const info = isRecord(doc) && isRecord(doc.info) ? doc.info : undefined;
	const title = typeof info?.title === "string" ? info.title.trim() : "";
	return title ? { ...manifest, apiTitle: title } : manifest;
}

function readSnapshot(root: string, name: string): InstalledExtension {
	const gen = generationDir(root, name);
	const parsed = parseManifest(readJson(join(gen, "extension.json")), name);
	const manifest =
		parsed.apiTitle === undefined ? withCachedTitle(parsed, gen) : parsed;
	const ops = readJson(join(gen, "operations.json"));
	if (!Array.isArray(ops) || !ops.every(isOperation)) {
		throw new Error("operations.json is malformed");
	}
	return { manifest, operations: ops.map(withSafeCli) };
}

/**
 * An extension whose cached operations differ from those its cached
 * `spec.json` gives now (e.g. a cache from before operator-audience
 * operations were always kept), with the operations rebuilt; undefined when
 * they match or the spec cannot be read.
 */
async function withAllOperations(
	root: string,
	extension: InstalledExtension,
): Promise<{ extension: InstalledExtension; specJson: string } | undefined> {
	const gen = generationDir(root, extension.manifest.name);
	let specJson: string;
	let cached: unknown;
	try {
		specJson = readFileSync(join(gen, "spec.json"), "utf8");
		cached = readJson(join(gen, "operations.json"));
	} catch {
		return undefined;
	}
	let operations: ApiSpecOperation[];
	try {
		operations = await specOperations(await parseSpecDocument(specJson), {
			operator: true,
		});
	} catch {
		return undefined;
	}
	if (JSON.stringify(operations) === JSON.stringify(cached)) return undefined;
	return { extension: { manifest: extension.manifest, operations }, specJson };
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Read the current generation. Readers take no lock, so a concurrent
 * `update` may switch `current` and delete the generation just resolved:
 * then the whole snapshot is read again from the new `current`.
 */
function readInstalled(root: string, name: string): InstalledExtension {
	for (let attempt = 1; ; attempt++) {
		try {
			return readSnapshot(root, name);
		} catch (error) {
			if (attempt >= 5 || !isMissingFile(error)) throw error;
		}
	}
}

function installedNames(root: string): string[] {
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true })
		.filter((e) => e.isDirectory() && EXTENSION_NAME_PATTERN.test(e.name))
		.filter((e) => existsSync(join(root, e.name, "current")))
		.map((e) => e.name)
		.sort();
}

/**
 * Every installed extension, read from the cache (no network). An
 * unreadable extension is skipped with a `warning` event.
 */
export function loadExtensions(ctx: C8ctlContext = {}): InstalledExtension[] {
	const root = extensionsRoot(ctx);
	const result: InstalledExtension[] = [];
	for (const name of installedNames(root)) {
		try {
			result.push(readInstalled(root, name));
		} catch (error) {
			emit(ctx, {
				type: "warning",
				message: `Extension '${name}' cannot be loaded (${error instanceof Error ? error.message : String(error)}); run 'c8ctl extension update ${name}' or 'c8ctl extension remove ${name}'.`,
			});
		}
	}
	return result;
}

/**
 * One installed extension, read from the cache.
 *
 * @throws {C8ctlError} `extension-not-found`; `invalid-spec` for a corrupt cache.
 */
export function getExtension(
	input: { name: string },
	ctx: C8ctlContext = {},
): InstalledExtension {
	const root = extensionsRoot(ctx);
	if (
		!EXTENSION_NAME_PATTERN.test(input.name) ||
		!existsSync(join(root, input.name, "current"))
	) {
		throw new C8ctlError(
			"extension-not-found",
			`Extension '${input.name}' is not installed. Run 'c8ctl extension list' to see installed extensions.`,
			{ field: "name" },
		);
	}
	try {
		return readInstalled(root, input.name);
	} catch (error) {
		throw new C8ctlError(
			"invalid-spec",
			`The cache of extension '${input.name}' is unreadable: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

/** Run `fn` holding the lock of extension `name`. */
async function withLock<T>(
	root: string,
	name: string,
	fn: () => Promise<T>,
): Promise<T> {
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = join(root, `.${name}.lock`);
	try {
		mkdirSync(lock);
	} catch {
		throw new C8ctlError(
			"extension-busy",
			`Extension '${name}' is being changed by another c8ctl process. If none is running, remove ${lock}.`,
		);
	}
	try {
		return await fn();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

function writePrivate(path: string, content: string): void {
	writeFileSync(path, content, { mode: 0o600, flag: "wx" });
}

/** Commit a new cache generation and switch `current` to it atomically. */
function commit(
	root: string,
	extension: InstalledExtension,
	specJson: string,
): void {
	const { name } = extension.manifest;
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const gen = `g-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
	const genDir = join(dir, gen);
	mkdirSync(genDir, { mode: 0o700 });
	writePrivate(join(genDir, "spec.json"), specJson);
	writePrivate(
		join(genDir, "operations.json"),
		JSON.stringify(extension.operations),
	);
	writePrivate(
		join(genDir, "extension.json"),
		`${JSON.stringify(extension.manifest, null, 2)}\n`,
	);
	const tmp = join(dir, `current.${gen}.tmp`);
	writePrivate(tmp, gen);
	renameSync(tmp, join(dir, "current"));
	// Older generations are garbage now; a reader that already resolved one
	// has read it whole by the time it is removed (best effort).
	for (const entry of readdirSync(dir)) {
		if (entry !== gen && entry.startsWith("g-")) {
			rmSync(join(dir, entry), { recursive: true, force: true });
		}
	}
}

// ─── Fetching ────────────────────────────────────────────────────────────────

/** The connection a profile authenticates with (never its REST address). */
function authConfig(
	profile: string | undefined,
	ctx: C8ctlContext,
): ClusterConfig | undefined {
	if (profile === undefined) return undefined;
	return resolveTarget({ profile }, ctx).config;
}

/** `scheme://host[:port]` of the profile's REST address. */
function profileOrigin(
	profile: string | undefined,
	ctx: C8ctlContext,
	extension?: string,
): string {
	if (profile === undefined) {
		throw invalid(
			`${extension ? `Extension '${extension}'` : "This extension"} resolves against a profile, and none is selected: pass --profile <name> or run 'c8ctl use profile <name>'.`,
			"profile",
		);
	}
	const { baseUrl } = resolveTarget({ profile }, ctx).config;
	try {
		return new URL(baseUrl).origin;
	} catch {
		throw invalid(
			`Profile '${profile}' has no endpoint for extension${extension ? ` '${extension}'` : ""}: its REST address (${shownUrl(baseUrl)}) is not a valid URL, so a relative path cannot resolve against it.`,
			"profile",
		);
	}
}

interface Fetched {
	/** The spec bytes; undefined when the server answered 304. */
	bytes?: Uint8Array;
	etag?: string;
	/** The absolute URL it came from (`file:` URL for a file). */
	url: string;
	/** The URL that served it, when a redirect moved it from `url`. */
	servedFrom?: string;
}

async function fetchSpec(
	manifest: Pick<ExtensionManifest, "source" | "spec">,
	profile: string | undefined,
	cached: { etag?: string; etagUrl?: string } | undefined,
	ctx: C8ctlContext,
): Promise<Fetched> {
	throwIfCancelled(ctx);
	if (manifest.source === "file") {
		let bytes: Buffer;
		try {
			bytes = readFileSync(manifest.spec);
		} catch (error) {
			throw invalid(
				`Cannot read the spec file ${manifest.spec}: ${error instanceof Error ? error.message : String(error)}`,
				"spec",
			);
		}
		if (bytes.byteLength > MAX_SPEC_BYTES) {
			throw new C8ctlError(
				"response-too-large",
				`The spec is larger than ${MAX_SPEC_BYTES} bytes.`,
			);
		}
		return {
			bytes: new Uint8Array(bytes),
			url: new URL(
				`file://${manifest.spec.startsWith("/") ? "" : "/"}${manifest.spec.replace(/\\/g, "/")}`,
			).toString(),
		};
	}
	const url =
		manifest.source === "relative"
			? `${profileOrigin(profile, ctx)}${manifest.spec}`
			: manifest.spec;
	// An ETag is scoped to one resource: reuse it only for the URL it came
	// from (a relative extension resolves against the selected profile).
	const etag =
		cached?.etag !== undefined && cached.etagUrl === url
			? cached.etag
			: undefined;
	const auth = authConfig(profile, ctx);
	const get = (validator: string | undefined) =>
		rawResponse(
			{
				method: "GET",
				url,
				headers: {
					accept: "application/json, application/yaml, text/yaml, */*;q=0.5",
					...(validator && { "if-none-match": validator }),
				},
				...(auth && { auth }),
				maxResponseBytes: MAX_SPEC_BYTES,
				attempts: 3,
				refuseDowngradeRedirects: true,
				redirectErrorField: "spec",
			},
			ctx,
		);
	let res = await get(etag);
	// Compare with the normalized request URL (no fragment): a spec URL that
	// only differs in spelling (`HTTP://`, `/./`, `#frag`) is not a redirect.
	const requested = normalizedUrl(url);
	const redirected = (r: { url?: string }) =>
		!!r.url && normalizedUrl(r.url) !== requested;
	if (res.status === 304) {
		// A 304 from a redirect target only says that target matched the
		// validator, not that the resource the ETag was stored for did:
		// fetch it again, unconditionally.
		if (!redirected(res)) return { url, ...(etag && { etag }) };
		res = await get(undefined);
	}
	const servedFrom = redirected(res) ? res.url : undefined;
	// rawResponse refuses each https-to-http hop before requesting it; this
	// also covers a final URL reported by a fetch that followed redirects.
	if (
		servedFrom &&
		new URL(url).protocol === "https:" &&
		new URL(servedFrom).protocol !== "https:"
	) {
		// Like mixed content in a browser: the API base URL resolves against
		// the URL that served the spec, so following this redirect would
		// send the profile's credentials over plain http to a host the user
		// named with https.
		throw new C8ctlError(
			"request-rejected",
			`The spec URL ${shownUrl(url)} redirected to ${shownUrl(servedFrom)}; c8ctl does not follow a redirect from https to http. Use an https spec URL that does not redirect to http.`,
			{ field: "spec" },
		);
	}
	const newEtag = res.headers.etag;
	return {
		bytes: res.bytes,
		url,
		...(servedFrom && { servedFrom }),
		// An ETag belongs to the resource that sent it; a redirected spec
		// keeps none, so every check downloads and compares it in full.
		...(newEtag && !servedFrom && { etag: newEtag }),
	};
}

function normalizedUrl(url: string): string {
	try {
		const parsed = new URL(url);
		parsed.hash = "";
		return parsed.toString();
	} catch {
		return url;
	}
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The base URL to store, from `--base-url` or the spec's servers. */
function storedBaseUrl(
	source: ExtensionManifest["source"],
	explicit: string | undefined,
	doc: Record<string, unknown>,
	fetchedFrom: string,
): string {
	const fromSpec = explicit === undefined;
	let absolute: string;
	if (explicit !== undefined) {
		absolute =
			source === "relative" && explicit.startsWith("/")
				? new URL(explicit, fetchedFrom).toString().replace(/\/+$/, "")
				: explicit.replace(/\/+$/, "");
	} else {
		absolute = specServerUrl(doc, fetchedFrom);
	}
	// The URL may come from a downloaded spec: strip terminal control
	// sequences before it goes into an error message that gets printed.
	const shown = shownUrl(absolute);
	let url: URL;
	try {
		url = new URL(absolute);
	} catch {
		throw invalid(`Not an absolute base URL: ${shown}`, "baseUrl");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw invalid(
			fromSpec
				? `The spec's server (${shown}) is not an http(s) URL; pass --base-url <url>.`
				: `Not an http(s) base URL: ${shown}`,
			"baseUrl",
		);
	}
	const origin = new URL(fetchedFrom).origin;
	if (source === "url" && fromSpec && url.origin !== origin) {
		// A downloaded spec must not send the profile's credentials to
		// another host; only the user can name one, with --base-url.
		throw invalid(
			`The spec's server ${shown} is not on the spec's host ${origin}; pass --base-url <url> to use it.`,
			"baseUrl",
		);
	}
	if (source !== "relative") return absolute;
	if (url.origin !== origin) {
		throw invalid(
			`The API server ${shown} is not on the profile's host ${origin}; a relative extension follows the profile, so its API must be on the same host. Pass --base-url <path>.`,
			"baseUrl",
		);
	}
	// Build from the parsed URL, never by slicing the raw string: userinfo
	// or a non-normalized host would shift the offset (and send the
	// profile's credentials to a different host).
	return `${url.pathname}${url.search}${url.hash}`.replace(/\/+$/, "");
}

async function build(
	base: Omit<
		ExtensionManifest,
		| "baseUrl"
		| "sha256"
		| "etag"
		| "etagUrl"
		| "servedFrom"
		| "fetchedAt"
		| "baseUrlFromSpec"
	>,
	explicitBaseUrl: string | undefined,
	fetched: Fetched & { bytes: Uint8Array },
): Promise<{ extension: InstalledExtension; specJson: string }> {
	const doc = await parseSpecDocument(new TextDecoder().decode(fetched.bytes));
	// Operator-audience operations are always cached: the command layer
	// hides and refuses them unless an invocation passes `--operator`.
	const operations = await specOperations(doc, { operator: true });
	const info = isRecord(doc.info) ? doc.info : undefined;
	const title = typeof info?.title === "string" ? info.title.trim() : undefined;
	const apiTitle = title || undefined;
	const manifest: ExtensionManifest = {
		...base,
		baseUrl: storedBaseUrl(
			base.source,
			explicitBaseUrl,
			doc,
			// The servers rule applies to the host that actually served it.
			fetched.servedFrom ?? fetched.url,
		),
		baseUrlFromSpec: explicitBaseUrl === undefined,
		sha256: sha256(fetched.bytes),
		...(fetched.etag && { etag: fetched.etag, etagUrl: fetched.url }),
		...(fetched.servedFrom && { servedFrom: fetched.servedFrom }),
		fetchedAt: new Date().toISOString(),
		...(apiTitle !== undefined && { apiTitle }),
	};
	return {
		extension: { manifest, operations },
		specJson: JSON.stringify(doc),
	};
}

// ─── Services ────────────────────────────────────────────────────────────────

export interface AddExtensionInput {
	/** The namespace, e.g. `billing` (`^[a-z][a-z0-9-]{0,31}$`). */
	name: string;
	spec: ExtensionSpecSource;
	/**
	 * Where the API is: an absolute URL, or for a relative extension a
	 * root-relative path. Default: the spec's `servers[0].url`.
	 */
	baseUrl?: string;
	/**
	 * The profile whose auth (and custom headers) requests carry; for a
	 * relative extension also the host the spec is fetched from. Default:
	 * none (no auth).
	 */
	profile?: string;
	/**
	 * Deprecated, no effect: operator-audience operations are always cached
	 * and each invocation opts in with `--operator`. Kept in the manifest.
	 */
	operator?: boolean;
	/** Replace an installed extension of the same name. */
	replace?: boolean;
	/** Command words the name must not shadow (built-in verbs, plugin verbs). */
	reservedNames?: readonly string[];
}

/**
 * Install an extension: fetch its spec, name its operations and cache it.
 *
 * @throws {C8ctlError} `invalid-input` for a bad name, spec or base URL;
 *   `extension-exists` unless `replace`; `invalid-spec`; `profile-not-found`;
 *   `extension-busy`; the request error codes of `rawRequest`.
 */
export async function addExtension(
	input: AddExtensionInput,
	ctx: C8ctlContext = {},
): Promise<ExtensionSummary> {
	validateExtensionName(input.name, input.reservedNames);
	const root = extensionsRoot(ctx);
	const source: ExtensionManifest["source"] =
		"url" in input.spec ? "url" : "file" in input.spec ? "file" : "relative";
	const spec =
		"url" in input.spec
			? input.spec.url
			: "file" in input.spec
				? input.spec.file
				: input.spec.relative;
	if (source === "url" && !/^https?:\/\//i.test(spec)) {
		throw invalid(`Not an http(s) spec URL: ${shownUrl(spec)}`, "spec");
	}
	if (
		source === "relative" &&
		(!spec.startsWith("/") || spec.startsWith("//"))
	) {
		throw invalid(
			`A profile-relative spec is a root-relative path (/…): ${shownUrl(spec)}`,
			"spec",
		);
	}
	if (input.profile !== undefined) authConfig(input.profile, ctx);
	return withLock(root, input.name, async () => {
		if (!input.replace && existsSync(join(root, input.name, "current"))) {
			throw new C8ctlError(
				"extension-exists",
				`Extension '${input.name}' is already installed. Run 'c8ctl extension update ${input.name}' to refresh it, or remove it first.`,
				{ field: "name" },
			);
		}
		const fetched = await fetchSpec(
			{ source, spec },
			input.profile,
			undefined,
			ctx,
		);
		if (!fetched.bytes)
			throw new Error("The spec server answered 304 without a cached copy");
		const { extension, specJson } = await build(
			{
				name: input.name,
				source,
				spec,
				...(input.profile !== undefined && { profile: input.profile }),
				...(input.operator && { operator: true }),
			},
			input.baseUrl,
			{ ...fetched, bytes: fetched.bytes },
		);
		throwIfCancelled(ctx);
		commit(root, extension, specJson);
		return summarize(extension);
	});
}

function summarize(extension: InstalledExtension): ExtensionSummary {
	const m = extension.manifest;
	return {
		name: m.name,
		source: m.source,
		spec: m.spec,
		baseUrl: m.baseUrl,
		...(m.profile !== undefined && { profile: m.profile }),
		...(m.operator && { operator: true }),
		sha256: m.sha256,
		fetchedAt: m.fetchedAt,
		commands: extension.operations.filter((op) => op.cli).length,
	};
}

/** Whether the spec of `extension` changed upstream, and its bytes if so. */
async function checkSpec(
	extension: InstalledExtension,
	profile: string | undefined,
	ctx: C8ctlContext,
): Promise<{ changed: boolean; fetched: Fetched }> {
	const m = extension.manifest;
	// Only a relative extension follows the selected profile; a URL or file
	// extension keeps the profile it was added with, so another profile's
	// credentials never go to its spec server.
	const auth = m.source === "relative" ? (profile ?? m.profile) : m.profile;
	const fetched = await fetchSpec(m, auth, m, ctx);
	if (!fetched.bytes) return { changed: false, fetched };
	if (sha256(fetched.bytes) !== m.sha256) return { changed: true, fetched };
	return {
		changed: await baseUrlMoved(m, fetched.bytes, fetched),
		fetched,
	};
}

/**
 * Whether the same spec bytes now resolve to another API base URL, because
 * they were served from another URL. Only the resolved base URL counts: a
 * signed redirect target whose query rotates serves the same API.
 */
async function baseUrlMoved(
	m: ExtensionManifest,
	bytes: Uint8Array,
	fetched: Fetched,
): Promise<boolean> {
	if (fetched.servedFrom === m.servedFrom) return false;
	// With --base-url the served URL cannot change the API.
	if (!m.baseUrlFromSpec) return false;
	try {
		const doc = await parseSpecDocument(new TextDecoder().decode(bytes));
		return (
			storedBaseUrl(
				m.source,
				undefined,
				doc,
				fetched.servedFrom ?? fetched.url,
			) !== m.baseUrl
		);
	} catch {
		// It no longer resolves (e.g. a server on another host): an update
		// reports why.
		return true;
	}
}

export interface ListExtensionsInput {
	/** Check each spec for upstream changes (network). */
	check?: boolean;
	/**
	 * The profile named for this call (`--profile`): for `check` of a
	 * relative extension, the profile to resolve against; with
	 * `activeProfile`, the effective endpoint of each extension is shown.
	 */
	profile?: string;
	/** The session's active profile, to show each effective endpoint. */
	activeProfile?: string;
	/** List every profile's entry for each extension. */
	allProfiles?: boolean;
}

/**
 * The installed extensions; with `check`, whether each spec changed.
 *
 * @throws {C8ctlError} `cancelled`.
 */
export async function listExtensions(
	input: ListExtensionsInput = {},
	ctx: C8ctlContext = {},
): Promise<ExtensionSummary[]> {
	const result: ExtensionSummary[] = [];
	for (const extension of loadExtensions(ctx)) {
		const summary = summarize(extension);
		if (input.profile !== undefined || input.activeProfile !== undefined) {
			Object.assign(summary, describeEndpoint(extension, input, ctx));
		}
		if (input.allProfiles) {
			summary.profileEndpoints = profileEndpointsOf(
				extension.manifest.name,
				ctx,
			);
		}
		if (input.check) {
			throwIfCancelled(ctx);
			try {
				const { changed } = await checkSpec(
					extension,
					input.profile ?? input.activeProfile,
					ctx,
				);
				summary.status = changed ? "changed" : "current";
			} catch (error) {
				if (error instanceof C8ctlError && error.code === "cancelled") {
					throw error;
				}
				summary.status = "error";
				summary.checkError = redactUrls(
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		result.push(summary);
	}
	return result;
}

export interface UpdateExtensionInput {
	name: string;
	/** For a relative extension: the profile to fetch from (default: its stored one). */
	profile?: string;
}

export interface UpdateExtensionResult extends ExtensionSummary {
	/** False when the spec was unchanged (nothing was written). */
	updated: boolean;
}

/**
 * Re-fetch an extension's spec; when it changed (ETag, then sha256),
 * rebuild and cache its commands.
 *
 * @throws {C8ctlError} as `addExtension`; `extension-not-found`.
 */
export async function updateExtension(
	input: UpdateExtensionInput,
	ctx: C8ctlContext = {},
): Promise<UpdateExtensionResult> {
	const root = extensionsRoot(ctx);
	getExtension(input, ctx);
	return withLock(root, input.name, async () => {
		const extension = getExtension(input, ctx);
		const m = extension.manifest;
		const { changed, fetched } = await checkSpec(extension, input.profile, ctx);
		if (!changed || !fetched.bytes) {
			// A cache built before operator operations were always cached
			// lacks their commands; rebuild them from the cached spec.
			const migrated = await withAllOperations(root, extension);
			if (migrated) {
				throwIfCancelled(ctx);
				commit(root, migrated.extension, migrated.specJson);
				return { ...summarize(migrated.extension), updated: true };
			}
			return { ...summarize(extension), updated: false };
		}
		const { extension: next, specJson } = await build(
			{
				name: m.name,
				source: m.source,
				spec: m.spec,
				...(m.profile !== undefined && { profile: m.profile }),
				...(m.operator && { operator: true }),
			},
			m.baseUrlFromSpec
				? undefined
				: m.source === "relative"
					? m.baseUrl || "/"
					: m.baseUrl,
			{ ...fetched, bytes: fetched.bytes },
		);
		throwIfCancelled(ctx);
		commit(root, next, specJson);
		return { ...summarize(next), updated: true };
	});
}

/**
 * Remove an extension and its cache.
 *
 * @throws {C8ctlError} `extension-not-found`; `extension-busy`.
 */
export async function removeExtension(
	input: { name: string },
	ctx: C8ctlContext = {},
): Promise<{ name: string }> {
	throwIfCancelled(ctx);
	const root = extensionsRoot(ctx);
	if (
		!EXTENSION_NAME_PATTERN.test(input.name) ||
		!existsSync(join(root, input.name))
	) {
		throw new C8ctlError(
			"extension-not-found",
			`Extension '${input.name}' is not installed. Run 'c8ctl extension list' to see installed extensions.`,
			{ field: "name" },
		);
	}
	return withLock(root, input.name, async () => {
		// Nothing is removed once the call was cancelled.
		throwIfCancelled(ctx);
		rmSync(join(root, input.name), { recursive: true, force: true });
		return { name: input.name };
	});
}

// ─── Per-profile endpoints (#1422) ───────────────────────────────────────────

const AUTH_STRING_FIELDS = [
	"clientId",
	"clientSecret",
	"audience",
	"oAuthUrl",
	"scope",
	"username",
	"password",
] as const;

/**
 * Endpoint credentials, validated field by field. A malformed field is an
 * error, never dropped: dropping it would send the request with other
 * credentials than the ones configured.
 *
 * @throws {C8ctlError} `invalid-input` for field `auth` or `header`.
 */
function parseEndpointAuth(raw: unknown): ProfileExtensionAuth {
	if (!isRecord(raw)) {
		throw invalid("The endpoint's auth must be an object.", "auth");
	}
	const auth: ProfileExtensionAuth = {};
	for (const field of AUTH_STRING_FIELDS) {
		const v = raw[field];
		if (v === undefined) continue;
		if (typeof v !== "string") {
			throw invalid(`The endpoint's auth ${field} must be a string.`, "auth");
		}
		auth[field] = v;
	}
	const headers = validateEndpointHeaders(raw.headers);
	if (headers !== undefined) auth.headers = headers;
	if (raw.authStrategy !== undefined) {
		const strategy = CAMUNDA_AUTH_STRATEGIES.find(
			(s) => s === raw.authStrategy,
		);
		if (!strategy) {
			throw invalid(
				`The endpoint's auth strategy must be one of ${CAMUNDA_AUTH_STRATEGIES.join(", ")}.`,
				"auth",
			);
		}
		auth.authStrategy = strategy;
	}
	return auth;
}

/**
 * The stored entry of `profile` for extension `name`, validated as
 * `setExtensionEndpoint` validates it. A malformed entry is an error, never
 * ignored: ignoring it would send the call to another endpoint (e.g. the
 * one the extension was added with) with this profile's credentials.
 *
 * @throws {C8ctlError} `invalid-input`.
 */
/**
 * The `extensions` map of a stored profile: `undefined` when absent; a
 * present map that is not an object fails closed, so a call never falls
 * back to another endpoint with this profile's credentials.
 *
 * @throws {C8ctlError} `invalid-input`.
 */
function storedExtensionEntries(
	stored: { extensions?: Record<string, ProfileExtensionEndpoint> },
	profile: string,
): Record<string, ProfileExtensionEndpoint> | undefined {
	if (!Object.hasOwn(stored, "extensions") || stored.extensions === undefined)
		return undefined;
	// Entries are unvalidated: every read goes through parseStoredEndpoint.
	if (isRecord(stored.extensions)) return stored.extensions;
	const shown = sanitizeTerminalText(profile);
	throw invalid(
		`Profile '${shown}' has a malformed 'extensions' entry: it is not an object. Fix or remove it in profiles.json.`,
		"profile",
	);
}

function parseStoredEndpoint(
	value: unknown,
	profile: string,
	name: string,
): ProfileExtensionEndpoint {
	const shown = sanitizeTerminalText(profile);
	const fail = (reason: string, field: string) =>
		invalid(
			`Profile '${shown}' has a malformed endpoint for extension '${name}': ${reason.replace(/\.?$/, ".")} Replace it with 'c8ctl extension set-endpoint ${name} --profile ${shown} …' or remove it with 'c8ctl extension unset-endpoint ${name} --profile ${shown}'.`,
			field,
		);
	if (!isRecord(value)) throw fail("it is not an object.", "profile");
	const endpoint: ProfileExtensionEndpoint = {};
	try {
		if (value.baseUrl !== undefined) {
			if (typeof value.baseUrl !== "string") {
				throw invalid("baseUrl must be a string.", "baseUrl");
			}
			endpoint.baseUrl = validateEndpointBaseUrl(value.baseUrl, "baseUrl");
		}
		if (value.auth !== undefined) {
			endpoint.auth = parseEndpointAuth(value.auth);
		}
	} catch (error) {
		if (error instanceof C8ctlError && error.code === "invalid-input") {
			throw fail(error.message, error.field ?? "profile");
		}
		throw error;
	}
	return endpoint;
}

/**
 * Validate a host-supplied header map with the CLI's `--header` rules: an
 * HTTP token name, no line break in the value, and names that differ only
 * in case collapse to the last one. Never echoes a value.
 *
 * @throws {C8ctlError} `invalid-input` for field `header`.
 */
function validateEndpointHeaders(
	headers: unknown,
): Record<string, string> | undefined {
	if (headers === undefined) return undefined;
	if (!isRecord(headers)) {
		throw invalid("Headers must be an object of name to value.", "header");
	}
	const entries: string[] = [];
	for (const [name, value] of Object.entries(headers)) {
		if (typeof value !== "string") {
			throw invalid(
				`Header "${sanitizeTerminalText(name)}" must have a string value.`,
				"header",
			);
		}
		if (name.includes(":") || name.trim() !== name) {
			throw invalid(
				`Invalid header "${sanitizeTerminalText(name)}" — not a valid HTTP token (letters, digits, and !#$%&'*+-.^_\`|~ only)`,
				"header",
			);
		}
		entries.push(`${name}:${value}`);
	}
	try {
		return parseHeaderFlags(entries);
	} catch (error) {
		throw invalid(
			(error instanceof Error ? error.message : String(error)).replace(
				"--header",
				"header",
			),
			"header",
		);
	}
}

/**
 * The entry of `profile` for extension `name`, if it has one.
 *
 * @throws {C8ctlError} `profile-not-found`.
 */
export function profileExtensionEndpoint(
	profile: string | undefined,
	name: string,
	ctx: C8ctlContext = {},
): ProfileExtensionEndpoint | undefined {
	if (profile === undefined) return undefined;
	const stored = getProfileOrModeler(profile, ctx);
	if (!stored) {
		// Report it as the target does.
		resolveTarget({ profile }, ctx);
		return undefined;
	}
	const entries = storedExtensionEntries(stored, profile);
	if (entries === undefined || !Object.hasOwn(entries, name)) return undefined;
	return parseStoredEndpoint(entries[name], profile, name);
}

export interface ResolveExtensionProfileInput {
	extension: InstalledExtension;
	/** The profile named for this call (`--profile`). */
	profile?: string;
	/** The session's active profile. */
	activeProfile?: string;
}

/**
 * The profile a call of `extension` uses: the selected profile (`profile`,
 * else `activeProfile`) when it has an entry for the extension; otherwise,
 * as before #1422, a relative extension follows the selected profile (else
 * the one it was added with) and a URL or file extension uses `profile`,
 * else the one it was added with.
 *
 * @throws {C8ctlError} `profile-not-found`.
 */
export function resolveExtensionProfile(
	input: ResolveExtensionProfileInput,
	ctx: C8ctlContext = {},
): string | undefined {
	return resolveExtensionCall(input, ctx).profile;
}

/**
 * The profile a call of `extension` uses and whether that profile's own
 * entry for the extension applies. Only the selected profile's entry does:
 * a fallback to the profile the extension was added with keeps the
 * extension's own endpoint and that profile's credentials, even when the
 * fallback profile has an entry.
 *
 * @throws {C8ctlError} `profile-not-found`.
 */
export function resolveExtensionCall(
	input: ResolveExtensionProfileInput,
	ctx: C8ctlContext = {},
): { profile?: string; profileEndpoint: boolean } {
	const m = input.extension.manifest;
	let activeProfile = input.activeProfile;
	if (input.profile === undefined && activeProfile !== undefined) {
		// A stale session profile (removed) must not block the call: ignore
		// it, as if no profile were active. Only a missing profile is stale;
		// any other failure (e.g. a corrupt stored entry) is raised, so the
		// call never silently moves to another cluster.
		if (!getProfileOrModeler(activeProfile, ctx)) {
			emit(ctx, {
				type: "warning",
				message: `Ignoring the active profile '${sanitizeTerminalText(activeProfile)}': it was not found.`,
			});
			activeProfile = undefined;
		} else if (
			profileExtensionEndpoint(activeProfile, m.name, ctx) !== undefined
		) {
			return { profile: activeProfile, profileEndpoint: true };
		}
	}
	const selected = input.profile ?? activeProfile;
	if (
		input.profile !== undefined &&
		profileExtensionEndpoint(selected, m.name, ctx) !== undefined
	) {
		return { profile: selected, profileEndpoint: true };
	}
	const profile =
		m.source === "relative"
			? (selected ?? m.profile)
			: (input.profile ?? m.profile);
	return {
		...(profile !== undefined && { profile }),
		profileEndpoint: false,
	};
}

export interface SetExtensionEndpointInput {
	/** The c8ctl profile to change (not a Modeler connection). */
	profile: string;
	/** The extension name. */
	name: string;
	/** Absolute http(s) URL, or a root-relative path on the profile's host. */
	baseUrl?: string;
	/** Credentials in place of the profile's. Default: the profile's own. */
	auth?: ProfileExtensionAuth;
}

/**
 * @param label How the value is named in a message: the flag for input,
 *   the stored field for a stored entry.
 */
function validateEndpointBaseUrl(
	baseUrl: string,
	label = "--base-url",
): string {
	if (baseUrl.includes("?") || baseUrl.includes("#")) {
		throw invalid(
			`${label} must not carry a query string or fragment; operation paths are appended to it.`,
			"baseUrl",
		);
	}
	if (baseUrl.startsWith("/") && !baseUrl.startsWith("//")) return baseUrl;
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		throw invalid(
			`${label} ${shownUrl(baseUrl)} is neither an http(s) URL nor a root-relative path (/…) on the profile's host.`,
			"baseUrl",
		);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw invalid(
			`${label} must be an http(s) URL or a root-relative path: ${shownUrl(baseUrl)}`,
			"baseUrl",
		);
	}
	if (url.username || url.password) {
		throw invalid(
			`${label} must not carry credentials; set them on the endpoint's auth.`,
			"baseUrl",
		);
	}
	return baseUrl;
}

function storedProfileIndex(
	profile: string,
	ctx: C8ctlContext,
): { profiles: ReturnType<typeof loadProfiles>; index: number } {
	if (profile.startsWith(MODELER_PREFIX)) {
		throw invalid("Cannot change Modeler profiles via c8ctl", "profile");
	}
	const profiles = loadProfiles(ctx.dataDir);
	const index = profiles.findIndex((p) => p.name === profile);
	if (index < 0) {
		throw new C8ctlError(
			"profile-not-found",
			`Profile '${profile}' not found.`,
			{
				field: "profile",
				details: { profile },
			},
		);
	}
	return { profiles, index };
}

/**
 * Point `profile` at its own endpoint (and, optionally, credentials) for
 * extension `name`. Replaces an existing entry.
 *
 * @throws {C8ctlError} `invalid-input`; `profile-not-found`.
 */
export async function setExtensionEndpoint(
	input: SetExtensionEndpointInput,
	ctx: C8ctlContext = {},
): Promise<{ profile: string; name: string }> {
	throwIfCancelled(ctx);
	validateExtensionName(input.name);
	const endpoint: ProfileExtensionEndpoint = {};
	if (input.baseUrl !== undefined) {
		endpoint.baseUrl = validateEndpointBaseUrl(input.baseUrl);
	}
	if (input.auth !== undefined) {
		endpoint.auth = parseEndpointAuth(input.auth);
	}
	if (endpoint.baseUrl === undefined && endpoint.auth === undefined) {
		throw invalid(
			"Give the endpoint a base URL, credentials, or both.",
			"baseUrl",
		);
	}
	const { profiles, index } = storedProfileIndex(input.profile, ctx);
	const current = profiles[index];
	const entries = storedExtensionEntries(current, input.profile) ?? {};
	profiles[index] = {
		...current,
		extensions: { ...entries, [input.name]: endpoint },
	};
	saveProfiles(profiles, ctx.dataDir);
	return { profile: input.profile, name: input.name };
}

/**
 * Remove the entry of `profile` for extension `name`; the extension then
 * uses its own endpoint again.
 *
 * @throws {C8ctlError} `invalid-input`; `profile-not-found`.
 */
export async function unsetExtensionEndpoint(
	input: { profile: string; name: string },
	ctx: C8ctlContext = {},
): Promise<{ profile: string; name: string; removed: boolean }> {
	throwIfCancelled(ctx);
	validateExtensionName(input.name);
	const { profiles, index } = storedProfileIndex(input.profile, ctx);
	const current = profiles[index];
	const entries = storedExtensionEntries(current, input.profile) ?? {};
	if (!Object.hasOwn(entries, input.name)) {
		return { ...input, removed: false };
	}
	const { [input.name]: _removed, ...rest } = entries;
	const { extensions: _old, ...profile } = current;
	profiles[index] =
		Object.keys(rest).length > 0 ? { ...profile, extensions: rest } : profile;
	saveProfiles(profiles, ctx.dataDir);
	return { ...input, removed: true };
}

/** Where a call of `extension` under `profile` goes, for `listExtensions`. */
function describeEndpoint(
	extension: InstalledExtension,
	input: ListExtensionsInput,
	ctx: C8ctlContext,
): Partial<ExtensionSummary> {
	const m = extension.manifest;
	let profile: string | undefined;
	try {
		const resolved = resolveExtensionCall(
			{
				extension,
				...(input.profile !== undefined && { profile: input.profile }),
				...(input.activeProfile !== undefined && {
					activeProfile: input.activeProfile,
				}),
			},
			ctx,
		);
		profile = resolved.profile;
		const endpoint = resolved.profileEndpoint
			? profileExtensionEndpoint(profile, m.name, ctx)
			: undefined;
		return {
			...(profile !== undefined && { effectiveProfile: profile }),
			endpoint: baseUrlFor(extension, profile, endpoint, ctx),
			endpointFromProfile: endpoint !== undefined,
		};
	} catch (error) {
		return {
			...(profile !== undefined && { effectiveProfile: profile }),
			endpointError: redactUrls(
				error instanceof Error ? error.message : String(error),
			),
		};
	}
}

function profileEndpointsOf(
	name: string,
	ctx: C8ctlContext,
): ProfileEndpointSummary[] {
	const result: ProfileEndpointSummary[] = [];
	for (const p of loadProfiles(ctx.dataDir)) {
		let endpoint: ProfileExtensionEndpoint;
		try {
			const entries = storedExtensionEntries(p, p.name);
			if (entries === undefined || !Object.hasOwn(entries, name)) continue;
			endpoint = parseStoredEndpoint(entries[name], p.name, name);
		} catch (error) {
			result.push({
				profile: p.name,
				hasAuth: false,
				error: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		result.push({
			profile: p.name,
			...(endpoint.baseUrl !== undefined && { baseUrl: endpoint.baseUrl }),
			hasAuth: endpoint.auth !== undefined,
		});
	}
	return result;
}

// ─── Calling operations ──────────────────────────────────────────────────────

export interface CallExtensionOperationInput {
	/** The installed extension (from `getExtension` or `loadExtensions`). */
	extension: InstalledExtension;
	/** The operation's `operationId`. */
	operation: string;
	/**
	 * The operation's HTTP method and spec path, when given. Paths sharing
	 * one Path Item also share its `operationId`; these pick the one meant.
	 */
	method?: string;
	path?: string;
	/** Path and query parameters, by name. */
	input: Record<string, unknown>;
	/**
	 * Query parameters, by name, apart from `input`: a query parameter that
	 * shares a path parameter's name is only taken from here. Overrides a
	 * value of the same name in `input`.
	 */
	query?: Record<string, unknown>;
	/**
	 * The JSON request body, kept apart from the parameters so a body
	 * property may share a parameter's name. Sent whenever it is given,
	 * even `{}`.
	 */
	body?: unknown;
	/**
	 * The profile whose auth requests carry (and, for a relative extension,
	 * whose host they go to). Default: the extension's stored profile; with
	 * none, requests are not authenticated.
	 */
	profile?: string;
	/**
	 * Whether `profile`'s own entry for the extension (endpoint and
	 * credentials) applies, as `resolveExtensionCall` says. Default: true
	 * when `profile` is given. Without `profile`, the extension's stored
	 * profile is only a fallback and its entry never applies.
	 */
	profileEndpoint?: boolean;
}

function findOperation(
	extension: InstalledExtension,
	operationId: string,
	method?: string,
	path?: string,
): ApiSpecOperation {
	const op = extension.operations.find(
		(o) =>
			o.operationId === operationId &&
			(method === undefined ||
				o.method.toUpperCase() === method.toUpperCase()) &&
			(path === undefined || o.path === path),
	);
	if (!op) {
		throw invalid(
			`Extension '${extension.manifest.name}' has no operation ${operationId}`,
			"operation",
		);
	}
	return op;
}

function pathParamNames(path: string): string[] {
	return [...path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]);
}

function queryValue(value: unknown): string | string[] {
	if (Array.isArray(value)) return value.map(String);
	return typeof value === "object" && value !== null
		? JSON.stringify(value)
		: String(value);
}

/** The base URL of `extension` for one call. */
function baseUrlFor(
	extension: InstalledExtension,
	profile: string | undefined,
	endpoint: ProfileExtensionEndpoint | undefined,
	ctx: C8ctlContext,
): string {
	const m = extension.manifest;
	if (endpoint?.baseUrl !== undefined) {
		return endpoint.baseUrl.startsWith("/")
			? `${profileOrigin(profile, ctx, m.name)}${trimSlash(endpoint.baseUrl)}`
			: trimSlash(endpoint.baseUrl);
	}
	return m.source === "relative"
		? `${profileOrigin(profile, ctx, m.name)}${m.baseUrl}`
		: m.baseUrl;
}

function trimSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

/**
 * The raw request of an extension operation: path parameters fill the
 * path, query parameters the query string, and `body` is the JSON body.
 *
 * @throws {C8ctlError} `invalid-input` for a missing path parameter or an
 *   unknown operation; `profile-not-found`.
 */
export function extensionOperationRequest(
	input: CallExtensionOperationInput,
	ctx: C8ctlContext = {},
): RawRequestInput {
	const { extension } = input;
	const op = findOperation(
		extension,
		input.operation,
		input.method,
		input.path,
	);
	const profile = input.profile ?? extension.manifest.profile;
	if (!op.path.startsWith("/")) {
		throw invalid(
			`Operation ${op.operationId} has a path that does not start with '/'`,
			"operation",
		);
	}
	const values = input.input;
	// Spec-derived names may be `constructor` or `__proto__`: read own
	// values only and collect into maps without a prototype.
	const ownValue = (name: string): unknown =>
		Object.hasOwn(values, name) ? values[name] : undefined;
	const known = new Set<string>();
	let path = op.path;
	for (const name of pathParamNames(op.path)) {
		known.add(name);
		const value = ownValue(name);
		if (value === undefined || value === null || value === "") {
			throw invalid(`Missing path parameter ${name}`, name);
		}
		assertNoDotSegmentPathValue(name, value, { encoded: true });
		path = path.split(`{${name}}`).join(encodeURIComponent(String(value)));
	}
	const pathNames = new Set(known);
	const explicitQuery = input.query ?? {};
	for (const name of Object.keys(explicitQuery)) {
		if (!op.queryParams.some((q) => q.name === name)) {
			throw invalid(
				`Operation ${op.operationId} has no query parameter ${name}`,
				name,
			);
		}
	}
	const query: Record<string, string | string[]> = Object.create(null);
	for (const q of op.queryParams) {
		const value = Object.hasOwn(explicitQuery, q.name)
			? explicitQuery[q.name]
			: pathNames.has(q.name)
				? undefined
				: ownValue(q.name);
		known.add(q.name);
		if (value === undefined) continue;
		query[q.name] = queryValue(value);
	}
	// A positional that is neither a path nor a query parameter is a body
	// field (the bundler lets `x-cli.positional` name one).
	const bodyPositionals: Record<string, unknown> = Object.create(null);
	for (const name of Object.keys(values)) {
		if (
			!known.has(name) &&
			op.hasRequestBody &&
			op.cli?.positional.includes(name)
		) {
			bodyPositionals[name] = ownValue(name);
			known.add(name);
		}
	}
	for (const name of Object.keys(values)) {
		if (!known.has(name)) {
			throw invalid(
				`Operation ${op.operationId} has no parameter ${name}; pass body fields as the body`,
				name,
			);
		}
	}
	if (input.body !== undefined && !op.hasRequestBody) {
		throw invalid(`Operation ${op.operationId} takes no request body`, "body");
	}
	let body = input.body;
	if (Object.keys(bodyPositionals).length > 0) {
		if (body !== undefined && !isRecord(body)) {
			throw invalid(
				`Operation ${op.operationId} takes positional body fields; the body must be a JSON object`,
				"body",
			);
		}
		body = Object.assign(Object.create(null), body, bodyPositionals);
	}
	const endpoint =
		input.profile === undefined || input.profileEndpoint === false
			? undefined
			: profileExtensionEndpoint(profile, extension.manifest.name, ctx);
	const url = baseUrlFor(extension, profile, endpoint, ctx);
	// An endpoint with its own credentials uses them, never the profile's.
	const auth = endpoint?.auth
		? { baseUrl: url, ...endpoint.auth }
		: authConfig(profile, ctx);
	return {
		method: op.method.toUpperCase(),
		url: `${url}${path}`,
		...(Object.keys(query).length > 0 && { query }),
		...(body !== undefined && { body }),
		...(auth && { auth }),
	};
}

/** The request `callExtensionOperation` sends, as `--dry-run` shows it. */
export function callExtensionOperationRequest(
	input: CallExtensionOperationInput,
	ctx: C8ctlContext = {},
): RawRequestPreview {
	return rawRequestPreview(extensionOperationRequest(input, ctx));
}

/**
 * Call an operation of an installed extension through `rawRequest`.
 *
 * @throws {C8ctlError} as `extensionOperationRequest` and `rawRequest`.
 */
export async function callExtensionOperation(
	input: CallExtensionOperationInput,
	ctx: C8ctlContext = {},
): Promise<unknown> {
	return rawRequest(extensionOperationRequest(input, ctx), ctx);
}
