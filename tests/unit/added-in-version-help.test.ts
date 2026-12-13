/**
 * The help line for `x-added-in-version` names the product the version
 * belongs to (#1150): Camunda for cluster-api and hub, the extension's own
 * API title for an extension, or a neutral wording when none is known.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { extensionCatalog } from "../../src/framework/extensions.ts";
import { addedInLine } from "../../src/framework/ui/help.ts";
import type { InstalledExtension } from "../../src/services/extensions.ts";
import { clusterApiCatalog } from "../../src/utils/command-local/cluster-api-catalog.ts";
import { hubApiCatalog } from "../../src/utils/command-local/hub-api-catalog.ts";

function extension(apiTitle?: string): InstalledExtension {
	return {
		manifest: {
			name: apiTitle ? "titled" : "untitled",
			source: "url",
			spec: "https://example.com/openapi.json",
			baseUrl: "https://example.com",
			baseUrlFromSpec: true,
			sha256: "0".repeat(64),
			fetchedAt: "2026-01-01T00:00:00.000Z",
			...(apiTitle && { apiTitle }),
		},
		operations: [],
	};
}

describe("added-in-version help line", () => {
	test("cluster-api says Available from Camunda", () => {
		const added = clusterApiCatalog
			.commands()
			.find((c) => c.addedInVersion !== undefined);
		assert.ok(added?.addedInVersion, "a cluster-api command has the field");
		assert.strictEqual(
			addedInLine(clusterApiCatalog, added.addedInVersion),
			`Available from Camunda ${added.addedInVersion}`,
		);
	});

	test("hub says Available from Camunda (its versions are Camunda versions)", () => {
		const added = hubApiCatalog
			.commands()
			.find((c) => c.addedInVersion !== undefined);
		assert.ok(added?.addedInVersion, "a hub command has the field");
		assert.strictEqual(
			addedInLine(hubApiCatalog, added.addedInVersion),
			`Available from Camunda ${added.addedInVersion}`,
		);
	});

	test("an extension with a spec title names its API", () => {
		assert.strictEqual(
			addedInLine(extensionCatalog(extension("Payments API")), "2.3"),
			"Available from Payments API 2.3",
		);
	});

	test("an extension without a spec title uses a neutral wording", () => {
		assert.strictEqual(
			addedInLine(extensionCatalog(extension()), "2.3"),
			"Added in version 2.3",
		);
	});
});
