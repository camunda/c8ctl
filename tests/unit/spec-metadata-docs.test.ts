/**
 * Inline request bodies: the schema read for body field flags is the one
 * requests are sent with.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	inlineRequestBodySchemas,
	withSpecMetadataDocs,
} from "../../src/utils/command-local/spec-metadata-docs.ts";

function specWith(content: Record<string, unknown>): unknown {
	return {
		paths: { "/x": { post: { operationId: "op", requestBody: { content } } } },
	};
}

describe("inlineRequestBodySchemas", () => {
	test("prefers application/json over a vendor JSON type listed first", () => {
		const json = { type: "object", properties: { real: {} } };
		const bodies = inlineRequestBodySchemas(
			specWith({
				"application/vnd.widgets+json": { schema: { type: "object" } },
				"application/json": { schema: json },
			}),
		);
		assert.strictEqual(bodies.get("op"), json);
	});

	test("keys an operation with an empty operationId as method_path", () => {
		const json = { type: "object" };
		const bodies = inlineRequestBodySchemas({
			paths: {
				"/x": {
					post: {
						operationId: "",
						requestBody: { content: { "application/json": { schema: json } } },
					},
				},
			},
		});
		assert.strictEqual(bodies.get("post_/x"), json);
		assert.strictEqual(bodies.has(""), false);
	});

	test("matches application/json with parameters", () => {
		const json = { type: "object" };
		const bodies = inlineRequestBodySchemas(
			specWith({
				"application/problem+json": { schema: { type: "string" } },
				"application/json; charset=utf-8": { schema: json },
			}),
		);
		assert.strictEqual(bodies.get("op"), json);
	});

	test("prefers exact application/json over a parameterized variant listed first", () => {
		const json = { type: "object", properties: { real: {} } };
		const bodies = inlineRequestBodySchemas(
			specWith({
				"application/json; charset=utf-8": { schema: { type: "object" } },
				"application/json": { schema: json },
			}),
		);
		assert.strictEqual(bodies.get("op"), json);
	});

	test("falls back to a vendor JSON type when there is no application/json", () => {
		const vendor = { type: "object" };
		const bodies = inlineRequestBodySchemas(
			specWith({
				"text/plain": { schema: { type: "string" } },
				"application/vnd.widgets+json": { schema: vendor },
			}),
		);
		assert.strictEqual(bodies.get("op"), vendor);
	});

	test("prefers application/* over a vendor JSON type listed first", () => {
		const wildcard = { type: "object", properties: { real: {} } };
		const bodies = inlineRequestBodySchemas(
			specWith({
				"application/vnd.widgets+json": { schema: { type: "object" } },
				"application/*": { schema: wildcard },
			}),
		);
		assert.strictEqual(bodies.get("op"), wildcard);
	});

	test("reads a */*-only body", () => {
		const wildcard = { type: "object" };
		const bodies = inlineRequestBodySchemas(
			specWith({ "*/*": { schema: wildcard } }),
		);
		assert.strictEqual(bodies.get("op"), wildcard);
	});

	test("prefers application/* over */*", () => {
		const app = { type: "object" };
		const bodies = inlineRequestBodySchemas(
			specWith({
				"*/*": { schema: { type: "string" } },
				"application/*": { schema: app },
			}),
		);
		assert.strictEqual(bodies.get("op"), app);
	});

	test("keys an operation without an operationId as the bundler does", () => {
		const json = { type: "object" };
		const bodies = inlineRequestBodySchemas({
			paths: {
				"/y/{id}": {
					parameters: [],
					put: {
						requestBody: { content: { "application/json": { schema: json } } },
					},
				},
			},
		});
		assert.strictEqual(bodies.get("put_/y/{id}"), json);
		assert.strictEqual(bodies.size, 1);
	});
});

describe("withSpecMetadataDocs", () => {
	test("uses the inline application/json body over a referenced vendor body", () => {
		const spec = {
			paths: {
				"/x": {
					post: {
						operationId: "op",
						requestBody: {
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: { real: { type: "string" } },
									},
								},
								"application/vnd.widgets+json": {
									schema: { $ref: "#/components/schemas/Vendor" },
								},
							},
						},
					},
				},
			},
			components: {
				schemas: {
					Vendor: { type: "object", properties: { other: { type: "string" } } },
				},
			},
		};
		const [op] = withSpecMetadataDocs(
			[
				{
					operationId: "op",
					path: "/x",
					method: "POST",
					eventuallyConsistent: false,
					hasRequestBody: true,
					queryParams: [],
					optionalTenantIdInBody: false,
					optionalTenantIdsInBody: false,
					requestBodyContentTypes: [
						"application/json",
						"application/vnd.widgets+json",
					],
					requestBodySchemaRef: "Vendor",
				},
			],
			spec.components.schemas,
			spec,
		);
		const names = (op.requestBodyFields ?? []).map((f) => f.name);
		assert.deepStrictEqual(names, ["real"]);
	});
});
