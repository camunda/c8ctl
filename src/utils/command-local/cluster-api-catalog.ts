/**
 * The `c8ctl cluster-api` catalog: one command per Orchestration Cluster
 * operation, read from the SDK's spec metadata (or a refreshed catalogue,
 * `catalog-cache.ts`) through the generic catalogue engine (`api-catalog.ts`).
 */

import { specMetadata } from "@camunda8/orchestration-cluster-api/spec-metadata";
import type {
	ApiCommand,
	ApiExclusion,
	ApiMatch,
	ApiQueryFlag,
} from "./api-catalog.ts";
import { createRefreshableApiCatalog } from "./catalog-cache.ts";
import { withSpecMetadataDocs } from "./spec-metadata-docs.ts";

/** A query parameter as a flag of a cluster-api command. */
export type ClusterApiQueryFlag = ApiQueryFlag;
/** One generated `c8ctl cluster-api <resource> <verb>` command. */
export type ClusterApiCommand = ApiCommand;
/** Operations the metadata excludes from CLIs (`cli: null`), with their ID. */
export type ClusterApiExclusion = ApiExclusion;
/** A command found from the words a user typed, and the leftover positionals. */
export type ClusterApiMatch = ApiMatch;

/**
 * The Orchestration Cluster API catalogue: the SDK's, or one refreshed from
 * a newer spec (`c8ctl cluster-api refresh`).
 */
export const clusterApiCatalog = createRefreshableApiCatalog({
	namespace: "cluster-api",
	// Parameter docs, body field flags and the response tree come from the
	// SDK's component schemas.
	operations: withSpecMetadataDocs(
		specMetadata.operations,
		specMetadata.schemas,
	),
	specHash: specMetadata.specHash,
	// `x-added-in-version` is a Camunda version (e.g. 8.10).
	versionProduct: "Camunda",
	// The coverage test fails when the SDK adds a multipart operation that is
	// missing here.
	multipartFileFields: {
		createDeployment: [{ name: "resources", multiple: true, flag: "file" }],
		createDocument: [{ name: "file", multiple: false, flag: "file" }],
		createDocuments: [{ name: "files", multiple: true, flag: "file" }],
	},
});

/** Every generated cluster-api command, sorted by command path. */
export const clusterApiCommands = (): readonly ClusterApiCommand[] =>
	clusterApiCatalog.commands();

/** Operations the SDK metadata marks as having no CLI command. */
export const clusterApiExclusions = (): readonly ClusterApiExclusion[] =>
	clusterApiCatalog.exclusions();

/** The distinct resource words (first command word), sorted. */
export const clusterApiResources = (): string[] =>
	clusterApiCatalog.resources();

/** The operation words that follow each resource word. */
export const clusterApiOperationWords = (): Record<string, string[]> =>
	clusterApiCatalog.operationWords();

/** Every distinct query flag across all commands, by flag name. */
export const clusterApiQueryFlags = (): ReadonlyMap<string, string[]> =>
	clusterApiCatalog.queryFlags();

/** Find the command the words after `cluster-api` name. */
export const findClusterApiCommand = (
	words: readonly string[],
): ClusterApiMatch | undefined => clusterApiCatalog.find(words);

/** Commands whose path starts with `resource` (for per-resource help). */
export const clusterApiCommandsFor = (
	resource: string,
): readonly ClusterApiCommand[] => clusterApiCatalog.commandsFor(resource);

/** The usage line of a command, e.g. `cluster-api process-instance get <processInstanceKey>`. */
export const clusterApiUsage = (command: ClusterApiCommand): string =>
	clusterApiCatalog.usage(command);
