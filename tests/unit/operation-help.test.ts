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
import { createApiCatalog, isMultipartBody } from "../../src/utils/index.ts";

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

/** One `POST /x` operation whose JSON body is `schema`, as an OpenAPI 3.0 document. */
function bodySpec(
	schema: unknown,
	options: {
		contentTypes?: readonly string[];
		positional?: readonly string[];
		schemas?: Record<string, unknown>;
	} = {},
) {
	const types = options.contentTypes ?? ["application/json"];
	return {
		openapi: "3.0.3",
		info: { title: "X", version: "1" },
		paths: {
			"/x": {
				post: {
					operationId: "createX",
					"x-cli": {
						command: ["x", "create"],
						...(options.positional && { positional: options.positional }),
					},
					requestBody: {
						content: Object.fromEntries(types.map((t) => [t, { schema }])),
					},
					responses: { "200": { description: "ok" } },
				},
			},
		},
		components: { schemas: options.schemas ?? {} },
	};
}

async function bodyFlagsOf(spec: Record<string, unknown>) {
	const c = createApiCatalog({
		namespace: "x",
		operations: await specOperations(spec),
	});
	const cmd = c.commands().find((x) => x.operationId === "createX");
	assert.ok(cmd, "createX is a command");
	return cmd;
}

describe("request-body flags of composed schemas and edge cases", () => {
	const cases: {
		name: string;
		spec: Record<string, unknown>;
		flags: [field: string, type: string, json: boolean, required: boolean][];
		multipart?: boolean;
	}[] = [
		{
			name: "allOf of objects merges fields and their required names",
			spec: bodySpec(
				{
					allOf: [
						{ $ref: "#/components/schemas/Base" },
						{
							type: "object",
							required: ["size"],
							properties: { size: { type: "integer" } },
						},
					],
				},
				{
					schemas: {
						Base: {
							type: "object",
							required: ["name"],
							properties: { name: { type: "string" } },
						},
					},
				},
			),
			flags: [
				["name", "string", false, true],
				["size", "integer", false, true],
			],
		},
		{
			name: "oneOf variants contribute fields, none required",
			spec: bodySpec({
				oneOf: [
					{
						type: "object",
						required: ["a"],
						properties: { a: { type: "string" } },
					},
					{
						type: "object",
						required: ["b"],
						properties: { b: { type: "integer" } },
					},
				],
			}),
			flags: [
				["a", "string", false, false],
				["b", "integer", false, false],
			],
		},
		{
			name: "an allOf wrapper with an annotation keeps the wrapped scalar type",
			spec: bodySpec(
				{
					type: "object",
					properties: {
						key: {
							allOf: [
								{ $ref: "#/components/schemas/Key" },
								{ description: "The key" },
							],
						},
					},
				},
				{ schemas: { Key: { type: "string" } } },
			),
			flags: [["key", "string", false, false]],
		},
		{
			name: "a nullable oneOf (variant and type null) has the variant's type",
			spec: bodySpec({
				type: "object",
				properties: {
					count: { oneOf: [{ type: "integer" }, { type: "null" }] },
				},
			}),
			flags: [["count", "integer", false, false]],
		},
		{
			name: "a oneOf of different scalars is a union flag",
			spec: bodySpec({
				type: "object",
				properties: {
					value: { oneOf: [{ type: "string" }, { type: "integer" }] },
				},
			}),
			flags: [["value", "union", true, false]],
		},
		{
			name: "a body field bound to a positional gets no flag",
			spec: bodySpec(
				{
					type: "object",
					required: ["name"],
					properties: { name: { type: "string" }, size: { type: "integer" } },
				},
				{ positional: ["name"] },
			),
			flags: [["size", "integer", false, false]],
		},
		{
			name: "a wildcard media range (*/*) is a JSON body",
			spec: bodySpec(
				{ type: "object", properties: { name: { type: "string" } } },
				{ contentTypes: ["*/*"] },
			),
			flags: [["name", "string", false, false]],
			multipart: false,
		},
		{
			name: "application/* beside multipart is sent as JSON, so it keeps flags",
			spec: bodySpec(
				{ type: "object", properties: { name: { type: "string" } } },
				{ contentTypes: ["application/*", "multipart/form-data"] },
			),
			flags: [["name", "string", false, false]],
			multipart: false,
		},
	];
	for (const c of cases) {
		test(c.name, async () => {
			const cmd = await bodyFlagsOf(c.spec);
			assert.deepStrictEqual(
				cmd.bodyFlags.map((f) => [f.field, f.type, f.json, f.required]),
				c.flags,
			);
			if (c.multipart !== undefined) {
				assert.strictEqual(cmd.multipart, c.multipart);
			}
		});
	}

	const multipartCases: [types: string[], multipart: boolean][] = [
		[["multipart/form-data"], true],
		[["Multipart/Form-Data; boundary=x"], true],
		[["multipart/form-data", "application/json"], false],
		[["multipart/form-data", "application/vnd.x+json"], true],
		[["multipart/form-data", "application/*"], false],
		[["multipart/form-data", "*/*"], false],
		[["application/json"], false],
		[["*/*"], false],
	];
	for (const [types, multipart] of multipartCases) {
		test(`${types.join(", ")} is ${multipart ? "" : "not "}multipart`, () => {
			assert.strictEqual(isMultipartBody(types), multipart);
		});
	}
});

