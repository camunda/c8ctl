/**
 * Refreshed API catalogues: let `c8ctl cluster-api` and `c8ctl hub` pick up
 * operations of a newer API spec after a c8ctl release, without a new c8ctl
 * or SDK release.
 *
 * `refreshApiCatalog` fetches a spec (camunda/camunda at a git ref, a spec
 * file or URL, or the connected cluster's own spec), turns it into spec
 * metadata with `camunda-schema-bundler` (the same naming as the SDKs and
 * d8ctl) and caches it atomically under `<dataDir>/catalogs/<namespace>/`.
 * The catalogue then runs with the cached metadata whenever its `specHash`
 * differs from the SDK's; operations the SDK knows still go through the
 * SDK, and the others go through `rawRequest`
 * (`callOperationByName` / `callHubOperationByName`).
 */

import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { specMetadata as hubSpecMetadata } from "@camunda8/hub-api/spec-metadata";
import { specMetadata as clusterSpecMetadata } from "@camunda8/orchestration-cluster-api/spec-metadata";
import { parse as parseYaml } from "yaml";
import {
	type C8ctlContext,
	C8ctlError,
	callCluster,
	connect,
	emit,
	getUserDataDir,
	isRecord,
	redactUrl,
	type Target,
	throwIfCancelled,
} from "../core/index.ts";
import {
	type ApiSpecOperation,
	CATALOG_CACHE_SCHEMA,
	type CatalogManifest,
	type CatalogSpecSource,
	catalogCacheDir,
	catalogCacheFile,
	isSpecOperation,
	type RefreshableNamespace,
	readCatalogCache,
	withConsoleCaptured,
	withSpecMetadataDocs,
} from "../utils/index.ts";
import { CLUSTER_SCOPED_PREFIX, withClientFetch } from "./operations.ts";
import { rawResponse } from "./raw-request.ts";

/** The upstream repository of the Orchestration Cluster API spec. */
export const CAMUNDA_SPEC_REPO = "https://github.com/camunda/camunda.git";

/** The message for a REST address that does not parse, without its secrets. */
function noRestAddressMessage(restAddress: string): string {
	const shown = redactUrl(restAddress, "");
	return shown
		? `The cluster has no valid REST address (${shown}).`
		: "The cluster has no valid REST address.";
}

/** The largest spec accepted from a file, URL or cluster, in bytes. */
export const MAX_CATALOG_SPEC_BYTES = 20 * 1024 * 1024;

/** Budget for a fetched spec once re-serialized as JSON (YAML aliases expanded). */
const MAX_CATALOG_SPEC_JSON_BYTES = 2 * MAX_CATALOG_SPEC_BYTES;

class SpecTooLargeError extends Error {}

/**
 * The springdoc group of the Orchestration Cluster API spec. A cluster's
 * default document (`/v3/api-docs`) has every controller with Java method
 * names as operation ids; the curated spec is only this group.
 */
export const CLUSTER_SPEC_GROUP = "Orchestration Cluster API";

/** springdoc's list of a cluster's API document groups. */
export const CLUSTER_SPEC_CONFIG_PATH = "/v3/api-docs/swagger-config";

/** The path a cluster serves the Orchestration Cluster API spec at. */
export const CLUSTER_SPEC_PATH = `/v3/api-docs/${encodeURIComponent(CLUSTER_SPEC_GROUP)}`;

/** The API prefix of the paths in the cluster's OpenAPI document. */
const CLUSTER_API_PREFIX = "/v2";

const SDKS: Record<
	RefreshableNamespace,
	{
		name: string;
		specHash: string;
		operations: readonly ApiSpecOperation[];
	}
> = {
	"cluster-api": {
		name: "@camunda8/orchestration-cluster-api",
		specHash: clusterSpecMetadata.specHash,
		operations: clusterSpecMetadata.operations,
	},
	hub: {
		name: "@camunda8/hub-api",
		specHash: hubSpecMetadata.specHash,
		operations: hubSpecMetadata.operations,
	},
};

