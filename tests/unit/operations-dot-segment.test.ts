/**
 * A `.` or `..` path parameter would be removed by URL normalisation and
 * send the request to another endpoint than the one previewed (#1037):
 * the generated services refuse it as `invalid-input`.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { C8ctlError } from "../../src/core/index.ts";
import {
	callOperationByName,
	callOperationRequest,
} from "../../src/services/operations.ts";

const server = { restAddress: "http://localhost:8080/v2" };

describe("dot-segment path parameters", () => {
	for (const value of [".", ".."]) {
		test(`dry-run preview refuses '${value}'`, () => {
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
				(error) =>
					error instanceof C8ctlError &&
					error.code === "invalid-input" &&
					error.field === "tenantId",
			);
		});

		test(`call refuses '${value}' before sending`, async () => {
			await assert.rejects(
				callOperationByName({
					// Refused before the target is resolved.
					target: { profile: "unused" },
					operation: "getProcessInstance",
					input: { processInstanceKey: value },
				}),
				(error) =>
					error instanceof C8ctlError &&
					error.code === "invalid-input" &&
					error.field === "processInstanceKey",
			);
		});
	}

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
