/**
 * The request builder decides multipart with the same predicate as the
 * API catalogue (`isMultipartBody`), so a command's flags and its request agree.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { catalogOperationRequest } from "../../src/services/operations.ts";
import type { ApiSpecOperation } from "../../src/utils/index.ts";

function spec(types: string[]): ApiSpecOperation {
	return {
		operationId: "postThing",
		path: "/things",
		method: "POST",
		eventuallyConsistent: false,
		hasRequestBody: true,
		queryParams: [],
		optionalTenantIdInBody: false,
		optionalTenantIdsInBody: false,
		requestBodyContentTypes: types,
	};
}

describe("catalogOperationRequest body type", () => {
	for (const types of [
		["multipart/form-data", "application/json"],
		["multipart/form-data", "*/*"],
	]) {
		test(`sends JSON for ${types.join(", ")}`, () => {
			const { body } = catalogOperationRequest(
				spec(types),
				{ a: "1" },
				"http://h/v2",
			);
			assert.ok(!(body instanceof FormData));
			assert.deepStrictEqual(JSON.parse(JSON.stringify(body)), { a: "1" });
		});
	}
	for (const types of [
		["multipart/form-data"],
		["Multipart/Form-Data"],
		// A vendor JSON type does not accept the application/json sent.
		["multipart/form-data", "application/vnd.x+json"],
	]) {
		test(`sends FormData for ${types.join(", ")}`, () => {
			const { body } = catalogOperationRequest(
				spec(types),
				{ a: "1" },
				"http://h/v2",
			);
			assert.ok(body instanceof FormData);
		});
	}
});