function invalid(message: string, field: string): C8ctlError {
	return new C8ctlError("invalid-input", message, { field });
}

function isNamespace(value: string): value is RefreshableNamespace {
	return value === "cluster-api" || value === "hub";
}

function assertNamespace(value: string): RefreshableNamespace {
	if (!isNamespace(value)) {
		throw invalid(
			`'${value}' has no refreshable catalog; use cluster-api or hub.`,
			"namespace",
		);
	}
	return value;
}

function dataDirOf(ctx: C8ctlContext): string {
	return ctx.dataDir ?? getUserDataDir();
}

/** The installed version of an SDK package, or `unknown`. */
function sdkVersion(name: string): string {
	try {
		let dir = dirname(fileURLToPath(import.meta.resolve(name)));
		for (let i = 0; i < 6; i++) {
			const file = join(dir, "package.json");
			if (existsSync(file)) {
				const pkg: unknown = JSON.parse(readFileSync(file, "utf8"));
				if (
					isRecord(pkg) &&
					pkg.name === name &&
					typeof pkg.version === "string"
				) {
					return pkg.version;
				}
			}
			dir = dirname(dir);
		}
	} catch {
		// fall through
	}
	return "unknown";
}

// ─── Status ──────────────────────────────────────────────────────────────────

/** The state of a namespace's catalogue. */
export interface ApiCatalogStatus {
	namespace: RefreshableNamespace;
	/**
	 * `sdk`: no refreshed catalogue (or one with the SDK's spec); `refreshed`:
	 * the refreshed catalogue is in use; `corrupt`: the cache is unreadable,
	 * so the SDK catalogue is used.
	 */
	state: "sdk" | "refreshed" | "corrupt";
	/** The refreshed catalogue's manifest, when one is cached and readable. */
	manifest?: CatalogManifest;
	/** Why the cache is unreadable (`corrupt`). */
	reason?: string;
	/** The SDK the catalogue falls back to. */
	sdk: { name: string; version: string; specHash: string };
	/** Operations in the refreshed catalogue that the SDK does not know. */
	addedOperations?: string[];
	/** Operations of the SDK that the refreshed catalogue no longer has. */
	removedOperations?: string[];
}

function sdkInfo(namespace: RefreshableNamespace) {
	const sdk = SDKS[namespace];
	return {
		name: sdk.name,
		version: sdkVersion(sdk.name),
		specHash: sdk.specHash,
	};
}

function diff(
	namespace: RefreshableNamespace,
	operations: readonly ApiSpecOperation[],
): { addedOperations: string[]; removedOperations: string[] } {
	const sdkIds = new Set(SDKS[namespace].operations.map((o) => o.operationId));
	const ids = new Set(operations.map((o) => o.operationId));
	return {
		addedOperations: [...ids].filter((id) => !sdkIds.has(id)).sort(),
		removedOperations: [...sdkIds].filter((id) => !ids.has(id)).sort(),
	};
}

/**
 * The state of the catalogue of `namespace`, read from the cache (no
 * network).
 *
 * @throws {C8ctlError} `invalid-input` for an unknown namespace.
 */
export function getApiCatalogStatus(
	input: { namespace: string },
	ctx: C8ctlContext = {},
): ApiCatalogStatus {
	const namespace = assertNamespace(input.namespace);
	const sdk = sdkInfo(namespace);
	const read = readCatalogCache(namespace, dataDirOf(ctx));
	if (read.kind === "none") return { namespace, state: "sdk", sdk };
	if (read.kind === "corrupt") {
		return { namespace, state: "corrupt", reason: read.reason, sdk };
	}
	const { manifest, operations } = read.cache;
	return {
		namespace,
		state: manifest.specHash === sdk.specHash ? "sdk" : "refreshed",
		manifest,
		sdk,
		...diff(namespace, operations),
	};
}

// ─── Reset ───────────────────────────────────────────────────────────────────

