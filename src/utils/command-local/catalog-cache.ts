/**
 * Refreshed API catalogues: spec metadata that `c8ctl cluster-api refresh`
 * and `c8ctl hub refresh` built from a newer API spec after release, cached
 * under `<dataDir>/catalogs/<namespace>/catalog.json`.
 *
 * This module reads the cache (no network) and builds the active catalogue:
 * the refreshed metadata when a cache exists and its `specHash` differs from
 * the SDK's, else the SDK's own metadata. A corrupt cache falls back to the
 * SDK catalogue with a warning. Writing the cache is the job of the
 * `catalogs` service (`src/services/catalogs.ts`).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getUserDataDir, isRecord } from "../../core/index.ts";
import {
	type ApiCatalog,
	type ApiCatalogSource,
	type ApiSpecOperation,
	createApiCatalog,
} from "./api-catalog.ts";

/** The namespaces whose catalogue can be refreshed. */
export type RefreshableNamespace = "cluster-api" | "hub";

/**
 * The flags of `c8ctl <namespace> refresh`. A query parameter of a
 * refreshable catalogue never takes one of these names (it gets
 * `query-<name>`), so a refreshed operation cannot shadow them.
 */
export const CATALOG_REFRESH_FLAG_NAMES: readonly string[] = [
	"spec",
	"reset",
	"ref",
	"repo",
	"from-cluster",
];

/** Version of the cache file format. */
export const CATALOG_CACHE_SCHEMA = 1;

/** Where a refreshed catalogue's spec came from. */
export type CatalogSpecSource =
	| { kind: "ref"; repo: string; ref: string }
	| { kind: "spec"; location: string }
	| { kind: "cluster"; url: string };

/** The manifest of a refreshed catalogue. */
export interface CatalogManifest {
	schema: number;
	namespace: RefreshableNamespace;
	/** The `specHash` of the refreshed metadata. */
	specHash: string;
	source: CatalogSpecSource;
	/** ISO time the spec was fetched. */
	fetchedAt: string;
	/** The SDK package and version the catalogue was refreshed with. */
	sdk: { name: string; version: string; specHash: string };
	/** Number of operations in the refreshed metadata. */
	operationCount: number;
}

/** A refreshed catalogue as cached. */
export interface CatalogCache {
	manifest: CatalogManifest;
	operations: ApiSpecOperation[];
}

/** Where the active catalogue of a namespace comes from. */
export type CatalogOrigin =
	| {
			kind: "sdk";
			/** Why a cached catalogue was not used (corrupt, unreadable). */
			warning?: string;
			/** The cache exists but has the SDK's spec hash. */
			sameAsSdk?: boolean;
	  }
	| { kind: "refreshed"; manifest: CatalogManifest };

/** The cache directory of `namespace`. */
export function catalogCacheDir(
	namespace: RefreshableNamespace,
	dataDir: string = getUserDataDir(),
): string {
	return join(dataDir, "catalogs", namespace);
}

