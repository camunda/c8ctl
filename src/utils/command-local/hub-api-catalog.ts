/**
 * The `c8ctl hub` catalog: one command per Camunda Hub Public API operation,
 * read from `@camunda8/hub-api`'s spec metadata through the generic catalogue
 * engine (`api-catalog.ts`).
 */

import { specMetadata } from "@camunda8/hub-api/spec-metadata";
import { createApiCatalog } from "./api-catalog.ts";

/** The Camunda Hub Public API catalogue. */
export const hubApiCatalog = createApiCatalog({
	namespace: "hub",
	operations: specMetadata.operations,
	// The coverage test fails when the SDK adds a multipart operation that is
	// missing here. Each file is one part named `readme` or `template`.
	multipartFileFields: {
		ingestCatalogAssets: [
			{ name: "readme", multiple: true, flag: "readme" },
			{ name: "template", multiple: true, flag: "template" },
		],
	},
});