/**
 * Drop the refreshed catalogue of `namespace`, so the SDK catalogue is used
 * again. Returns whether a cache was removed.
 *
 * @throws {C8ctlError} `invalid-input` for an unknown namespace.
 */
export function resetApiCatalog(
	input: { namespace: string },
	ctx: C8ctlContext = {},
): { namespace: RefreshableNamespace; removed: boolean } {
	const namespace = assertNamespace(input.namespace);
	throwIfCancelled(ctx);
	const file = catalogCacheFile(namespace, dataDirOf(ctx));
	const removed = existsSync(file);
	// Only the cache file: a concurrent refresh's temp file stays.
	rmSync(file, { force: true });
	return { namespace, removed };
}

// ─── Refresh ─────────────────────────────────────────────────────────────────

export interface RefreshApiCatalogInput {
	/** `cluster-api` or `hub`. */
	namespace: string;
	/**
	 * A git ref of the spec repository (branch, tag or SHA), e.g. `main` or
	 * `stable/8.9`. Cluster API only; the default source of `cluster-api`.
	 */
	ref?: string;
	/** The spec repository. Default: camunda/camunda. */
	repo?: string;
	/** A spec file path or http(s) URL (JSON or YAML, one document). */
	spec?: string;
	/**
	 * Fetch the Orchestration Cluster API spec the connected cluster serves (springdoc group `Orchestration Cluster API`), with its
	 * credentials. Cluster API only.
	 */
	fromCluster?: { target: Target };
}

export interface RefreshApiCatalogResult extends ApiCatalogStatus {
	manifest: CatalogManifest;
	/** True when the fetched spec is the SDK's: the SDK catalogue stays in use. */
	sameAsSdk: boolean;
}

/** The bundler, loaded only when a catalogue is refreshed. */
async function bundler() {
	return import("camunda-schema-bundler");
}

function unreadableSpec(path: string, error: unknown): C8ctlError {
	return invalid(
		`Cannot read the spec file ${path}: ${error instanceof Error ? error.message : String(error)}`,
		"spec",
	);
}

function readSpecFile(path: string): Uint8Array {
	let size: number;
	try {
		size = statSync(path).size;
	} catch (error) {
		throw unreadableSpec(path, error);
	}
	if (size > MAX_CATALOG_SPEC_BYTES) {
		throw new C8ctlError(
			"response-too-large",
			`The spec is larger than ${MAX_CATALOG_SPEC_BYTES} bytes.`,
		);
	}
	try {
		return new Uint8Array(readFileSync(path));
	} catch (error) {
		throw unreadableSpec(path, error);
	}
}

/**
 * The URL of the cluster's Orchestration Cluster API spec: the group's URL
 * in springdoc's swagger-config, else the group's default path.
 */
async function clusterSpecUrl(
	base: string,
	headers: Record<string, string>,
	ctx: C8ctlContext,
): Promise<string | undefined> {
	const origin = new URL(base).origin;
	let config: unknown;
	try {
		const res = await rawResponse(
			{
				method: "GET",
				url: `${base}${CLUSTER_SPEC_CONFIG_PATH}`,
				headers: { ...headers, accept: "application/json" },
				maxResponseBytes: MAX_CATALOG_SPEC_BYTES,
				attempts: 3,
				credentialed: true,
			},
			ctx,
		);
		config = JSON.parse(new TextDecoder().decode(res.bytes));
	} catch (error) {
		if (error instanceof C8ctlError && error.code === "cancelled") throw error;
		// No swagger-config: try the group's default path.
		return undefined;
	}
	const urls =
		isRecord(config) && Array.isArray(config.urls) ? config.urls : [];
	for (const entry of urls) {
		if (
			isRecord(entry) &&
			entry.name === CLUSTER_SPEC_GROUP &&
			typeof entry.url === "string"
		) {
			try {
				const url = new URL(entry.url, origin);
				// Only the cluster's own origin gets its credentials.
				if (url.origin === origin) return url.href;
			} catch {
				// fall through
			}
		}
	}
	return undefined;
}

