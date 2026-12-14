/**
 * Progressive operation help (#1192): the operation details a generated
 * command carries (parameter docs, body field flags, response field tree),
 * read from an extension's OpenAPI document, and `--fields` dotted paths.
 */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Logger } from "../../src/core/logger.ts";
import { c8ctl } from "../../src/core/runtime.ts";
import { specOperations } from "../../src/services/extension-spec.ts";
import { createApiCatalog } from "../../src/utils/index.ts";

const SPEC = {
	openapi: "3.0.3",
	info: { title: "Things", version: "1" },
	paths: {
		"/things/search": {
			post: {
				operationId: "searchThings",
				parameters: [
					{
						name: "mode",
						in: "query",
						description: "How to search",
						schema: { type: "string", example: "fast" },
					},
				],
				requestBody: {
					content: {
						"application/json": {
							schema: { $ref: "#/components/schemas/ThingQuery" },
						},
					},
				},
				responses: {
					"200": {
						description: "ok",
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/ThingResult" },
							},
						},
					},
				},
			},
		},
		"/things/{thingKey}": {
			get: {
				operationId: "getThing",
				parameters: [
					{
						name: "thingKey",
						in: "path",
						required: true,
						description: "The key of the thing",
						example: "2251799813685249",
						schema: { type: "string" },
					},
				],
				responses: {
					"200": {
						description: "ok",
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/Thing" },
							},
						},
					},
				},
			},
		},
	},
	components: {
		schemas: {
			ThingQuery: {
				type: "object",
				required: ["filter"],
				properties: {
					filter: {
						type: "object",
						description: "The filter",
						properties: { state: { type: "string" } },
					},
					page: {
						type: "object",
						properties: { limit: { type: "integer" } },
					},
					limit: { type: "integer" },
					help: { type: "boolean" },
				},
			},
			ThingResult: {
				type: "object",
				properties: {
					items: {
						type: "array",
						items: { $ref: "#/components/schemas/Thing" },
					},
					page: { type: "object", properties: { total: { type: "integer" } } },
				},
			},
			Thing: {
				allOf: [
					{
						type: "object",
						required: ["thingKey"],
						properties: { thingKey: { type: "string" } },
					},
					{
						type: "object",
						properties: {
							// A recursive schema: the tree stops where it repeats.
							parent: { $ref: "#/components/schemas/Thing" },
						},
					},
				],
			},
		},
	},
};

async function catalog() {
	return createApiCatalog({
		namespace: "things",
		operations: await specOperations(SPEC),
	});
}

describe("operation details from an OpenAPI document", () => {
	test("parameters carry description, type and example", async () => {
		const c = await catalog();
		const get = c.find(["thing", "get"]) ?? c.find(["things", "get"]);
		assert.ok(get, JSON.stringify(c.commands().map((x) => x.command)));
		assert.deepStrictEqual(get.command.params, [
			{
				name: "thingKey",
				in: "path",
				required: true,
				type: "string",
				description: "The key of the thing",
				example: "2251799813685249",
			},
		]);
		const search = c.commands().find((x) => x.operationId === "searchThings");
		assert.strictEqual(search?.params[0]?.example, "fast");
	});

	test("top-level body fields become flags; reserved names get body-", async () => {
		const search = (await catalog())
			.commands()
			.find((x) => x.operationId === "searchThings");
		assert.ok(search);
		assert.deepStrictEqual(
			search.bodyFlags.map((f) => [
				f.field,
				f.flag,
				f.type,
				f.json,
				f.required,
			]),
			[
				["filter", "filter", "object", true, true],
				["page", "page", "object", true, false],
				["limit", "limit", "integer", false, false],
				["help", "body-help", "boolean", false, false],
			],
		);
		assert.strictEqual(search.bodyFlags[0]?.description, "The filter");
	});

	test("the response field tree is nested and finite on recursion", async () => {
		const search = (await catalog())
			.commands()
			.find((x) => x.operationId === "searchThings");
		assert.strictEqual(search?.response?.type, "object");
		const items = search?.response?.fields?.find((f) => f.name === "items");
		assert.strictEqual(items?.type, "array<object>");
		const thingKey = items?.fields?.find((f) => f.name === "thingKey");
		assert.deepStrictEqual(thingKey, {
			name: "thingKey",
			type: "string",
			required: true,
		});
		const parent = items?.fields?.find((f) => f.name === "parent");
		assert.ok(parent);
		assert.strictEqual(parent.fields, undefined);
	});

	test("SDK metadata without schemas yields no body flags or response", () => {
		const c = createApiCatalog({
			namespace: "x",
			operations: [
				{
					operationId: "op",
					path: "/op",
					method: "post",
					eventuallyConsistent: false,
					hasRequestBody: true,
					queryParams: [],
					optionalTenantIdInBody: false,
					optionalTenantIdsInBody: false,
					requestBodyContentTypes: ["application/json"],
					cli: {
						resource: "op",
						verb: "run",
						command: ["op", "run"],
						aliases: [],
						audience: "public",
						positional: [],
					},
				},
			],
		});
		const [cmd] = c.commands();
		assert.deepStrictEqual(cmd?.bodyFlags, []);
		assert.deepStrictEqual(cmd?.params, []);
		assert.strictEqual(cmd?.response, undefined);
	});
});

describe("--fields dotted paths", () => {
	let out: string[] = [];
	const original = console.log;
	beforeEach(() => {
		out = [];
		console.log = (...args: unknown[]) => {
			out.push(args.map(String).join(" "));
		};
		c8ctl.outputMode = "json";
	});
	afterEach(() => {
		console.log = original;
		c8ctl.fields = undefined;
	});

	const response = {
		items: [
			{ processInstanceKey: "1", state: "ACTIVE", nested: { a: 1, b: 2 } },
			{ processInstanceKey: "2", state: "DONE", nested: { a: 3, b: 4 } },
		],
		page: { totalItems: 2 },
	};

	test("items.<field> trims each item and keeps other top-level fields", () => {
		c8ctl.fields = ["items.processInstanceKey"];
		new Logger().json(response);
		assert.deepStrictEqual(JSON.parse(out.join("")), {
			items: [{ processInstanceKey: "1" }, { processInstanceKey: "2" }],
			page: { totalItems: 2 },
		});
	});

	test("dotted paths keep nesting", () => {
		c8ctl.fields = ["items.nested.a", "page"];
		new Logger().json(response);
		assert.deepStrictEqual(JSON.parse(out.join("")), {
			items: [{ nested: { a: 1 } }, { nested: { a: 3 } }],
			page: { totalItems: 2 },
		});
	});

	test("response --fields leave a dry-run preview whole", () => {
		c8ctl.fields = ["items.processInstanceKey"];
		new Logger().json({ dryRun: true, body: {} }, { fields: "preview" });
		assert.deepStrictEqual(JSON.parse(out.join("")), {
			dryRun: true,
			body: {},
		});
	});

	test("--fields naming preview fields still select from a preview", () => {
		c8ctl.fields = ["method", "body.filter"];
		new Logger().json(
			{ dryRun: true, method: "POST", body: { filter: {}, page: {} } },
			{ fields: "preview" },
		);
		assert.deepStrictEqual(JSON.parse(out.join("")), {
			method: "POST",
			body: { filter: {} },
		});
	});
});