/** The cache file of `namespace`. */
export function catalogCacheFile(
	namespace: RefreshableNamespace,
	dataDir?: string,
): string {
	return join(catalogCacheDir(namespace, dataDir), "catalog.json");
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

/** Whether `value` has the fields of a spec metadata operation the catalogue reads. */
export function isSpecOperation(value: unknown): value is ApiSpecOperation {
	if (!isRecord(value)) return false;
	if (
		typeof value.operationId !== "string" ||
		typeof value.path !== "string" ||
		typeof value.method !== "string" ||
		typeof value.hasRequestBody !== "boolean" ||
		!Array.isArray(value.queryParams) ||
		!value.queryParams.every(
			(q) =>
				isRecord(q) &&
				typeof q.name === "string" &&
				typeof q.required === "boolean",
		) ||
		!isStringArray(value.requestBodyContentTypes) ||
		!isOptionalString(value.summary) ||
		!isOptionalString(value.description) ||
		typeof value.eventuallyConsistent !== "boolean"
	) {
		return false;
	}
	const cli = value.cli;
	if (cli === null || cli === undefined) return true;
	return (
		isRecord(cli) &&
		typeof cli.resource === "string" &&
		typeof cli.verb === "string" &&
		isStringArray(cli.command) &&
		Array.isArray(cli.aliases) &&
		cli.aliases.every(isStringArray) &&
		isStringArray(cli.positional) &&
		(cli.variadic === undefined || typeof cli.variadic === "boolean") &&
		(cli.audience === "public" || cli.audience === "operator")
	);
}

/** Spec-derived command words that are safe in a shell completion script. */
const SAFE_WORD = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * An operation whose spec-derived words are unsafe in a shell completion
 * script (or an operator operation) gets no command.
 */
function withSafeCli(op: ApiSpecOperation): ApiSpecOperation {
	const cli = op.cli;
	if (!cli) return op;
	const words = [
		...cli.command,
		...cli.aliases.flat(),
		...cli.positional,
		...op.queryParams.map((q) => q.name),
	];
	return words.every((w) => SAFE_WORD.test(w)) ? op : { ...op, cli: null };
}

function parseSource(value: unknown): CatalogSpecSource {
	if (isRecord(value)) {
		if (
			value.kind === "ref" &&
			typeof value.repo === "string" &&
			typeof value.ref === "string"
		) {
			return { kind: "ref", repo: value.repo, ref: value.ref };
		}
		if (value.kind === "spec" && typeof value.location === "string") {
			return { kind: "spec", location: value.location };
		}
		if (value.kind === "cluster" && typeof value.url === "string") {
			return { kind: "cluster", url: value.url };
		}
	}
	throw new Error("the manifest has no valid source");
}

/**
 * Parse a cache file's content.
 *
 * @throws {Error} when the content is not a valid catalogue of `namespace`.
 */
export function parseCatalogCache(
	value: unknown,
	namespace: RefreshableNamespace,
): CatalogCache {
	if (!isRecord(value) || !isRecord(value.manifest)) {
		throw new Error("the cache has no manifest");
	}
	const m = value.manifest;
	if (m.schema !== CATALOG_CACHE_SCHEMA) {
		throw new Error(`unsupported cache schema ${String(m.schema)}`);
	}
	if (m.namespace !== namespace) {
		throw new Error(`the cache belongs to ${String(m.namespace)}`);
	}
	const sdk = m.sdk;
	if (
		typeof m.specHash !== "string" ||
		typeof m.fetchedAt !== "string" ||
		!isRecord(sdk) ||
		typeof sdk.name !== "string" ||
		typeof sdk.version !== "string" ||
		typeof sdk.specHash !== "string"
	) {
		throw new Error("the manifest is incomplete");
	}
	const ops = value.operations;
	if (!Array.isArray(ops) || ops.length === 0) {
		throw new Error("the cache has no operations");
	}
	if (!ops.every(isSpecOperation)) {
		throw new Error("the cache has a malformed operation");
	}
	return {
		manifest: {
			schema: CATALOG_CACHE_SCHEMA,
			namespace,
			specHash: m.specHash,
			source: parseSource(m.source),
			fetchedAt: m.fetchedAt,
			sdk: { name: sdk.name, version: sdk.version, specHash: sdk.specHash },
			operationCount: ops.length,
		},
		operations: ops.map(withSafeCli),
	};
}

/** The outcome of reading a namespace's cache. */
export type CatalogCacheRead =
	| { kind: "none" }
	| { kind: "cache"; cache: CatalogCache }
	| { kind: "corrupt"; reason: string };

/** Read the cache of `namespace` from `dataDir` (no network). */
export function readCatalogCache(
	namespace: RefreshableNamespace,
	dataDir?: string,
): CatalogCacheRead {
	const file = catalogCacheFile(namespace, dataDir);
	if (!existsSync(file)) return { kind: "none" };
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return { kind: "cache", cache: parseCatalogCache(parsed, namespace) };
	} catch (error) {
		return {
			kind: "corrupt",
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

/** The active catalogue of a namespace and where it comes from. */
export interface ResolvedCatalog {
	operations: readonly ApiSpecOperation[];
	origin: CatalogOrigin;
}

/**
 * The operations a namespace runs with: the refreshed ones when the cache
 * exists and differs from the SDK, else `sdkOperations`.
 */
export function resolveCatalogOperations(
	namespace: RefreshableNamespace,
	sdk: { operations: readonly ApiSpecOperation[]; specHash: string },
	dataDir?: string,
): ResolvedCatalog {
	const read = readCatalogCache(namespace, dataDir);
	if (read.kind === "none") {
		return { operations: sdk.operations, origin: { kind: "sdk" } };
	}
	if (read.kind === "corrupt") {
		return {
			operations: sdk.operations,
			origin: {
				kind: "sdk",
				warning: `The refreshed ${namespace} catalog is unreadable (${read.reason}); using the SDK catalog. Run 'c8ctl ${namespace} refresh' again, or 'c8ctl ${namespace} refresh --reset'.`,
			},
		};
	}
	if (read.cache.manifest.specHash === sdk.specHash) {
		return {
			operations: sdk.operations,
			origin: { kind: "sdk", sameAsSdk: true },
		};
	}
	return {
		operations: read.cache.operations,
		origin: { kind: "refreshed", manifest: read.cache.manifest },
	};
}

/** An API catalogue that may be replaced by a refreshed one at run time. */
export interface RefreshableApiCatalog extends ApiCatalog {
	/** Where the active catalogue comes from. */
	origin(): CatalogOrigin;
	/** The spec metadata operation of `operationId` in the active catalogue. */
	operation(operationId: string): ApiSpecOperation | undefined;
	/** The catalogue built from the SDK's own metadata. */
	sdk(): ApiCatalog;
	/** Read the cache again, after a refresh or reset changed it. */
	reload(): void;
}

const refreshable = new WeakSet<object>();

/** Whether `catalog` was built by `createRefreshableApiCatalog`. */
export function isRefreshableApiCatalog(
	catalog: ApiCatalog,
): catalog is RefreshableApiCatalog {
	return refreshable.has(catalog);
}

/**
 * A catalogue that reads the refreshed cache of `source.namespace` on first
 * use (from `C8CTL_DATA_DIR` or the default data directory), and the SDK
 * metadata otherwise.
 */
export function createRefreshableApiCatalog(
	source: ApiCatalogSource & {
		readonly namespace: RefreshableNamespace;
		readonly specHash: string;
	},
): RefreshableApiCatalog {
	let sdkCatalog: ApiCatalog | undefined;
	let active:
		| {
				catalog: ApiCatalog;
				origin: CatalogOrigin;
				ops: ReadonlyMap<string, ApiSpecOperation>;
		  }
		| undefined;
	const withReserved = {
		...source,
		reservedFlags: [
			...(source.reservedFlags ?? []),
			...CATALOG_REFRESH_FLAG_NAMES,
		],
	};
	const sdk = () => {
		sdkCatalog ??= createApiCatalog(withReserved);
		return sdkCatalog;
	};
	const resolve = () => {
		if (active) return active;
		const resolved = resolveCatalogOperations(source.namespace, {
			operations: source.operations,
			specHash: source.specHash,
		});
		const catalog =
			resolved.origin.kind === "sdk"
				? sdk()
				: createApiCatalog({
						...withReserved,
						operations: resolved.operations,
					});
		active = {
			catalog,
			origin: resolved.origin,
			ops: new Map(resolved.operations.map((op) => [op.operationId, op])),
		};
		return active;
	};
	const catalog: RefreshableApiCatalog = {
		namespace: source.namespace,
		...(source.versionProduct && { versionProduct: source.versionProduct }),
		commands: () => resolve().catalog.commands(),
		exclusions: () => resolve().catalog.exclusions(),
		resources: () => resolve().catalog.resources(),
		operationWords: () => resolve().catalog.operationWords(),
		queryFlags: () => resolve().catalog.queryFlags(),
		fileFlags: () => resolve().catalog.fileFlags(),
		bodyFlags: () => resolve().catalog.bodyFlags(),
		find: (words) => resolve().catalog.find(words),
		commandsFor: (resource) => resolve().catalog.commandsFor(resource),
		usage: (command) => resolve().catalog.usage(command),
		origin: () => resolve().origin,
		operation: (id) => resolve().ops.get(id),
		sdk,
		reload: () => {
			active = undefined;
		},
	};
	refreshable.add(catalog);
	return catalog;
}

/** A one-line description of where a catalogue comes from, for help. */
export function describeCatalogOrigin(origin: CatalogOrigin): string {
	if (origin.kind === "sdk") return "SDK (bundled with c8ctl)";
	const m = origin.manifest;
	const from =
		m.source.kind === "ref"
			? `${m.source.repo}@${m.source.ref}`
			: m.source.kind === "cluster"
				? `cluster ${m.source.url}`
				: m.source.location;
	return `refreshed from ${from} on ${m.fetchedAt.slice(0, 10)}`;
}