/**
 * The bases the cluster's spec may be served under, most specific first:
 * the REST address's parent (without a trailing `/v2`, the base
 * cluster-scoped operations use), then the origin root.
 */
export function clusterSpecBases(restAddress: string): string[] {
	const url = new URL(restAddress);
	let path = url.pathname.replace(/\/+$/, "");
	if (path.endsWith("/v2")) path = path.slice(0, -"/v2".length);
	path = path.replace(/\/+$/, "");
	const parent = `${url.origin}${path}`;
	return parent === url.origin ? [url.origin] : [parent, url.origin];
}

/**
 * A fetched spec must be self-contained: the bundler follows external
 * `$ref`s (local files, `file:` URLs), so a served document could make
 * c8ctl read local files into the catalog or hang on `/dev/zero`. Only
 * local `#/…` pointers are accepted.
 *
 * Returns the checked document re-serialized as JSON: the bundler reads
 * these bytes, not the served ones, so it parses exactly the object that
 * was checked and no YAML parser difference (duplicate keys, merge keys,
 * tags) can hide a `$ref` from this check.
 */
function selfContainedSpec(bytes: Uint8Array, url: string): Uint8Array {
	let doc: unknown;
	try {
		doc = parseYaml(new TextDecoder().decode(bytes), {
			maxAliasCount: 10_000,
			// Services never print: yaml would otherwise emit warnings via process.emitWarning.
			logLevel: "error",
			// A collection key (`? [$ref]`) stays a non-`$ref` key here, but the
			// bundler's parser stringifies it to `$ref`: refuse non-scalar keys.
			stringKeys: true,
		});
	} catch (error) {
		throw new C8ctlError(
			"invalid-spec",
			`The document at ${url} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error, details: { url } },
		);
	}
	const stack: unknown[] = [doc];
	const seen = new Set<object>();
	while (stack.length > 0) {
		const node = stack.pop();
		if (typeof node === "object" && node !== null) {
			if (seen.has(node)) continue;
			seen.add(node);
		}
		if (node instanceof Map || node instanceof Set) {
			// `!!omap`/`!!set` parse to Map/Set here, but the bundler's parser
			// sees them as plain arrays, so their `$ref`s would slip past this
			// walk. OpenAPI never needs them: refuse them outright.
			throw new C8ctlError(
				"invalid-spec",
				`The document at ${url} uses a YAML !!omap, !!pairs or !!set collection, which OpenAPI does not allow.`,
				{ details: { url } },
			);
		}
		if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
			// A YAML 1.1 `!!binary` scalar parses to a Uint8Array: walking it
			// with Object.values would allocate one entry per byte. OpenAPI
			// never needs binary scalars: refuse them before traversal.
			throw new C8ctlError(
				"invalid-spec",
				`The document at ${url} uses a YAML !!binary scalar, which OpenAPI does not allow.`,
				{ details: { url } },
			);
		}
		if (Array.isArray(node)) {
			for (const child of node) stack.push(child);
		} else if (isRecord(node)) {
			const ref = node.$ref;
			if (
				ref !== undefined &&
				(typeof ref !== "string" || !ref.startsWith("#"))
			) {
				throw new C8ctlError(
					"invalid-spec",
					`The document at ${url} has an external $ref (${typeof ref === "string" ? ref : "non-string"}); only local '#/…' references are allowed.`,
					{ details: { url } },
				);
			}
			for (const child of Object.values(node)) stack.push(child);
		}
	}
	let json: string | undefined;
	try {
		// Aliases expand on serialization, so a small document can grow far
		// past the fetch cap (nested or repeated aliases). Measure the exact
		// JSON that will be written, stopping at the budget, before the
		// expanded string exists.
		jsonSerializedBytes(doc, MAX_CATALOG_SPEC_JSON_BYTES);
		json = JSON.stringify(doc);
	} catch (error) {
		if (error instanceof SpecTooLargeError) {
			throw new C8ctlError(
				"invalid-spec",
				`The document at ${url} expands to more than ${MAX_CATALOG_SPEC_JSON_BYTES} bytes of JSON (YAML aliases).`,
				{ details: { url } },
			);
		}
		// A recursive alias without a `$ref` has no JSON form.
		throw new C8ctlError(
			"invalid-spec",
			`The document at ${url} cannot be read as JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error, details: { url } },
		);
	}
	if (json === undefined) {
		throw new C8ctlError("invalid-spec", `The document at ${url} is empty.`, {
			details: { url },
		});
	}
	return new TextEncoder().encode(json);
}