describe("nullable request-body flags", () => {
	const cases: [name: string, schema: unknown, nullable: boolean][] = [
		["nullable: true", { type: "integer", nullable: true }, true],
		["3.1 type with null", { type: ["string", "null"] }, true],
		[
			"oneOf with a null variant",
			{ oneOf: [{ type: "integer" }, { type: "null" }] },
			true,
		],
		[
			"anyOf with a nested nullable variant",
			{
				anyOf: [
					{ type: "integer" },
					{ anyOf: [{ type: "boolean" }, { type: "null" }] },
				],
			},
			true,
		],
		[
			"allOf with a nullable member",
			{ allOf: [{ type: "integer", nullable: true }, { description: "d" }] },
			true,
		],
		[
			"allOf with a non-nullable member",
			{ allOf: [{ type: "integer", nullable: true }, { type: "integer" }] },
			false,
		],
		["plain scalar", { type: "integer" }, false],
		["unconstrained schema", {}, true],
		["annotation-only schema", { description: "anything" }, true],
		["3.1 enum listing null", { enum: [null, "x"] }, true],
		["enum without null", { enum: ["x", "y"] }, false],
		["typed enum listing null", { type: "string", enum: [null, "x"] }, false],
		["3.1 const null", { const: null }, true],
		["const non-null", { const: "x" }, false],
		[
			"oneOf with a const null variant",
			{ oneOf: [{ type: "integer" }, { const: null }] },
			true,
		],
		["object without type", { properties: { a: { type: "string" } } }, false],
		[
			"null type narrowed by an enum without null",
			{ type: ["string", "null"], enum: ["a"] },
			false,
		],
		[
			"nullable type narrowed by an enum without null",
			{ type: "string", nullable: true, enum: ["a"] },
			false,
		],
		[
			"nullable type narrowed by a non-null const",
			{ type: "integer", nullable: true, const: 1 },
			false,
		],
		[
			"nullable type with an enum listing null",
			{ type: "string", nullable: true, enum: ["a", null] },
			true,
		],
		[
			"nullable type narrowed by a const",
			{ type: ["integer", "null"], const: 1 },
			false,
		],
		[
			"allOf with an enum member listing null",
			{ allOf: [{ type: "integer", nullable: true }, { enum: [1, null] }] },
			true,
		],
		[
			"allOf with an enum member without null",
			{ allOf: [{ type: "integer", nullable: true }, { enum: [1] }] },
			false,
		],
		["allOf of annotations only", { allOf: [{ description: "d" }] }, true],
		[
			"nullable oneOf under a non-nullable allOf",
			{
				oneOf: [{ type: "integer" }, { type: "null" }],
				allOf: [{ type: "integer" }],
			},
			false,
		],
		[
			"oneOf without null",
			{ oneOf: [{ type: "string" }, { type: "integer" }] },
			false,
		],
	];
	for (const [name, schema, nullable] of cases) {
		test(name, async () => {
			const cmd = await bodyFlagsOf(
				bodySpec({ type: "object", properties: { v: schema } }),
			);
			const flag = cmd.bodyFlags.find((f) => f.field === "v");
			assert.ok(flag, "v is a flag");
			assert.strictEqual(flag.nullable === true, nullable);
		});
	}

	// Each schema references its predecessor twice: without memoising
	// completed results the walk takes 2^n calls.
	const chain = (n: number, base: unknown): Record<string, unknown> => {
		const schemas: Record<string, unknown> = { S0: base };
		for (let i = 1; i <= n; i++) {
			const prev = { $ref: `#/components/schemas/S${i - 1}` };
			schemas[`S${i}`] = { anyOf: [prev, prev] };
		}
		return schemas;
	};
	for (const [base, nullable] of [
		[{ type: "integer" }, false],
		[{ type: "integer", nullable: true }, true],
	] as const) {
		test(`shared $ref branches are walked once (nullable: ${nullable})`, async () => {
			const started = Date.now();
			const cmd = await bodyFlagsOf(
				bodySpec(
					{
						type: "object",
						properties: { v: { $ref: "#/components/schemas/S40" } },
					},
					{ schemas: chain(40, base) },
				),
			);
			const flag = cmd.bodyFlags.find((f) => f.field === "v");
			assert.ok(flag, "v is a flag");
			assert.strictEqual(flag.nullable === true, nullable);
			assert.ok(Date.now() - started < 5000, "finishes quickly");
		});
	}
	for (const [name, schemas, nullable] of [
		[
			"a $ref to a nullable schema",
			{ N: { type: "integer", nullable: true } },
			true,
		],
		["a $ref to a 3.1 null type", { N: { type: ["integer", "null"] } }, true],
		[
			"a self-referencing schema with a null variant",
			{ N: { anyOf: [{ $ref: "#/components/schemas/N" }, { type: "null" }] } },
			true,
		],
		[
			"a self-referencing schema without null",
			{
				N: {
					oneOf: [{ $ref: "#/components/schemas/N" }, { type: "integer" }],
				},
			},
			false,
		],
		[
			"a schema that only references itself",
			{ N: { allOf: [{ $ref: "#/components/schemas/N" }] } },
			false,
		],
	] as const) {
		test(name, async () => {
			const cmd = await bodyFlagsOf(
				bodySpec(
					{
						type: "object",
						properties: { v: { $ref: "#/components/schemas/N" } },
					},
					{ schemas },
				),
			);
			const flag = cmd.bodyFlags.find((f) => f.field === "v");
			assert.ok(flag, "v is a flag");
			assert.strictEqual(flag.nullable === true, nullable);
		});
	}
	test("a cycle reached first does not hide a later null variant", async () => {
		// A -> anyOf [B, null]; B -> anyOf [A, integer]. B is nullable
		// through A, even though walking A cuts B's reference back to A.
		const cmd = await bodyFlagsOf(
			bodySpec(
				{
					type: "object",
					properties: {
						a: { $ref: "#/components/schemas/A" },
						b: { $ref: "#/components/schemas/B" },
					},
				},
				{
					schemas: {
						A: {
							anyOf: [{ $ref: "#/components/schemas/B" }, { type: "null" }],
						},
						B: {
							anyOf: [{ $ref: "#/components/schemas/A" }, { type: "integer" }],
						},
					},
				},
			),
		);
		for (const field of ["a", "b"]) {
			const flag = cmd.bodyFlags.find((f) => f.field === field);
			assert.ok(flag, `${field} is a flag`);
			assert.strictEqual(flag.nullable, true, field);
		}
	});
});
