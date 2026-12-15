/**
 * The `c8ctl hub` catalog: one command per Camunda Hub Public API operation,
 * read from `@camunda8/hub-api`'s spec metadata through the generic catalogue
 * engine (`api-catalog.ts`).
 */

import { specMetadata } from "@camunda8/hub-api/spec-metadata";
import { createRefreshableApiCatalog } from "./catalog-cache.ts";
import { withSpecMetadataDocs } from "./spec-metadata-docs.ts";

/**
 * The Camunda Hub Public API catalogue: the SDK's, or one refreshed from a
 * newer spec (`c8ctl hub refresh`).
 */
export const hubApiCatalog = createRefreshableApiCatalog({
	namespace: "hub",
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
	// missing here. Each file is one part named `readme` or `template`.
	multipartFileFields: {
		ingestCatalogAssets: [
			{ name: "readme", multiple: true, flag: "readme" },
			{ name: "template", multiple: true, flag: "template" },
		],
	},
});