/**
 * Refuse a cluster document that is not the Orchestration Cluster API
 * spec (e.g. springdoc's default document of every controller), so a
 * refresh never replaces the catalogue with Java method names.
 */
function assertClusterSpec(bytes: Uint8Array, url: string): void {
	let doc: unknown;
	try {
		doc = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		doc = undefined;
	}
	const title =
		isRecord(doc) && isRecord(doc.info) && typeof doc.info.title === "string"
			? doc.info.title
			: undefined;
	if (title !== CLUSTER_SPEC_GROUP) {
		throw new C8ctlError(
			"invalid-spec",
			`The document at ${url} is not the '${CLUSTER_SPEC_GROUP}' spec (title: ${title === undefined ? "none" : `'${title}'`}). Use --ref <branch> instead; the current catalog is kept.`,
			{ details: { url, title } },
		);
	}
	const paths =
		isRecord(doc) && isRecord(doc.paths) ? Object.keys(doc.paths) : [];
	// The group has paths under /v2 and, for cluster-scoped endpoints,
	// under /cluster/v2 (kept absolute; see catalogOperationRequest).
	const outside = paths.filter(
		(p) =>
			p !== CLUSTER_API_PREFIX &&
			!p.startsWith(`${CLUSTER_API_PREFIX}/`) &&
			!p.startsWith(`${CLUSTER_SCOPED_PREFIX}/`),
	);
	if (outside.length > 0) {
		throw new C8ctlError(
			"invalid-spec",
			`The document at ${url} has ${outside.length} path(s) outside ${CLUSTER_API_PREFIX} and ${CLUSTER_SCOPED_PREFIX} (e.g. ${outside[0]}); it is not the '${CLUSTER_SPEC_GROUP}' spec. The current catalog is kept.`,
			{ details: { url } },
		);
	}
}

