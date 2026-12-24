/**
 * The `c8ctl console` catalog: one command per Camunda Console API
 * operation, read from `@camunda8/console-api`'s spec metadata through the
 * generic catalogue engine (`api-catalog.ts`). The SDK names each operation's
 * command (`cli`) and client method (`methodName`).
 */

import { specMetadata } from "@camunda8/console-api/spec-metadata";
import { createApiCatalog } from "./api-catalog.ts";
import { withSpecMetadataDocs } from "./spec-metadata-docs.ts";

/** The Camunda Console API catalogue, as the installed SDK ships it. */
export const consoleApiCatalog = createApiCatalog({
	namespace: "console",
	// Parameter docs, body field flags and the response tree come from the
	// SDK's component schemas.
	operations: withSpecMetadataDocs(
		specMetadata.operations,
		specMetadata.schemas,
	),
});
