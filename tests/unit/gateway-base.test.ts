/**
 * The gateway base path is normalised once, case-insensitively, so a
 * refreshed cluster-scoped operation and the SDK operations agree on the
 * root whether the base ends in `/v2`, `/V2`, `/v2/` or nothing.
 */

import assert from "node:assert";
import { before, describe, test } from "node:test";
import {
	createClientFromConfig,
	gatewayRoot,
	loadClusterSdk,
	restBase,
} from "../../src/core/index.ts";
import { catalogOperationRequest } from "../../src/services/operations.ts";
import type { ApiSpecOperation } from "../../src/utils/index.ts";

const clusterSpec: ApiSpecOperation = {
	operationId: "getClusterThing",
	path: "/cluster/v2/things",
	method: "GET",
	eventuallyConsistent: false,
	hasRequestBody: false,
	queryParams: [],
	optionalTenantIdInBody: false,
	optionalTenantIdsInBody: false,
	requestBodyContentTypes: [],
};

const bases = [
	"http://gw.example/api/v2",
	"http://gw.example/api/V2",
	"http://gw.example/api/v2/",
	"http://gw.example/api/V2//",
	"http://gw.example/api",
	"http://gw.example/api/",
];

describe("gateway base normalisation", () => {
	// core/client.ts does not import the SDK itself (#1651).
	before(() => loadClusterSdk());

	for (const base of bases) {
		test(`gatewayRoot(${base})`, () => {
			assert.strictEqual(gatewayRoot(base), "http://gw.example/api");
		});

		test(`restBase(${base}) appends /v2 only when missing`, () => {
			assert.match(restBase(base), /^http:\/\/gw\.example\/api\/v2$/i);
		});

		test(`refreshed cluster-scoped operation on ${base}`, () => {
			const { url } = catalogOperationRequest(clusterSpec, {}, base);
			assert.strictEqual(url, "http://gw.example/api/cluster/v2/things");
		});

		test(`preview and send agree with the pinned SDK on ${base}`, () => {
			const client = createClientFromConfig({ baseUrl: base }, { env: {} });
			const sent = client.getConfig().restAddress;
			assert.strictEqual(sent, restBase(base));
			assert.strictEqual(
				catalogOperationRequest(clusterSpec, {}, sent).url,
				catalogOperationRequest(clusterSpec, {}, base).url,
			);
		});
	}
});