/** Fetch the spec document of `input` into `specDir/rest-api.yaml`. */
async function fetchInto(
	namespace: RefreshableNamespace,
	input: RefreshApiCatalogInput,
	workDir: string,
	ctx: C8ctlContext,
): Promise<{
	specDir: string;
	source: CatalogSpecSource;
	/** A path prefix the spec's paths carry that the REST base already has. */
	basePath?: string;
}> {
	const specDir = join(workDir, "spec");
	const write = (bytes: Uint8Array) => {
		mkdirSync(specDir, { recursive: true });
		// JSON is YAML, so the bundler reads either from rest-api.yaml.
		writeFileSync(join(specDir, "rest-api.yaml"), bytes);
	};
	if (input.spec !== undefined) {
		if (/^https?:\/\//i.test(input.spec)) {
			const res = await rawResponse(
				{
					method: "GET",
					url: input.spec,
					headers: {
						accept: "application/json, application/yaml, text/yaml, */*;q=0.5",
					},
					maxResponseBytes: MAX_CATALOG_SPEC_BYTES,
					attempts: 3,
				},
				ctx,
			);
			write(selfContainedSpec(res.bytes, input.spec));
		} else {
			write(readSpecFile(input.spec));
		}
		return { specDir, source: { kind: "spec", location: input.spec } };
	}
	if (input.fromCluster) {
		const { client } = connect(input.fromCluster.target, ctx);
		const restAddress = client.getConfig().restAddress;
		let bases: string[];
		try {
			bases = clusterSpecBases(restAddress);
		} catch {
			throw invalid(noRestAddressMessage(String(restAddress)), "target");
		}
		const headers = await callCluster(() => client.getAuthHeaders(), ctx);
		const clientCtx = withClientFetch(client, ctx);
		// Each base contributes its advertised document, else its default
		// one; a 404, or a document that is not the API group (e.g. a
		// gateway answering any path), moves on to the next base's document.
		// Each base is discovered, fetched and validated before the next
		// one is looked up, so a slow later base never delays a good one.
		const tried = new Set<string>();
		async function* candidates(): AsyncGenerator<string> {
			for (const base of bases) {
				const advertised = await clusterSpecUrl(base, headers, clientCtx);
				const candidate = advertised ?? `${base}${CLUSTER_SPEC_PATH}`;
				if (tried.has(candidate)) continue;
				tried.add(candidate);
				yield candidate;
			}
		}
		// Sent with the client's fetch: a gateway profile's custom headers.
		let res: Awaited<ReturnType<typeof rawResponse>> | undefined;
		let url = "";
		let notFound: C8ctlError | undefined;
		let rejected: unknown;
		// The first other failure (401, 403, 5xx, …): the next base is still
		// tried, and this error is reported only when no base serves the spec.
		let failed: unknown;
		for await (const candidate of candidates()) {
			url ||= candidate;
			try {
				res = await rawResponse(
					{
						method: "GET",
						url: candidate,
						headers: { ...headers, accept: "application/json" },
						maxResponseBytes: MAX_CATALOG_SPEC_BYTES,
						attempts: 3,
						credentialed: true,
					},
					clientCtx,
				);
				url = candidate;
			} catch (error) {
				if (error instanceof C8ctlError && error.code === "not-found") {
					notFound ??= error;
					continue;
				}
				if (error instanceof C8ctlError && error.code === "cancelled") {
					throw error;
				}
				if (ctx.signal?.aborted) throw error;
				failed ??= error;
				continue;
			}
			try {
				assertClusterSpec(res.bytes, candidate);
				break;
			} catch (error) {
				rejected ??= error;
				res = undefined;
			}
		}
		if (res === undefined && failed !== undefined) throw failed;
		if (res === undefined && rejected !== undefined) throw rejected;
		if (res === undefined) {
			throw new C8ctlError(
				"invalid-spec",
				`The cluster does not serve the '${CLUSTER_SPEC_GROUP}' spec (${url}). Use --ref <branch> instead; the current catalog is kept.`,
				{ cause: notFound, details: { url } },
			);
		}
		write(selfContainedSpec(res.bytes, url));
		// The cluster's document has paths under its API prefix (/v2/…),
		// whatever gateway mount the profile uses; the catalogue holds paths
		// relative to the REST base, so the prefix is stripped.
		const basePath = CLUSTER_API_PREFIX;
		return {
			specDir,
			source: { kind: "cluster", url },
			basePath,
		};
	}
	if (namespace === "hub") {
		throw invalid(
			"The Hub spec has no public repository: pass --spec <file|url>.",
			"spec",
		);
	}
	const ref = input.ref ?? "main";
	const repo = input.repo ?? CAMUNDA_SPEC_REPO;
	if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-")) {
		throw invalid(`Not a git ref: ${ref}`, "ref");
	}
	const { fetchSpec } = await bundler();
	try {
		await fetchSpec({ repoUrl: repo, ref, outputDir: specDir });
	} catch (error) {
		throw new C8ctlError(
			"connection-failed",
			`Cannot fetch the spec of ${repo} at '${ref}' (git must be installed and the ref must exist): ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error, details: { repo, ref } },
		);
	}
	return { specDir, source: { kind: "ref", repo, ref } };
}

/**
 * Bundle the spec in `specDir` into catalogue operations. The bundler
 * reports progress on the console and has no logger option: its lines are
 * captured and passed to the host as `notice` events, never printed.
 */
async function bundleOperations(
	specDir: string,
	ctx: C8ctlContext,
	fromCluster: boolean,
): Promise<{ specHash: string; operations: ApiSpecOperation[] }> {
	const { bundle } = await bundler();
	let spec: unknown;
	let metadata: {
		specHash: string;
		operations: readonly unknown[];
		schemas?: Readonly<Record<string, unknown>>;
	};
	try {
		({ metadata, spec } = await withConsoleCaptured(
			(message) => emit(ctx, { type: "notice", message }),
			// A cluster's spec is springdoc's rendering, whose inline schemas
			// can match several components. The catalogue uses operation
			// metadata only, not generated types, so they are accepted.
			// springdoc also inlines the named oneOf variants of some request
			// bodies; a variant with an optional
			// tenantId is listed as `inline:<operationId>#<index>`, so the
			// default tenant is still filled in for those operations.
			() =>
				bundle({
					specDir,
					allowAmbiguousInlines: fromCluster,
					allowInlineTenantVariants: fromCluster,
				}),
		));
	} catch (error) {
		throw new C8ctlError(
			"invalid-spec",
			`The spec cannot be turned into a catalog: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	const operations = metadata.operations.filter(isSpecOperation);
	if (operations.length === 0) {
		throw new C8ctlError("invalid-spec", "The spec has no operations.");
	}
	if (operations.length !== metadata.operations.length) {
		throw new C8ctlError(
			"invalid-spec",
			"The bundler produced operations this c8ctl cannot read.",
		);
	}
	// Parameter docs, body field flags, the response tree and each field's
	// `addedInVersion` come from the bundled component schemas, and are
	// cached with the operations.
	return {
		specHash: metadata.specHash,
		operations: withSpecMetadataDocs(
			operations,
			metadata.schemas,
			// The bundled spec, not the entry file: a split spec's path items
			// are `$ref`s into other files, which only the bundle resolves.
			spec,
		),
	};
}

/** Write the cache file atomically (temp file + rename). */
function commit(
	namespace: RefreshableNamespace,
	dataDir: string,
	manifest: CatalogManifest,
	operations: readonly ApiSpecOperation[],
): void {
	const dir = catalogCacheDir(namespace, dataDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = join(dir, `.catalog.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, JSON.stringify({ manifest, operations }), {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(tmp, catalogCacheFile(namespace, dataDir));
	} finally {
		// Only this call's temp file: another refresh may be writing its own.
		rmSync(tmp, { force: true });
	}
}

function exactlyOneSource(input: RefreshApiCatalogInput): void {
	const given = [
		input.ref !== undefined || input.repo !== undefined,
		input.spec !== undefined,
		input.fromCluster !== undefined,
	].filter(Boolean).length;
	if (given > 1) {
		throw invalid(
			"Choose one spec source: --ref, --spec or --from-cluster.",
			"source",
		);
	}
	if (input.spec === "") throw invalid("--spec needs a value", "spec");
	if (input.ref === "") throw invalid("--ref needs a value", "ref");
}

/**
 * Refresh the catalogue of `namespace` from a newer spec and cache it
 * atomically: a failed refresh leaves the previous catalogue in place.
 *
 * @throws {C8ctlError} `invalid-input`; `connection-failed` when the spec
 *   cannot be fetched; the request error codes of `rawRequest` for a spec
 *   URL or cluster; `invalid-spec` when the spec cannot be bundled;
 *   `cancelled`.
 */
export async function refreshApiCatalog(
	input: RefreshApiCatalogInput,
	ctx: C8ctlContext = {},
): Promise<RefreshApiCatalogResult> {
	const namespace = assertNamespace(input.namespace);
	exactlyOneSource(input);
	if (namespace === "hub" && (input.ref || input.repo || input.fromCluster)) {
		throw invalid(
			"The Hub catalog refreshes from a spec only: pass --spec <file|url>.",
			input.fromCluster ? "fromCluster" : "ref",
		);
	}
	throwIfCancelled(ctx);
	const dataDir = dataDirOf(ctx);
	const root = join(dataDir, "catalogs");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const workDir = mkdtempSync(join(root, ".refresh-"));
	try {
		emit(ctx, { type: "progress", phase: "fetch", data: { namespace } });
		const { specDir, source, basePath } = await fetchInto(
			namespace,
			input,
			workDir,
			ctx,
		);
		throwIfCancelled(ctx);
		emit(ctx, { type: "progress", phase: "bundle", data: { namespace } });
		const bundled = await bundleOperations(
			specDir,
			ctx,
			source.kind === "cluster",
		);
		const { specHash } = bundled;
		const operations =
			basePath === undefined
				? bundled.operations
				: bundled.operations.map((o) =>
						o.path.startsWith(`${basePath}/`)
							? { ...o, path: o.path.slice(basePath.length) }
							: o,
					);
		throwIfCancelled(ctx);
		const sdk = sdkInfo(namespace);
		const manifest: CatalogManifest = {
			schema: CATALOG_CACHE_SCHEMA,
			namespace,
			specHash,
			source,
			fetchedAt: new Date().toISOString(),
			sdk,
			operationCount: operations.length,
		};
		commit(namespace, dataDir, manifest, operations);
		const sameAsSdk = specHash === sdk.specHash;
		return {
			namespace,
			state: sameAsSdk ? "sdk" : "refreshed",
			manifest,
			sdk,
			sameAsSdk,
			...diff(namespace, operations),
		};
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

/**
 * UTF-8 byte length of `JSON.stringify(value)` (no indentation), computed
 * without building it. Throws `SpecTooLargeError` as soon as the size passes
 * `limit`, and a `TypeError` on a cycle (as `JSON.stringify` would). Shared
 * (aliased) nodes are counted at every place they are written.
 */
function jsonSerializedBytes(value: unknown, limit: number): number {
	let total = 0;
	const ancestors = new Set<object>();
	const add = (n: number): void => {
		total += n;
		if (total > limit) throw new SpecTooLargeError();
	};
	// Returns false when the value is omitted (undefined, function, symbol).
	const visit = (v: unknown, inArray: boolean): boolean => {
		if (v === null) {
			add(4);
			return true;
		}
		switch (typeof v) {
			case "string":
				add(jsonStringBytes(v));
				return true;
			case "boolean":
				add(v ? 4 : 5);
				return true;
			case "number":
				add(Number.isFinite(v) ? String(v).length : 4);
				return true;
			case "bigint":
				throw new TypeError("Do not know how to serialize a BigInt");
			case "object":
				break;
			default:
				if (inArray) add(4);
				return inArray;
		}
		if (v === undefined || v === null) return false;
		const obj: object = v;
		if ("toJSON" in obj && typeof obj.toJSON === "function") {
			return visit(obj.toJSON(), inArray);
		}
		if (ancestors.has(obj)) {
			throw new TypeError("Converting circular structure to JSON");
		}
		ancestors.add(obj);
		if (Array.isArray(obj)) {
			add(2);
			obj.forEach((item, i) => {
				if (i > 0) add(1);
				visit(item, true);
			});
		} else {
			add(2);
			let first = true;
			for (const [key, item] of Object.entries(obj)) {
				const t = typeof item;
				if (t === "undefined" || t === "function" || t === "symbol") continue;
				add((first ? 0 : 1) + jsonStringBytes(key) + 1);
				first = false;
				visit(item, false);
			}
		}
		ancestors.delete(obj);
		return true;
	};
	visit(value, false);
	return total;
}

/** UTF-8 byte length of `s` as a JSON string literal (quotes and escapes included), without allocating it. */
function jsonStringBytes(s: string): number {
	let n = 2;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (
			c === 0x22 ||
			c === 0x5c ||
			c === 0x08 ||
			c === 0x09 ||
			c === 0x0a ||
			c === 0x0c ||
			c === 0x0d
		)
			n += 2;
		else if (c < 0x20) n += 6;
		else if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c <= 0xdbff) {
			const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
			if (d >= 0xdc00 && d <= 0xdfff) {
				n += 4;
				i++;
			} else n += 6;
		} else if (c >= 0xdc00 && c <= 0xdfff) n += 6;
		else n += 3;
	}
	return n;
}
