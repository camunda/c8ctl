/**
 * A `.` or `..` path parameter would be removed by URL normalisation and
 * send the request to another endpoint than the one previewed: every
 * generated service refuses it as `invalid-input` before sending anything.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { C8ctlError } from "../../src/core/index.ts";
import {
	callHubOperation,
	callHubOperationByName,
	callHubOperationRequest,
} from "../../src/services/hub-operations.ts";
import {
	callOperation,
	callOperationByName,
	callOperationRequest,
	callPagedOperation,
	catalogOperationRequest,
} from "../../src/services/operations.ts";
import type { ApiSpecOperation } from "../../src/utils/index.ts";

const server = { restAddress: "http://localhost:8080/v2" };

function refusedFor(field: string) {
	return (error: unknown) =>
		error instanceof C8ctlError &&
		error.code === "invalid-input" &&
		error.field === field;
}

/** A fetch and a client that fail the test if anything is sent. */
let sent = 0;
const ctx = {
	fetch: async () => {
		sent++;
		throw new Error("request sent");
	},
};
// biome-ignore lint/plugin: a stand-in client that fails the test when used
const hubClient: never = new Proxy(
	{},
	{
		get() {
			sent++;
			throw new Error("Hub client used");
		},
	},
) as never;

const refreshedSpec: ApiSpecOperation = {
	operationId: "getThing",
	path: "/things/{thingKey}",
	method: "GET",
	eventuallyConsistent: false,
	hasRequestBody: false,
	queryParams: [],
	optionalTenantIdInBody: false,
	optionalTenantIdsInBody: false,
	requestBodyContentTypes: [],
};

describe("dot-segment path parameters", () => {
	for (const value of ["%2e%2e", "%2E", ".%2e"]) {
		test(`refreshed-catalogue request keeps literal '${value}' encoded`, () => {
			const request = catalogOperationRequest(
				refreshedSpec,
				{ thingKey: value },
				server.restAddress,
			);
			assert.ok(
				String(request.url).endsWith(`/things/${encodeURIComponent(value)}`),
				String(request.url),
			);
		});

		test(`Hub refreshed preview keeps literal '${value}' encoded`, () => {
			const preview = callHubOperationRequest(
				{
					operation: refreshedSpec.operationId,
					input: { thingKey: value },
					spec: refreshedSpec,
				},
				"http://localhost:8080",
			);
			assert.ok(
				JSON.stringify(preview).includes(encodeURIComponent(value)),
				JSON.stringify(preview),
			);
		});
	}

	for (const value of [".", ".."]) {
		test(`cluster preview refuses '${value}'`, () => {
			assert.throws(
				() =>
					callOperationRequest(
						{
							operation: "unassignGroupFromTenant",
							input: { tenantId: value, groupId: "g" },
						},
						undefined,
						server,
					),
				refusedFor("tenantId"),
			);
		});

		test(`callOperationByName refuses '${value}'`, async () => {
			await assert.rejects(
				callOperationByName(
					{
						// Refused before the target is resolved.
						target: { profile: "unused" },
						operation: "getProcessInstance",
						input: { processInstanceKey: value },
					},
					ctx,
				),
				refusedFor("processInstanceKey"),
			);
		});

		test(`callOperation refuses '${value}'`, async () => {
			await assert.rejects(
				callOperation(
					{
						target: { profile: "unused" },
						operation: "getProcessInstance",
						// biome-ignore lint/plugin: deliberately invalid input the types reject
						input: { processInstanceKey: value } as never,
					},
					ctx,
				),
				refusedFor("processInstanceKey"),
			);
		});

		test(`callPagedOperation refuses '${value}'`, async () => {
			await assert.rejects(
				callPagedOperation(
					{
						target: { profile: "unused" },
						operation: "searchUsersForGroup",
						// biome-ignore lint/plugin: deliberately invalid input the types reject
						input: { groupId: value } as never,
					},
					ctx,
				),
				refusedFor("groupId"),
			);
		});

		test(`refreshed-catalogue request refuses '${value}'`, () => {
			assert.throws(
				() =>
					catalogOperationRequest(
						refreshedSpec,
						{ thingKey: value },
						server.restAddress,
					),
				refusedFor("thingKey"),
			);
		});

		test(`Hub preview refuses '${value}'`, () => {
			assert.throws(
				() =>
					callHubOperationRequest(
						{
							operation: "removeClusterRegistration",
							input: { clusterId: value },
						},
						"http://localhost:8080",
					),
				refusedFor("clusterId"),
			);
		});

		test(`Hub refreshed preview refuses '${value}'`, () => {
			assert.throws(
				() =>
					callHubOperationRequest(
						{
							operation: refreshedSpec.operationId,
							input: { thingKey: value },
							spec: refreshedSpec,
						},
						"http://localhost:8080",
					),
				refusedFor("thingKey"),
			);
		});

		test(`callHubOperation refuses '${value}'`, async () => {
			await assert.rejects(
				callHubOperation(
					{
						operation: "removeClusterRegistration",
						// biome-ignore lint/plugin: deliberately invalid input the types reject
						input: { clusterId: value } as never,
						client: hubClient,
					},
					ctx,
				),
				refusedFor("clusterId"),
			);
		});

		test(`callHubOperationByName refuses '${value}'`, async () => {
			await assert.rejects(
				callHubOperationByName(
					{
						operation: "removeClusterRegistration",
						input: { clusterId: value },
						client: hubClient,
					},
					ctx,
				),
				refusedFor("clusterId"),
			);
		});

		test(`callHubOperationByName (refreshed) refuses '${value}'`, async () => {
			await assert.rejects(
				callHubOperationByName(
					{
						operation: refreshedSpec.operationId,
						input: { thingKey: value },
						spec: refreshedSpec,
						client: hubClient,
					},
					ctx,
				),
				refusedFor("thingKey"),
			);
		});
	}

	test("a value whose conversion throws is invalid-input", () => {
		assert.throws(
			() =>
				callOperationRequest(
					{
						operation: "getProcessInstance",
						input: { processInstanceKey: { toString: 0 } },
					},
					undefined,
					server,
				),
			refusedFor("processInstanceKey"),
		);
	});

	test("nothing was sent", () => {
		assert.strictEqual(sent, 0);
	});

	test("a dotted value that is not a dot segment is allowed", () => {
		const preview = callOperationRequest(
			{
				operation: "unassignGroupFromTenant",
				input: { tenantId: "a..b", groupId: "g" },
			},
			undefined,
			server,
		);
		assert.match(preview.url, /tenants\/a\.\.b\/groups\/g$/);
	});
});
