/**
 * A `.` or `..` path parameter would be removed by URL normalisation and
 * send the request to another endpoint than the one named and previewed.
 * The classic commands (client calls and their `--dry-run` preview) and
 * extension operations refuse it as `invalid-input` before sending anything
 * (https://github.com/camunda/c8ctl/issues/1077).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { GroupId, TenantId } from "@camunda8/orchestration-cluster-api";
import {
	C8ctlError,
	clientCall,
	invokeClientCall,
	sendClientCall,
} from "../../src/core/index.ts";
import { previewRequest } from "../../src/framework/index.ts";
import {
	extensionOperationRequest,
	type InstalledExtension,
} from "../../src/services/extensions.ts";

function refusedFor(field: string) {
	return (error: unknown) =>
		error instanceof C8ctlError &&
		error.code === "invalid-input" &&
		error.field === field;
}

let sent = 0;
// biome-ignore lint/plugin: a stand-in client that fails the test when used
const client: never = new Proxy(
	{},
	{
		get() {
			sent++;
			throw new Error("client used");
		},
	},
) as never;

const extension: InstalledExtension = {
	manifest: {
		name: "qadot",
		source: "url",
		spec: "http://127.0.0.1:1/spec.json",
		baseUrl: "http://127.0.0.1:1",
		baseUrlFromSpec: false,
		sha256: "0",
		fetchedAt: new Date(0).toISOString(),
	},
	operations: [
		{
			operationId: "getThing",
			path: "/things/{thingKey}",
			method: "GET",
			eventuallyConsistent: false,
			hasRequestBody: false,
			queryParams: [],
			optionalTenantIdInBody: false,
			optionalTenantIdsInBody: false,
			requestBodyContentTypes: [],
		},
	],
};

describe("dot-segment path parameters in classic commands and extensions", () => {
	for (const value of [".", ".."]) {
		test(`a client call refuses '${value}'`, async () => {
			const call = clientCall("unassignGroupFromTenant", {
				tenantId: TenantId.assumeExists(value),
				groupId: GroupId.assumeExists("g"),
			});
			assert.throws(
				() => invokeClientCall(client, call),
				refusedFor("tenantId"),
			);
			await assert.rejects(
				sendClientCall(client, call, {}),
				refusedFor("tenantId"),
			);
			assert.throws(
				() =>
					invokeClientCall(
						client,
						clientCall("getGroup", { groupId: GroupId.assumeExists(value) }),
					),
				refusedFor("groupId"),
			);
		});

		test(`a --dry-run preview refuses '${value}'`, () => {
			assert.throws(
				() =>
					previewRequest(
						clientCall("unassignGroupFromTenant", {
							tenantId: TenantId.assumeExists(value),
							groupId: GroupId.assumeExists("g"),
						}),
					),
				refusedFor("tenantId"),
			);
			assert.throws(
				() =>
					previewRequest({
						operation: "deleteGroup",
						pathParams: { groupId: value },
					}),
				refusedFor("groupId"),
			);
		});
	}

	for (const value of [".", ".."]) {
		test(`an extension operation refuses '${value}'`, () => {
			assert.throws(
				() =>
					extensionOperationRequest({
						extension,
						operation: "getThing",
						input: { thingKey: value },
					}),
				refusedFor("thingKey"),
			);
		});
	}

	test("ordinary values still pass", () => {
		const preview = previewRequest(
			clientCall("unassignGroupFromTenant", {
				tenantId: TenantId.assumeExists("t..1"),
				groupId: GroupId.assumeExists("g"),
			}),
		);
		assert.match(preview.url, /\/tenants\/t\.\.1\/groups\/g$/);
		const request = extensionOperationRequest({
			extension,
			operation: "getThing",
			input: { thingKey: "..x" },
		});
		assert.match(JSON.stringify(request), /\/things\/\.\.x/);
		// Extensions percent-encode the value, so encoded dots are literal IDs.
		for (const [value, encoded] of [
			["%2e%2e", "%252e%252e"],
			["%2E", "%252E"],
			[".%2e", ".%252e"],
		]) {
			const literal = extensionOperationRequest({
				extension,
				operation: "getThing",
				input: { thingKey: value },
			});
			assert.ok(JSON.stringify(literal).includes(`/things/${encoded}`));
		}
		assert.strictEqual(sent, 0);
	});
});
