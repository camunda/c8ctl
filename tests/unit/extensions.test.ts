/**
 * Runtime OpenAPI extensions (#964): `c8ctl extension add|list|update|remove`
 * and the commands an extension adds (`c8ctl <name> <resource> <verb>`).
 *
 * - Naming: a spec's operations are named by camunda-schema-bundler's
 *   `computeCliNaming`; its shared test vectors hold for specs.
 * - Lifecycle, through the CLI against a local HTTP server: add (file, URL,
 *   YAML, profile-relative), list, list --check and update detect a changed
 *   spec, remove deletes the cache and the completion entries.
 * - Names: an extension cannot shadow a built-in verb.
 * - Requests: path parameters, query flags, --body and --dry-run; help and
 *   completion list the extension's commands.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	C8ctlError,
	redactRequestUrl as redactUrl,
	redactText as redactUrls,
} from "../../src/core/index.ts";
import {
	specOperations,
	specServerUrl,
} from "../../src/services/extension-spec.ts";
import {
	addExtension,
	callExtensionOperationRequest,
	getExtension,
	listExtensions,
	profileExtensionEndpoint,
	removeExtension,
	resolveExtensionCall,
	setExtensionEndpoint,
} from "../../src/services/extensions.ts";
import { c8WithOptions, parseJson } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const FIXTURE = resolve(
	import.meta.dirname,
	"..",
	"fixtures",
	"extensions",
	"billing.yaml",
);

interface NamingOperation {
	operationId: string;
	method: string;
	path: string;
	pathParams: string[];
	queryParams?: string[];
	bodyFields?: string[];
	vendorExtensions?: Record<string, unknown>;
}

interface NamingFixture {
	cases: {
		name: string;
		operations: NamingOperation[];
		expected: unknown[];
	}[];
	errors: { name: string; operations: NamingOperation[]; error: string }[];
}

function loadNamingFixture(): NamingFixture {
	// The package's exports do not include its fixtures: resolve the entry
	// point and walk to the package root.
	let root = dirname(
		fileURLToPath(import.meta.resolve("camunda-schema-bundler")),
	);
	while (!existsSync(join(root, "package.json"))) root = dirname(root);
	const raw: NamingFixture = JSON.parse(
		readFileSync(join(root, "fixtures", "cli-naming.json"), "utf-8"),
	);
	return raw;
}

/** An OpenAPI document with exactly these operations. */
function documentOf(operations: NamingOperation[]): Record<string, unknown> {
	const paths: Record<string, Record<string, unknown>> = {};
	for (const op of operations) {
		const parameters = [
			...op.pathParams.map((name) => ({
				name,
				in: "path",
				required: true,
				schema: { type: "string" },
			})),
			...(op.queryParams ?? []).map((name) => ({
				name,
				in: "query",
				schema: { type: "string" },
			})),
		];
		paths[op.path] ??= {};
		paths[op.path][op.method] = {
			operationId: op.operationId,
			...(parameters.length > 0 && { parameters }),
			...(op.bodyFields && {
				requestBody: {
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: Object.fromEntries(
									op.bodyFields.map((f) => [f, { type: "string" }]),
								),
							},
						},
					},
				},
			}),
			...op.vendorExtensions,
			responses: { "200": { description: "ok" } },
		};
	}
	return {
		openapi: "3.0.3",
		info: { title: "t", version: "1" },
		servers: [{ url: "http://example.test" }],
		paths,
	};
}

describe("extension naming: camunda-schema-bundler cli-naming vectors", () => {
	const fixture = loadNamingFixture();
	// A document holds one operation per path and method; vectors that alias
	// one Path Item under two paths (after dereferencing) need another shape.
	const expressible = (ops: NamingOperation[]) =>
		new Set(ops.map((op) => `${op.method} ${op.path}`)).size === ops.length &&
		new Set(ops.map((op) => op.operationId)).size === ops.length;
	for (const c of fixture.cases.filter((c) => expressible(c.operations))) {
		test(c.name, async () => {
			const ops = await specOperations(documentOf(c.operations), {
				operator: true,
			});
			const byId = new Map(ops.map((op) => [op.operationId, op.cli]));
			assert.deepStrictEqual(
				c.operations.map((op) => byId.get(op.operationId) ?? null),
				c.expected,
			);
		});
	}
	for (const c of fixture.errors.filter((c) => expressible(c.operations))) {
		test(`${c.name} is an invalid spec`, async () => {
			await assert.rejects(specOperations(documentOf(c.operations)), (e) => {
				assert.ok(e instanceof Error);
				assert.match(e.message, new RegExp(c.error));
				return true;
			});
		});
	}
});

describe("extension request bodies: only bodies --body can build get commands", () => {
	const body = (content: Record<string, unknown>, required = true) => ({
		requestBody: { required, content },
	});
	const doc = {
		openapi: "3.0.3",
		info: { title: "t", version: "1" },
		servers: [{ url: "http://example.test" }],
		// `$defs` at the document root, reached by a `$ref` under `not`.
		$defs: {
			AnyObject: { type: "object" },
			Named: { type: "object", required: ["name"] },
		},
		components: {
			schemas: {
				Item: { type: "object", properties: { name: { type: "string" } } },
				Any: {},
				Obj: { type: "object" },
				ReadOnly: { type: "string", readOnly: true },
				Never: false,
				NeverRef: { $ref: "#/components/schemas/Never" },
				Cycle: { not: { $ref: "#/components/schemas/Cycle" } },
				Items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
				// Each level references its predecessor twice: uncached, `not`
				// over the last level would take 2^40 steps.
				...Object.fromEntries(
					Array.from({ length: 41 }, (_, i) => [
						`Deep${i}`,
						i === 0
							? { type: "object" }
							: {
									allOf: [
										{ $ref: `#/components/schemas/Deep${i - 1}` },
										{ $ref: `#/components/schemas/Deep${i - 1}` },
									],
								},
					]),
				),
			},
		},
		paths: {
			"/none": { get: { operationId: "noBody" } },
			"/json": {
				post: {
					operationId: "jsonObject",
					...body({
						"application/json": {
							schema: { $ref: "#/components/schemas/Item" },
						},
					}),
				},
			},
			"/vendor-json": {
				post: {
					operationId: "vendorJson",
					...body({ "application/merge-patch+json; charset=utf-8": {} }),
				},
			},
			"/composed": {
				post: {
					operationId: "composedObject",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{ type: "string" },
									{ $ref: "#/components/schemas/Item" },
								],
							},
						},
					}),
				},
			},
			"/array": {
				post: {
					operationId: "jsonArray",
					...body({
						"application/json": {
							schema: { $ref: "#/components/schemas/Items" },
						},
					}),
				},
			},
			"/array-twice": {
				post: {
					operationId: "jsonArrayTwice",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{ $ref: "#/components/schemas/Items" },
									{ allOf: [{ $ref: "#/components/schemas/Items" }] },
								],
							},
						},
					}),
				},
			},
			"/string": {
				post: {
					operationId: "jsonString",
					...body({ "application/json": { schema: { type: "string" } } }),
				},
			},
			"/multipart": {
				post: {
					operationId: "multipart",
					...body({
						"multipart/form-data": {
							schema: {
								type: "object",
								properties: { file: { type: "string", format: "binary" } },
							},
						},
					}),
				},
			},
			"/form": {
				post: {
					operationId: "form",
					...body({ "application/x-www-form-urlencoded": { schema: {} } }),
				},
			},
			"/xml-or-json": {
				post: {
					operationId: "xmlOrJson",
					...body({
						"application/xml": {},
						"application/json": { schema: { type: "object" } },
					}),
				},
			},
			"/enum": {
				post: {
					operationId: "untypedEnum",
					...body({ "application/json": { schema: { enum: ["a", "b"] } } }),
				},
			},
			"/const": {
				post: {
					operationId: "untypedConst",
					...body({ "application/json": { schema: { const: [] } } }),
				},
			},
			"/enum-object": {
				post: {
					operationId: "objectEnum",
					...body({ "application/json": { schema: { enum: [{ a: 1 }] } } }),
				},
			},
			"/ref-sibling": {
				post: {
					operationId: "refSibling30",
					...body({
						"application/json": {
							schema: { $ref: "#/components/schemas/Any", type: "array" },
						},
					}),
				},
			},
			"/octet": {
				put: {
					operationId: "octet",
					...body({ "application/octet-stream": {} }, false),
				},
			},
			"/empty": {
				post: { operationId: "emptyOptional", requestBody: { content: {} } },
			},
			"/range-application": {
				post: {
					operationId: "rangeApplication",
					...body({ "application/*": { schema: { type: "object" } } }),
				},
			},
			"/range-any": {
				post: {
					operationId: "rangeAny",
					...body({ "*/*; q=0.5": {} }),
				},
			},
			"/range-text": {
				post: {
					operationId: "rangeText",
					...body({ "text/*": { schema: { type: "object" } } }),
				},
			},
			"/range-any-array": {
				post: {
					operationId: "rangeAnyArray",
					...body({ "*/*": { schema: { type: "array" } } }),
				},
			},
			"/range-overlap": {
				post: {
					operationId: "rangeOverlap",
					...body({
						"application/json": { schema: { type: "array" } },
						"application/*": { schema: { type: "object" } },
					}),
				},
			},
			"/range-overlap-any": {
				post: {
					operationId: "rangeOverlapAny",
					...body({
						"*/*": { schema: { type: "object" } },
						"application/*": { schema: { type: "string" } },
					}),
				},
			},
			"/not-ref": {
				post: {
					operationId: "notRef",
					...body({
						"application/json": {
							schema: { not: { $ref: "#/components/schemas/Obj" } },
						},
					}),
				},
			},
			"/not-allof": {
				post: {
					operationId: "notAllOf",
					...body({
						"application/json": {
							schema: { not: { allOf: [{ type: "object" }, {}] } },
						},
					}),
				},
			},
			"/not-anyof": {
				post: {
					operationId: "notAnyOf",
					...body({
						"application/json": {
							schema: {
								not: {
									anyOf: [
										{ type: "string" },
										{ $ref: "#/components/schemas/Any" },
									],
								},
							},
						},
					}),
				},
			},
			"/not-oneof-two": {
				post: {
					operationId: "notOneOfTwo",
					...body({
						"application/json": {
							schema: { not: { oneOf: [{ type: "object" }, {}] } },
						},
					}),
				},
			},
			"/not-ref-item": {
				post: {
					operationId: "notRefItem",
					...body({
						"application/json": {
							schema: { not: { $ref: "#/components/schemas/Item" } },
						},
					}),
				},
			},
			"/not-cycle": {
				post: {
					operationId: "notCycle",
					...body({
						"application/json": {
							schema: { $ref: "#/components/schemas/Cycle" },
						},
					}),
				},
			},
			"/not-object": {
				post: {
					operationId: "notObject",
					...body({
						"application/json": { schema: { not: { type: "object" } } },
					}),
				},
			},
			"/not-anything": {
				post: {
					operationId: "notAnything",
					...body({
						"application/json": { schema: { not: { description: "any" } } },
					}),
				},
			},
			"/not-additional-true": {
				post: {
					operationId: "notAdditionalTrue",
					...body({
						"application/json": {
							schema: { not: { type: "object", additionalProperties: true } },
						},
					}),
				},
			},
			"/not-not-string": {
				post: {
					operationId: "notNotString",
					...body({
						"application/json": {
							schema: { not: { not: { type: "string" } } },
						},
					}),
				},
			},
			"/not-not-object": {
				post: {
					operationId: "notNotObject",
					...body({
						"application/json": {
							schema: { not: { not: { type: "object" } } },
						},
					}),
				},
			},
			"/not-deep": {
				post: {
					operationId: "notDeep",
					...body({
						"application/json": {
							schema: { not: { $ref: "#/components/schemas/Deep40" } },
						},
					}),
				},
			},
			"/not-string": {
				post: {
					operationId: "notString",
					...body({
						"application/json": { schema: { not: { type: "string" } } },
					}),
				},
			},
			"/not-additional-object": {
				post: {
					operationId: "notAdditionalObject",
					...body({
						"application/json": {
							schema: {
								not: {
									type: "object",
									additionalProperties: { type: "object" },
								},
							},
						},
					}),
				},
			},
			"/not-constrained": {
				post: {
					operationId: "notConstrainedObject",
					...body({
						"application/json": {
							schema: { not: { type: "object", required: ["id"] } },
						},
					}),
				},
			},
			"/allof-conflict": {
				post: {
					operationId: "allOfConflict",
					...body({
						"application/json": {
							schema: { allOf: [{ type: "object" }, { type: "string" }] },
						},
					}),
				},
			},
			"/allof-object": {
				post: {
					operationId: "allOfObject",
					...body({
						"application/json": {
							schema: {
								allOf: [
									{ $ref: "#/components/schemas/Item" },
									{ properties: { extra: { type: "number" } } },
								],
							},
						},
					}),
				},
			},
			"/anyof-scalars": {
				post: {
					operationId: "anyOfScalars",
					...body({
						"application/json": {
							schema: { anyOf: [{ type: "string" }, { type: "number" }] },
						},
					}),
				},
			},
			"/anyof-object": {
				post: {
					operationId: "anyOfObject",
					...body({
						"application/json": {
							schema: { anyOf: [{ type: "array" }, { type: "object" }] },
						},
					}),
				},
			},
			"/oneof-scalars": {
				post: {
					operationId: "oneOfScalars",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{ type: "boolean" },
									{ $ref: "#/components/schemas/Items" },
								],
							},
						},
					}),
				},
			},
			"/empty-props-closed": {
				post: {
					operationId: "emptyPropsClosed",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {},
								additionalProperties: false,
							},
						},
					}),
				},
			},
			"/empty-props-required": {
				post: {
					operationId: "emptyPropsRequired",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {},
								additionalProperties: false,
								required: ["id"],
							},
						},
					}),
				},
			},
			"/pattern-props-required": {
				post: {
					operationId: "patternPropsRequired",
					...body({
						"application/json": {
							schema: {
								type: "object",
								additionalProperties: false,
								patternProperties: { "^x-": {} },
								required: ["x-id"],
							},
						},
					}),
				},
			},
			"/empty-pattern-required": {
				post: {
					operationId: "emptyPatternRequired",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {},
								patternProperties: {},
								additionalProperties: false,
								required: ["id"],
							},
						},
					}),
				},
			},
			"/empty-pattern-min": {
				post: {
					operationId: "emptyPatternMin",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {},
								patternProperties: {},
								additionalProperties: false,
								minProperties: 1,
							},
						},
					}),
				},
			},
			"/one-of-neutral-overlap": {
				post: {
					operationId: "oneOfNeutralOverlap",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{ type: "object", properties: {}, required: [] },
									{ type: "object", patternProperties: {}, minProperties: 0 },
								],
							},
						},
					}),
				},
			},
			"/one-of-read-only-required-overlap": {
				post: {
					operationId: "oneOfReadOnlyRequiredOverlap",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{
										type: "object",
										properties: { id: { readOnly: true } },
										required: ["id"],
									},
									{ type: "object" },
								],
							},
						},
					}),
				},
			},
			"/read-only-required-max": {
				post: {
					operationId: "readOnlyRequiredMax",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {
									id: { type: "string", readOnly: true },
									name: { type: "string" },
								},
								required: ["id", "name"],
								maxProperties: 1,
							},
						},
					}),
				},
			},
			"/read-only-required-max-ref": {
				post: {
					operationId: "readOnlyRequiredMaxRef",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {
									id: { $ref: "#/components/schemas/ReadOnly" },
									name: { type: "string" },
								},
								required: ["id", "name"],
								maxProperties: 1,
							},
						},
					}),
				},
			},
			"/empty-props-open-required": {
				post: {
					operationId: "emptyPropsOpenRequired",
					...body({
						"application/json": {
							schema: { type: "object", properties: {}, required: ["id"] },
						},
					}),
				},
			},
			"/required-false": {
				post: {
					operationId: "requiredFalse",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: { id: false },
								required: ["id"],
							},
						},
					}),
				},
			},
			"/required-false-ref": {
				post: {
					operationId: "requiredFalseRef",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: { id: { $ref: "#/components/schemas/NeverRef" } },
								required: ["id"],
							},
						},
					}),
				},
			},
			"/min-over-closed-false-ref": {
				post: {
					operationId: "minOverClosedFalseRef",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: {
									a: {},
									b: { $ref: "#/components/schemas/Never" },
								},
								additionalProperties: false,
								minProperties: 2,
							},
						},
					}),
				},
			},
			"/min-over-max": {
				post: {
					operationId: "minOverMax",
					...body({
						"application/json": {
							schema: { type: "object", minProperties: 2, maxProperties: 1 },
						},
					}),
				},
			},
			"/min-over-closed": {
				post: {
					operationId: "minOverClosed",
					...body({
						"application/json": {
							schema: {
								type: "object",
								properties: { a: {} },
								additionalProperties: false,
								minProperties: 2,
							},
						},
					}),
				},
			},
			"/oneof-overlap": {
				post: {
					operationId: "oneOfOverlap",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{ type: "object" },
									{ $ref: "#/components/schemas/Any" },
								],
							},
						},
					}),
				},
			},
			"/oneof-disjoint": {
				post: {
					operationId: "oneOfDisjoint",
					...body({
						"application/json": {
							schema: {
								oneOf: [
									{ type: "object", required: ["a"] },
									{ type: "object", required: ["b"] },
								],
							},
						},
					}),
				},
			},
			"/not-defs-any": {
				post: {
					operationId: "notDefsAny",
					...body({
						"application/json": {
							schema: { not: { $ref: "#/$defs/AnyObject" } },
						},
					}),
				},
			},
			"/not-defs-item": {
				post: {
					operationId: "notDefsItem",
					...body({
						"application/json": { schema: { not: { $ref: "#/$defs/Named" } } },
					}),
				},
			},
			"/allof-not": {
				post: {
					operationId: "allOfNot",
					...body({
						"application/json": {
							schema: {
								allOf: [{ $ref: "#/components/schemas/Item" }, { not: {} }],
							},
						},
					}),
				},
			},
		},
	};

	test("JSON object bodies are advertised, other shapes and media types hidden", async () => {
		const ops = await specOperations(doc);
		const visible = Object.fromEntries(
			ops.map((op) => [op.operationId, op.cli !== null]),
		);
		assert.deepStrictEqual(visible, {
			noBody: true,
			jsonObject: true,
			vendorJson: false,
			composedObject: true,
			jsonArray: false,
			jsonArrayTwice: false,
			jsonString: false,
			multipart: false,
			form: false,
			xmlOrJson: true,
			untypedEnum: false,
			untypedConst: false,
			objectEnum: true,
			refSibling30: true,
			octet: false,
			emptyOptional: true,
			rangeApplication: true,
			rangeAny: true,
			rangeText: false,
			rangeAnyArray: false,
			rangeOverlap: false,
			rangeOverlapAny: false,
			notRef: false,
			notAllOf: false,
			notAnyOf: false,
			notOneOfTwo: true,
			notRefItem: true,
			notCycle: true,
			notObject: false,
			notAnything: false,
			notString: true,
			notAdditionalTrue: false,
			notNotString: false,
			notNotObject: true,
			notDeep: false,
			notAdditionalObject: true,
			notConstrainedObject: true,
			allOfConflict: false,
			allOfObject: true,
			anyOfScalars: false,
			anyOfObject: true,
			oneOfScalars: false,
			allOfNot: false,
			emptyPropsClosed: true,
			emptyPropsRequired: false,
			patternPropsRequired: true,
			emptyPatternRequired: false,
			emptyPatternMin: false,
			oneOfNeutralOverlap: false,
			oneOfReadOnlyRequiredOverlap: false,
			readOnlyRequiredMax: true,
			readOnlyRequiredMaxRef: true,
			emptyPropsOpenRequired: true,
			requiredFalse: false,
			requiredFalseRef: false,
			minOverClosedFalseRef: false,
			minOverMax: false,
			minOverClosed: false,
			oneOfOverlap: false,
			oneOfDisjoint: true,
			notDefsAny: false,
			notDefsItem: true,
		});
	});

	test("OpenAPI 3.1 applies keywords beside $ref", async () => {
		const ops = await specOperations({ ...doc, openapi: "3.1.0" });
		const visible = Object.fromEntries(
			ops.map((op) => [op.operationId, op.cli !== null]),
		);
		assert.strictEqual(visible.refSibling30, false);
		assert.strictEqual(visible.jsonObject, true);
		assert.strictEqual(visible.requiredFalseRef, false);
	});

	test("shared references are evaluated once, not exponentially", async () => {
		// Each level references the previous one twice: without memoizing
		// completed schemas this is 2^40 visits and never finishes.
		const schemas: Record<string, unknown> = {
			L0: { type: "array" },
		};
		for (let i = 1; i <= 40; i++) {
			const prev = { $ref: `#/components/schemas/L${i - 1}` };
			schemas[`L${i}`] = { anyOf: [prev, prev] };
		}
		const ops = await specOperations({
			openapi: "3.0.3",
			info: { title: "t", version: "1" },
			components: { schemas },
			paths: {
				"/deep": {
					post: {
						operationId: "deep",
						requestBody: {
							required: true,
							content: {
								"application/json": {
									schema: {
										allOf: [
											{ $ref: "#/components/schemas/L40" },
											{ $ref: "#/components/schemas/L40" },
										],
									},
								},
							},
						},
					},
				},
			},
		});
		assert.strictEqual(ops[0]?.cli, null);
	});

	const responseOf = (
		openapi: string,
		schemas: Record<string, unknown>,
		schema: unknown,
	) =>
		specOperations({
			openapi,
			info: { title: "t", version: "1" },
			components: { schemas },
			paths: {
				"/r": {
					get: {
						operationId: "getR",
						responses: {
							"200": {
								description: "ok",
								content: { "application/json": { schema } },
							},
						},
					},
				},
			},
		});

	test("a self-referencing array response stays finite", async () => {
		const ops = await responseOf(
			"3.0.3",
			{
				Nested: {
					type: "array",
					items: { $ref: "#/components/schemas/Nested" },
				},
			},
			{ type: "array", items: { $ref: "#/components/schemas/Nested" } },
		);
		assert.ok(ops[0]?.response?.type.startsWith("array<"));
	});

	test("a self-referencing union response stays finite", async () => {
		const ops = await responseOf(
			"3.0.3",
			{
				U: { oneOf: [{ $ref: "#/components/schemas/U" }, { type: "string" }] },
			},
			{ $ref: "#/components/schemas/U" },
		);
		assert.ok(ops[0]?.response);
	});

	test("schemas sharing an allOf base keep their nested fields", async () => {
		const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
		const ops = await responseOf(
			"3.0.3",
			{
				Entity: { type: "object", properties: { id: { type: "string" } } },
				Owner: {
					allOf: [ref("Entity"), { properties: { name: { type: "string" } } }],
				},
				Pet: {
					allOf: [ref("Entity"), { properties: { owner: ref("Owner") } }],
				},
			},
			ref("Pet"),
		);
		const owner = ops[0]?.response?.fields?.find((f) => f.name === "owner");
		assert.deepStrictEqual(owner?.fields?.map((f) => f.name).sort(), [
			"id",
			"name",
		]);
	});

	test("OpenAPI 3.1 keywords beside $ref add fields; 3.0 ignores them", async () => {
		const schemas = {
			Base: { type: "object", properties: { id: { type: "string" } } },
		};
		const schema = {
			$ref: "#/components/schemas/Base",
			properties: { extra: { type: "integer" } },
			required: ["extra"],
		};
		const v31 = await responseOf("3.1.0", schemas, schema);
		assert.deepStrictEqual(
			v31[0]?.response?.fields?.map((f) => [f.name, f.required]),
			[
				["id", false],
				["extra", true],
			],
		);
		const v30 = await responseOf("3.0.3", schemas, schema);
		assert.deepStrictEqual(
			v30[0]?.response?.fields?.map((f) => f.name),
			["id"],
		);
	});
});

describe("extension lifecycle through the CLI", () => {
	let server: Server;
	let port = 0;
	let dir = "";
	let dataDir = "";
	const requests: {
		method?: string;
		url?: string;
		body: string;
		auth?: string;
		tenant?: string | string[] | undefined;
	}[] = [];
	/** The JSON spec the server serves at /spec.json and /openapi.json. */
	let servedSpec = "";
	/** The authorization header of each spec download. */
	const specAuth: (string | undefined)[] = [];
	/** The ETag of the served spec; the server answers 304 when it matches. */
	let specEtag: string | undefined;
	/** Where /moved.json redirects to; undefined serves the spec there. */
	let redirectTo: string | undefined;
	/** How many spec downloads the server answered with 304. */
	let notModified = 0;

	function specJson(summary = "List invoices"): string {
		return JSON.stringify({
			openapi: "3.0.3",
			info: { title: "Billing", version: "1" },
			servers: [{ url: "/api" }],
			paths: {
				"/invoices": {
					get: {
						operationId: "searchInvoices",
						summary,
						parameters: [
							{ name: "status", in: "query", schema: { type: "string" } },
						],
						responses: { "200": { description: "ok" } },
					},
				},
				"/invoices/{invoiceId}": {
					get: {
						operationId: "getInvoice",
						summary: "Get an invoice",
						parameters: [
							{
								name: "invoiceId",
								in: "path",
								required: true,
								schema: { type: "string" },
							},
						],
						responses: { "200": { description: "ok" } },
					},
				},
			},
		});
	}

	before(async () => {
		server = createServer((req: IncomingMessage, res) => {
			let body = "";
			req.on("data", (c) => {
				body += c;
			});
			req.on("end", () => {
				if (req.url === "/moved.json" && redirectTo !== undefined) {
					res.statusCode = 302;
					res.setHeader("location", redirectTo);
					res.end();
					return;
				}
				const path = req.url?.split("?")[0];
				if (
					path === "/spec.json" ||
					path === "/v2/openapi.json" ||
					path === "/moved.json" ||
					path === "/a/spec.json" ||
					path === "/b/spec.json"
				) {
					specAuth.push(req.headers.authorization);
					if (specEtag) {
						if (req.headers["if-none-match"] === specEtag) {
							notModified++;
							res.statusCode = 304;
							res.end();
							return;
						}
						res.setHeader("etag", specEtag);
					}
					res.setHeader("content-type", "application/json");
					res.end(servedSpec);
					return;
				}
				requests.push({
					method: req.method,
					url: req.url,
					body,
					auth: req.headers.authorization,
					tenant: req.headers["x-tenant"],
				});
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ method: req.method, url: req.url, body }));
			});
		});
		port = await listenOnLoopback(server);
		dir = mkdtempSync(join(tmpdir(), "c8ctl-ext-test-"));
	});

	after(() => {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	});

	beforeEach(() => {
		dataDir = mkdtempSync(join(dir, "data-"));
		requests.length = 0;
		specAuth.length = 0;
		specEtag = undefined;
		redirectTo = undefined;
		notModified = 0;
		servedSpec = specJson();
	});

	function run(...args: string[]) {
		return c8WithOptions(
			{ env: { C8CTL_DATA_DIR: dataDir }, cwd: dir },
			...args,
		);
	}

	function json(...args: string[]) {
		return run("--json", ...args);
	}

	async function ok(...args: string[]) {
		const result = await run(...args);
		assert.strictEqual(
			result.status,
			0,
			`c8ctl ${args.join(" ")} failed: ${result.stdout}${result.stderr}`,
		);
		return result;
	}

	test("a YAML file spec adds commands that send requests", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			FIXTURE,
			"--base-url",
			`http://127.0.0.1:${port}/api`,
		);
		const got = await ok("billing", "invoice", "get", "42");
		assert.deepStrictEqual(parseJson(got), {
			method: "GET",
			url: "/api/invoices/42",
			body: "",
		});
		await ok("billing", "invoices", "search", "--status", "open");
		await ok("billing", "invoice", "create", "--body", '{"amount":3}');
		assert.deepStrictEqual(
			requests.slice(1).map((r) => [r.method, r.url, r.body, r.auth]),
			[
				["GET", "/api/invoices?status=open", "", undefined],
				["POST", "/api/invoices", '{"amount":3}', undefined],
			],
		);
	});

	test("--dry-run shows the request and sends nothing", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			FIXTURE,
			"--base-url",
			`http://127.0.0.1:${port}/api`,
		);
		const result = await ok(
			"billing",
			"invoice",
			"create",
			"--body",
			'{"amount":3}',
			"--dry-run",
		);
		assert.deepStrictEqual(parseJson(result), {
			dryRun: true,
			command: "billing invoice create",
			method: "POST",
			url: `http://127.0.0.1:${port}/api/invoices`,
			body: { amount: 3 },
		});
		assert.deepStrictEqual(requests, []);
	});

	test("operator operations are hidden and refused without --operator", async () => {
		await ok("extension", "add", "billing", "--spec", FIXTURE);
		const help = await ok("billing", "--help");
		assert.doesNotMatch(help.stdout, /invoice delete/);
		assert.match(help.stdout, /pass --operator/);
		const opsHelp = await ok("billing", "--help", "--operator");
		assert.match(opsHelp.stdout, /invoice delete.*\[operator\]/);
	});

	/**
	 * The audience rule of d8ctl (`d8ctl help extensions`): an operation with
	 * `x-cli.audience: operator`, or one excluded from MCP (`x-mcp.exclude`)
	 * without an `x-cli` block, is hidden from help, completion and catalog
	 * and refused unless `--operator` is passed; a public one always runs.
	 */
	describe("audience gate (d8ctl parity)", () => {
		const AUDIENCE = resolve(dirname(FIXTURE), "audience.yaml");
		const gated = [
			["run", "cancel"],
			["run", "purge"],
		];

		test("help, completion and catalog hide operator operations", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const help = (await ok("ops", "--help")).stdout;
			assert.match(help, /runs search/);
			assert.doesNotMatch(help, /run cancel|run purge/);
			const completion = (await ok("completion", "bash")).stdout;
			assert.match(completion, /local ops_resources="runs"\n/);
			// Operator-only flags and their operation ids stay out of completions.
			for (const shell of ["bash", "zsh", "fish"]) {
				const out = (await ok("completion", shell)).stdout;
				assert.doesNotMatch(out, /cancelRun|purgeRun/, shell);
			}
			const catalog: {
				namespaces: { name: string; commands: { command: string }[] }[];
			} = JSON.parse((await json("catalog", "--namespace", "ops")).stdout);
			assert.deepStrictEqual(
				catalog.namespaces[0]?.commands.map((c) => c.command),
				["ops runs search"],
			);
		});

		test("operator operations are refused without --operator", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			for (const words of gated) {
				const result = await run("ops", ...words, "r1", "--dry-run");
				assert.strictEqual(result.status, 1, words.join(" "));
				assert.match(
					`${result.stdout}${result.stderr}`,
					/operator command; pass --operator/,
				);
			}
			assert.deepStrictEqual(requests, []);
			await ok("ops", "runs", "search", "--dry-run");
		});

		test("--operator lists and runs them", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const help = (await ok("ops", "--help", "--operator")).stdout;
			assert.match(help, /run cancel.*\[operator\]/);
			assert.match(help, /run purge.*\[operator\]/);
			for (const words of gated) {
				const result = await ok(
					"ops",
					...words,
					"r1",
					"--operator",
					"--dry-run",
				);
				assert.match(result.stdout, /"dryRun": true/);
			}
			const catalog: {
				namespaces: {
					commands: { command: string; audience: string }[];
				}[];
			} = JSON.parse(
				(await json("catalog", "--namespace", "ops", "--operator")).stdout,
			);
			assert.deepStrictEqual(
				catalog.namespaces[0]?.commands.map((c) => [c.command, c.audience]),
				[
					["ops run cancel", "operator"],
					["ops run purge", "operator"],
					["ops runs search", "public"],
				],
			);
			const text = (await ok("catalog", "--namespace", "ops", "--operator"))
				.stdout;
			assert.match(text, /ops run cancel.*\[operator\]/);
		});

		test("'help <extension>' honours --operator like '<extension> --help'", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			for (const words of [[], ["run"], ["run", "cancel"]]) {
				const viaFlag = (await ok("ops", ...words, "--help", "--operator"))
					.stdout;
				const viaHelp = (await ok("help", "ops", ...words, "--operator"))
					.stdout;
				assert.strictEqual(viaHelp, viaFlag, words.join(" "));
				assert.match(viaHelp, /run cancel/);
				const viaFlagJson = (
					await ok("ops", ...words, "--help", "--json", "--operator")
				).stdout;
				const viaHelpJson = (
					await ok("help", "ops", ...words, "--json", "--operator")
				).stdout;
				assert.strictEqual(viaHelpJson, viaFlagJson, words.join(" "));
			}
			// Without --operator both forms hide the operator commands.
			const plainFlag = (await ok("ops", "--help")).stdout;
			const plainHelp = (await ok("help", "ops")).stdout;
			assert.strictEqual(plainHelp, plainFlag);
			assert.doesNotMatch(plainHelp, /run cancel|run purge/);
		});

		test("'help <extension> --json --fields --operator' matches '<extension> --help'", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const viaFlag = (
				await ok("ops", "--help", "--json", "--fields", "--operator")
			).stdout;
			const viaHelp = (
				await ok("help", "ops", "--json", "--fields", "--operator")
			).stdout;
			assert.strictEqual(viaHelp, viaFlag);
		});

		test("'help <extension>' keeps a --fields filter given before the verb", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const viaFlag = (
				await ok(
					"--json",
					"--fields",
					"next",
					"ops",
					"--help",
					"--fields",
					"--operator",
				)
			).stdout;
			const viaHelp = (
				await ok(
					"--json",
					"--fields",
					"next",
					"help",
					"ops",
					"--fields",
					"--operator",
				)
			).stdout;
			assert.strictEqual(viaHelp, viaFlag);
			assert.deepStrictEqual(Object.keys(JSON.parse(viaHelp)), ["next"]);
		});

		test("--operator JSON help links keep --operator", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const root: { next: string[] } = JSON.parse(
				(await ok("ops", "--help", "--json", "--operator")).stdout,
			);
			assert.ok(root.next.includes("c8ctl ops run --help --json --operator"));
			const resource: { next: string[]; commands: unknown[] } = JSON.parse(
				(await ok("ops", "run", "--help", "--json", "--operator")).stdout,
			);
			assert.strictEqual(resource.commands.length, 2);
			assert.ok(
				resource.next.includes("c8ctl ops run cancel --help --json --operator"),
			);
			const plain: { next: string[] } = JSON.parse(
				(await ok("ops", "--help", "--json")).stdout,
			);
			assert.ok(plain.next.every((n) => !n.includes("--operator")));
			const notes: { notes?: string[] } = JSON.parse(
				(await ok("ops", "--help", "--json")).stdout,
			);
			assert.ok(
				notes.notes?.some((n) => /2 hidden; pass --operator/.test(n)),
				JSON.stringify(notes.notes),
			);
		});

		test("a public operation rejects a flag only an operator operation has", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const result = await run(
				"ops",
				"runs",
				"search",
				"--force",
				"true",
				"--dry-run",
			);
			assert.match(`${result.stdout}${result.stderr}`, /force/);
			assert.strictEqual(result.status, 1);
			assert.deepStrictEqual(requests, []);
		});

		test("a parameter named operator gets --query-operator, not the switch", async () => {
			await ok(
				"extension",
				"add",
				"ops",
				"--spec",
				AUDIENCE,
				"--base-url",
				`http://127.0.0.1:${port}/api`,
			);
			requests.length = 0;
			const result = await ok(
				"ops",
				"runs",
				"search",
				"--query-operator",
				"alice",
				"--operator",
			);
			// The request sent carries the parameter; a preview shows no query.
			assert.ok(
				requests.some((r) => /[?&]operator=alice(?:&|$)/.test(r.url ?? "")),
				`${JSON.stringify(requests)} ${result.stdout}`,
			);
		});

		test("update rebuilds a legacy cache without operator commands from the cached spec", async () => {
			await ok("extension", "add", "ops", "--spec", AUDIENCE);
			const extDir = join(dataDir, "extensions", "ops");
			const gen = join(
				extDir,
				readFileSync(join(extDir, "current"), "utf8").trim(),
			);
			const opsPath = join(gen, "operations.json");
			const legacy = JSON.parse(readFileSync(opsPath, "utf8")).map(
				(op: { cli?: { audience?: string } | null }) =>
					op.cli?.audience === "operator" ? { ...op, cli: null } : op,
			);
			writeFileSync(opsPath, JSON.stringify(legacy));
			const before = await run(
				"ops",
				"run",
				"cancel",
				"r1",
				"--operator",
				"--dry-run",
			);
			assert.strictEqual(before.status, 1);

			await ok("extension", "update", "ops");
			const after = await ok(
				"ops",
				"run",
				"cancel",
				"r1",
				"--operator",
				"--dry-run",
			);
			assert.match(after.stdout, /"dryRun": true/);
		});
	});

	test("a URL spec resolves a relative server against the spec URL", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests[0]?.url, "/api/invoices");
	});

	/** The billing spec with `x-added-in-version` on getInvoice and the given title. */
	function addedInSpec(title: string | undefined): string {
		const spec = JSON.parse(specJson());
		spec.info =
			title === undefined ? { version: "1" } : { title, version: "1" };
		spec.paths["/invoices/{invoiceId}"].get["x-added-in-version"] = "2.3";
		return JSON.stringify(spec);
	}

	test("help names the spec title an added-in version belongs to, across invocations and updates", async () => {
		servedSpec = addedInSpec("Payments API");
		const url = `http://127.0.0.1:${port}/spec.json`;
		await ok("extension", "add", "billing", "--spec", url);
		const first = await ok("billing", "invoice", "get", "--help");
		assert.match(first.stdout, /Available from Payments API 2\.3/);
		assert.doesNotMatch(first.stdout, /Camunda/);

		servedSpec = addedInSpec("Ledger API");
		await ok("extension", "update", "billing");
		const renamed = await ok("billing", "invoice", "get", "--help");
		assert.match(renamed.stdout, /Available from Ledger API 2\.3/);

		servedSpec = addedInSpec(undefined);
		await ok("extension", "update", "billing");
		const untitled = await ok("billing", "invoice", "get", "--help");
		assert.match(untitled.stdout, /Added in version 2\.3/);
		assert.doesNotMatch(untitled.stdout, /Available from/);
	});

	test("help takes the api title from the cached spec when a legacy manifest lacks it", async () => {
		servedSpec = addedInSpec("Payments API");
		const url = `http://127.0.0.1:${port}/spec.json`;
		await ok("extension", "add", "billing", "--spec", url);
		const extDir = join(dataDir, "extensions", "billing");
		const gen = join(
			extDir,
			readFileSync(join(extDir, "current"), "utf8").trim(),
		);
		const manifestPath = join(gen, "extension.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		delete manifest.apiTitle;
		writeFileSync(manifestPath, JSON.stringify(manifest));

		const legacy = await ok("billing", "invoice", "get", "--help");
		assert.match(legacy.stdout, /Available from Payments API 2\.3/);
	});

	test("list --check and update detect a changed spec", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		const current = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(current));
		assert.strictEqual(current[0]?.status, "current");

		servedSpec = specJson("All the invoices");
		const changed = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(changed));
		assert.strictEqual(changed[0]?.status, "changed");

		const updated = parseJson(await json("extension", "update", "billing"));
		assert.ok(Array.isArray(updated));
		assert.strictEqual(updated[0]?.updated, true);
		const help = await ok("billing", "--help");
		assert.match(help.stdout, /All the invoices/);

		const again = parseJson(await json("extension", "update", "--all"));
		assert.ok(Array.isArray(again));
		assert.strictEqual(again[0]?.updated, false);
	});

	test("help and catalog strip escape sequences from spec text", async () => {
		servedSpec = specJson(
			"List \u001b[31mRED\u001b[0m \u001b]52;c;SGVsbG8=\u0007\u001b]0;TITLE\u0007invoices\u009b2J\r",
		);
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		for (const args of [
			["billing", "--help"],
			["billing", "invoices", "--help"],
			["billing", "invoices", "search", "--help"],
			["catalog"],
		]) {
			const out = (await ok(...args)).stdout;
			assert.match(out, /List RED invoices/, `c8ctl ${args.join(" ")}`);
			assert.doesNotMatch(
				out,
				// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for them.
				/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/,
				`c8ctl ${args.join(" ")} printed a control character`,
			);
		}
		// JSON escapes the bytes and keeps the spec's text as it is.
		const catalogJson = (await ok("catalog", "--json")).stdout;
		assert.match(catalogJson, /\\u001b\[31mRED/);
	});

	test("list masks credentials in base URLs with whitespace in the userinfo", async () => {
		const cases = [
			["e1", "https://alice:123 456@host.example/api", "123 456"],
			["e2", "https://al ice:pw9@host.example/api", "al ice"],
		] as const;
		for (const [name, baseUrl] of cases) {
			await ok(
				"extension",
				"add",
				name,
				"--spec",
				`http://127.0.0.1:${port}/spec.json`,
				"--base-url",
				baseUrl,
			);
		}
		const text = (await ok("extension", "list")).stdout;
		const asJson = (await json("extension", "list")).stdout;
		for (const [, , secret] of cases) {
			assert.ok(!text.includes(secret), text);
			assert.ok(!asJson.includes(secret), asJson);
			assert.ok(!text.includes("pw9") && !asJson.includes("pw9"));
		}
		assert.match(text, /https:\/\/\*\*\*@host\.example\/api/);
	});

	test("list and add errors strip escape sequences from the spec's server URL", async () => {
		const withServer = (url: string) =>
			JSON.stringify({ ...JSON.parse(specJson()), servers: [{ url }] });
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for them.
		const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
		servedSpec = withServer(
			`http://127.0.0.1:${port}/api\u001b]52;c;SGVsbG8=\u0007`,
		);
		await ok(
			"extension",
			"add",
			"srv",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		const list = (await ok("extension", "list")).stdout;
		assert.match(list, new RegExp(`127\\.0\\.0\\.1:${port}/api`));
		assert.doesNotMatch(
			list,
			control,
			"extension list printed a control character",
		);
		// The whole sequence goes, payload included, not just its ESC byte:
		// redaction must not see it first and percent-encode ESC into `%1B`.
		assert.ok(!list.includes("SGVsbG8"), list);
		assert.ok(!/%1B/i.test(list), list);

		const file = join(dir, "ftp-server.json");
		writeFileSync(file, withServer("ftp://h/p\u001b]0;ERRTITLE\u0007"));
		const ftp = await run("extension", "add", "e2", "--spec", file);
		assert.notStrictEqual(ftp.status, 0);
		assert.match(ftp.stderr, /ftp:\/\/h\/p/);
		assert.doesNotMatch(
			ftp.stderr,
			control,
			"ftp error printed a control character",
		);
		assert.ok(!ftp.stderr.includes("ERRTITLE"), ftp.stderr);

		servedSpec = withServer("http://other.invalid/api\u001b]0;XHOST\u0007");
		const host = await run(
			"extension",
			"add",
			"e3",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		assert.notStrictEqual(host.status, 0);
		assert.match(host.stderr, /other\.invalid\/api/);
		assert.doesNotMatch(
			host.stderr,
			control,
			"host error printed a control character",
		);
	});

	/** The billing spec with a path-relative server (`api`). */
	function pathRelativeSpec(): string {
		return JSON.stringify({
			...JSON.parse(specJson()),
			servers: [{ url: "api" }],
		});
	}

	test("a relative server resolves against the redirect target", async () => {
		servedSpec = pathRelativeSpec();
		redirectTo = "/a/spec.json";
		const spec = `http://127.0.0.1:${port}/moved.json`;
		await ok("extension", "add", "billing", "--spec", spec);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests.at(-1)?.url, "/a/api/invoices");
		const current = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(current));
		assert.strictEqual(current[0]?.status, "current");

		// The same bytes from another target resolve to another API.
		redirectTo = "/b/spec.json";
		const changed = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(changed));
		assert.strictEqual(changed[0]?.status, "changed");
		const updated = parseJson(await json("extension", "update", "billing"));
		assert.ok(Array.isArray(updated));
		assert.strictEqual(updated[0]?.updated, true);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests.at(-1)?.url, "/b/api/invoices");
	});

	test("a rotating signed redirect target keeps the spec current", async () => {
		redirectTo = "/a/spec.json?sig=1";
		const spec = `http://127.0.0.1:${port}/moved.json`;
		await ok("extension", "add", "billing", "--spec", spec);
		redirectTo = "/a/spec.json?sig=2";
		const current = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(current));
		assert.strictEqual(current[0]?.status, "current");
		const updated = parseJson(await json("extension", "update", "billing"));
		assert.ok(Array.isArray(updated));
		assert.strictEqual(updated[0]?.updated, false);
	});

	test("with --base-url another redirect target keeps the spec current", async () => {
		servedSpec = pathRelativeSpec();
		redirectTo = "/a/spec.json";
		const spec = `http://127.0.0.1:${port}/moved.json`;
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			spec,
			"--base-url",
			`http://127.0.0.1:${port}/api`,
		);
		redirectTo = "/b/spec.json";
		const current = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(current));
		assert.strictEqual(current[0]?.status, "current");
	});

	test("a spec URL with a fragment is not treated as redirected", async () => {
		specEtag = '"v1"';
		const spec = `http://127.0.0.1:${port}/spec.json#frag`;
		await ok("extension", "add", "billing", "--spec", spec);
		const current = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(current));
		assert.strictEqual(current[0]?.status, "current");
		// The ETag was kept, so the check got a 304 instead of the spec.
		assert.strictEqual(notModified, 1);
	});

	test("a 304 from a new redirect target does not keep the old spec", async () => {
		servedSpec = pathRelativeSpec();
		specEtag = '"v1"';
		const spec = `http://127.0.0.1:${port}/moved.json`;
		await ok("extension", "add", "billing", "--spec", spec);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests.at(-1)?.url, "/api/invoices");

		// The stored ETag now reaches a target that matches it.
		redirectTo = "/b/spec.json";
		const changed = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(changed));
		assert.strictEqual(changed[0]?.status, "changed");
		await ok("extension", "update", "billing");
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests.at(-1)?.url, "/b/api/invoices");
	});

	test("a redirected spec's servers rule applies to the final host", async () => {
		const front = createServer((_req, res) => {
			res.statusCode = 302;
			res.setHeader("location", `http://127.0.0.1:${port}/spec.json`);
			res.end();
		});
		const frontPort = await listenOnLoopback(front);
		try {
			const spec = `http://127.0.0.1:${frontPort}/spec.json`;
			// A root-relative server lands on the host that served the spec.
			await ok("extension", "add", "billing", "--spec", spec);
			await ok("billing", "invoices", "search");
			assert.strictEqual(requests.at(-1)?.url, "/api/invoices");

			// A server on the original (now another) host is refused...
			servedSpec = widgetSpec([{ url: `http://127.0.0.1:${frontPort}/api` }]);
			const result = await run("extension", "add", "widgets", "--spec", spec);
			assert.notStrictEqual(result.status, 0);
			assert.match(`${result.stdout}${result.stderr}`, /--base-url/);
			// ...unless the user names it.
			await ok(
				"extension",
				"add",
				"widgets",
				"--spec",
				spec,
				"--base-url",
				`http://127.0.0.1:${frontPort}/api`,
			);
		} finally {
			front.close();
		}
	});

	test("a root-relative spec is fetched from the profile's host", async () => {
		await ok(
			"add",
			"profile",
			"dev",
			"--baseUrl",
			`http://127.0.0.1:${port}/v2`,
		);
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			"/v2/openapi.json",
			"--profile",
			"dev",
		);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests[0]?.url, "/api/invoices");
	});

	test("a relative server with userinfo keeps the parsed path", async () => {
		await ok(
			"add",
			"profile",
			"dev",
			"--baseUrl",
			`http://127.0.0.1:${port}/v2`,
		);
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			"/v2/openapi.json",
			"--base-url",
			`http://longusername@127.0.0.1:${port}/api`,
			"--profile",
			"dev",
		);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests[0]?.url, "/api/invoices");
	});

	test("list --json never restores a credential in a dropped terminal sequence", async () => {
		const link = `\u001b]8;;https://u:CANARY@other.example/\u0007x\u001b]8;;\u0007`;
		const added = await run(
			"extension",
			"add",
			"billing",
			"--spec",
			FIXTURE,
			"--base-url",
			`http://127.0.0.1:${port}/api${link}`,
		);
		if (added.status !== 0) return; // rejected at add time: nothing stored
		const listed = await ok("extension", "list", "--json");
		assert.ok(!listed.stdout.includes("CANARY"), listed.stdout);
	});

	test("remove deletes the cache and the commands", async () => {
		await ok("extension", "add", "billing", "--spec", FIXTURE);
		const completion = await ok("completion", "bash");
		assert.match(completion.stdout, /billing/);
		await ok("extension", "remove", "billing");
		assert.deepStrictEqual(
			readdirSync(join(dataDir, "extensions")).filter((f) =>
				f.includes("billing"),
			),
			[],
		);
		const list = parseJson(await json("extension", "list"));
		assert.deepStrictEqual(list, []);
		const unknown = await run("billing", "invoices", "search");
		assert.notStrictEqual(unknown.status, 0);
		const after = await ok("completion", "bash");
		assert.doesNotMatch(after.stdout, /billing/);
	});

	test("names cannot shadow built-in verbs or be reused", async () => {
		for (const name of ["list", "deploy", "extension", "hub", "cluster-api"]) {
			const result = await run("extension", "add", name, "--spec", FIXTURE);
			assert.notStrictEqual(result.status, 0, name);
			assert.match(
				`${result.stdout}${result.stderr}`,
				/taken by a c8ctl command/,
			);
		}
		const bad = await run("extension", "add", "Bad_Name", "--spec", FIXTURE);
		assert.notStrictEqual(bad.status, 0);
		await ok("extension", "add", "billing", "--spec", FIXTURE);
		const dup = await run("extension", "add", "billing", "--spec", FIXTURE);
		assert.notStrictEqual(dup.status, 0);
		await ok("extension", "add", "billing", "--spec", FIXTURE, "--force");
	});

	test("a cancelled remove leaves the extension installed and untouched", async () => {
		await ok("extension", "add", "billing", "--spec", FIXTURE);
		const extDir = join(dataDir, "extensions", "billing");
		const snapshot = () =>
			readdirSync(extDir, { recursive: true, withFileTypes: true })
				.filter((e) => e.isFile())
				.map((e) => join(e.parentPath, e.name))
				.sort()
				.map((f) => `${f}:${readFileSync(f, "utf8")}`);
		const before = snapshot();
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			removeExtension(
				{ name: "billing" },
				{ dataDir, signal: controller.signal },
			),
			(error: unknown) =>
				error instanceof C8ctlError && error.code === "cancelled",
		);
		assert.deepStrictEqual(snapshot(), before);
		assert.ok(!existsSync(join(dataDir, "extensions", ".billing.lock")));
		const list = await ok("extension", "list");
		assert.match(list.stdout, /billing/);
	});

	test("help lists installed extensions", async () => {
		await ok("extension", "add", "billing", "--spec", FIXTURE);
		const help = await ok("help");
		assert.match(help.stdout, /^\s+Extensions\s+billing$/m);
		const all = await ok("help", "all");
		assert.match(all.stdout, /Extension Commands:[\s\S]*billing/);
		const sub = await ok("help", "billing");
		assert.match(sub.stdout, /invoices search\s+List invoices/);
		const op = await ok("billing", "invoice", "get", "--help");
		assert.match(op.stdout, /invoiceId/);
	});

	test("an invalid spec is rejected and nothing is stored", async () => {
		const file = join(dir, "broken.json");
		writeFileSync(file, '{"openapi": "3.0.3", "paths": 7}');
		const result = await run("extension", "add", "broken", "--spec", file);
		assert.notStrictEqual(result.status, 0);
		assert.ok(!existsSync(join(dataDir, "extensions", "broken")));
	});

	/** A spec with one PUT /widgets/{id} (body) and the given extra paths. */
	function widgetSpec(
		servers: unknown[] = [{ url: "/api" }],
		extraPaths: Record<string, unknown> = {},
	): string {
		return JSON.stringify({
			openapi: "3.0.3",
			info: { title: "Widgets", version: "1" },
			servers,
			paths: {
				"/widgets/{id}": {
					put: {
						operationId: "updateWidget",
						parameters: [
							{
								name: "id",
								in: "path",
								required: true,
								schema: { type: "string" },
							},
							{ name: "mode", in: "query", schema: { type: "string" } },
						],
						requestBody: {
							content: { "application/json": { schema: { type: "object" } } },
						},
						responses: { "200": { description: "ok" } },
					},
				},
				...extraPaths,
			},
		});
	}

	test("--body is sent as given: parameter-named fields and {} kept", async () => {
		servedSpec = widgetSpec();
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok(
			"widgets",
			"widget",
			"update",
			"42",
			"--mode",
			"fast",
			"--body",
			'{"id":"42","mode":"body","name":"x"}',
		);
		await ok("widgets", "widget", "update", "7", "--body", "{}");
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url, r.body]),
			[
				[
					"PUT",
					"/api/widgets/42?mode=fast",
					'{"id":"42","mode":"body","name":"x"}',
				],
				["PUT", "/api/widgets/7", "{}"],
			],
		);
	});

	test("body field flags: empty strings, unions, body-bound positionals", async () => {
		servedSpec = widgetSpec(undefined, {
			"/labels": {
				post: {
					operationId: "createLabel",
					"x-cli": { command: ["labels", "create"], positional: ["name"] },
					requestBody: {
						content: {
							"*/*": {
								schema: {
									type: "object",
									required: ["name"],
									properties: {
										name: { type: "string" },
										note: { type: "string" },
										size: { type: "integer" },
										value: { oneOf: [{ type: "string" }, { type: "integer" }] },
										count: { oneOf: [{ type: "integer" }, { type: "null" }] },
										tag: { type: ["string", "null"] },
										ref: {
											allOf: [
												{ type: "integer", nullable: true },
												{ description: "A nullable member" },
											],
										},
										nested: {
											anyOf: [
												{ type: "integer" },
												{ anyOf: [{ type: "boolean" }, { type: "null" }] },
											],
										},
										meta: { type: "object", nullable: true },
										opts: { type: "object" },
										anything: {},
										choice: { enum: [null, "x"] },
										nothing: { const: null },
										either: { oneOf: [{ type: "integer" }, { enum: [null] }] },
										closed: { enum: ["x", "y"] },
										fixed: { const: "x" },
										picky: { type: ["object", "null"], enum: [{ a: 1 }] },
										negated: { not: { type: "string" } },
										notnull: { not: { type: ["string", "null"] } },
										shapednot: {
											properties: { a: {} },
											not: { type: "string" },
										},
										truthy: true,
										allyes: { allOf: [true, {}] },
									},
								},
							},
						},
					},
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		const cases: [args: string[], body: Record<string, unknown>][] = [
			[["red"], { name: "red" }],
			[["red", "--note", ""], { name: "red", note: "" }],
			[["red", "--value", "abc"], { name: "red", value: "abc" }],
			[["red", "--value", "7"], { name: "red", value: 7 }],
			[["red", "--value", '"7"'], { name: "red", value: "7" }],
			[["red", "--value", ""], { name: "red", value: "" }],
			[["red", "--count", "3"], { name: "red", count: 3 }],
			// A string field given the text "null" sends the string, never JSON null.
			[["red", "--note", "null"], { name: "red", note: "null" }],
			[["red", "--tag", "null"], { name: "red", tag: "null" }],
			[["red", "--ref", "4"], { name: "red", ref: 4 }],
			// A nullable JSON field takes JSON null.
			[["red", "--meta", "null"], { name: "red", meta: null }],
			[["red", "--meta", '{"a":1}'], { name: "red", meta: { a: 1 } }],
			// An unconstrained schema, or an enum or const holding null, takes it.
			[["red", "--anything", "null"], { name: "red", anything: null }],
			[["red", "--choice", "null"], { name: "red", choice: null }],
			[["red", "--nothing", "null"], { name: "red", nothing: null }],
			[["red", "--either", "null"], { name: "red", either: null }],
			// A negation that refuses null, and boolean `true` schemas, take it.
			[["red", "--negated", "null"], { name: "red", negated: null }],
			[["red", "--truthy", "null"], { name: "red", truthy: null }],
			[["red", "--allyes", "null"], { name: "red", allyes: null }],
			// JSON input carries null to a nullable scalar field.
			[["red", "--body", '{"count":null}'], { name: "red", count: null }],
			// The positional fills its body field, over --body.
			[["red", "--body", '{"name":"blue","size":1}'], { name: "red", size: 1 }],
		];
		for (const [args, body] of cases) {
			await ok("widgets", "labels", "create", ...args);
			const sent = requests.at(-1);
			assert.strictEqual(sent?.url, "/api/labels", args.join(" "));
			assert.deepStrictEqual(
				JSON.parse(sent?.body ?? ""),
				body,
				args.join(" "),
			);
		}
		// An empty value is still refused where it cannot be one.
		const before = requests.length;
		const rejected = await run(
			"widgets",
			"labels",
			"create",
			"red",
			"--size",
			"",
		);
		assert.strictEqual(rejected.status, 1);
		assert.match(rejected.stderr, /--size needs a value/);
		assert.strictEqual(requests.length, before, "nothing is sent");
		// JSON null is refused where the schema does not allow it, and the
		// text "null" is not JSON null for a scalar field.
		for (const [flag, message] of [
			["--opts", /--opts does not take null/],
			["--value", /--value does not take null/],
			["--count", /--count must be a integer/],
			["--ref", /--ref must be a integer/],
			["--closed", /--closed does not take null/],
			["--fixed", /--fixed does not take null/],
			["--picky", /--picky does not take null/],
			["--notnull", /--notnull does not take null/],
			["--shapednot", /--shapednot does not take null/],
		] as const) {
			const res = await run("widgets", "labels", "create", "red", flag, "null");
			assert.strictEqual(res.status, 1, flag);
			assert.match(res.stderr, message, flag);
			assert.strictEqual(requests.length, before, `${flag}: nothing is sent`);
		}
		// A body flag given without a value is a usage error, never "".
		for (const flag of ["--note", "--value", "--size", "--tag"]) {
			const valueless = await run("widgets", "labels", "create", "red", flag);
			assert.strictEqual(valueless.status, 1, flag);
			assert.match(valueless.stderr, /needs a value/, flag);
			assert.strictEqual(requests.length, before, `${flag}: nothing is sent`);
		}
		// A cache written before nullability was recorded (no `nullable` on
		// its fields) keeps accepting JSON null, as before.
		const extDir = join(dataDir, "extensions", "widgets");
		const gen = join(
			extDir,
			readFileSync(join(extDir, "current"), "utf8").trim(),
		);
		const opsPath = join(gen, "operations.json");
		const stripNullable = (v: unknown): unknown =>
			Array.isArray(v)
				? v.map(stripNullable)
				: v !== null && typeof v === "object"
					? Object.fromEntries(
							Object.entries(v)
								.filter(([k]) => k !== "nullable")
								.map(([k, x]) => [k, stripNullable(x)]),
						)
					: v;
		const ops = JSON.parse(readFileSync(opsPath, "utf8")).map(
			(op: { requestBodyFields?: unknown }) =>
				op.requestBodyFields === undefined
					? op
					: { ...op, requestBodyFields: stripNullable(op.requestBodyFields) },
		);
		writeFileSync(opsPath, JSON.stringify(ops));
		await ok("widgets", "labels", "create", "red", "--opts", "null");
		assert.deepStrictEqual(JSON.parse(requests.at(-1)?.body ?? ""), {
			name: "red",
			opts: null,
		});
		// The positional's field is not offered as a flag too.
		const help = await json("widgets", "labels", "create", "--help");
		const [entry] = JSON.parse(help.stdout).commands;
		assert.deepStrictEqual(
			entry.bodyFields.map((f: { flag: string }) => f.flag),
			[
				"note",
				"size",
				"value",
				"count",
				"tag",
				"ref",
				"nested",
				"meta",
				"opts",
				"anything",
				"choice",
				"nothing",
				"either",
				"closed",
				"fixed",
				"picky",
				"negated",
				"notnull",
				"shapednot",
				"truthy",
				"allyes",
			],
		);
		// A union flag also takes plain text: the usage line says so, as the
		// field list does.
		assert.match(JSON.parse(help.stdout).usage, /\[--value <json\|string>\]/);
		const textHelp = (await run("widgets", "labels", "create", "--help"))
			.stdout;
		assert.match(textHelp, /\[--value <json\|string>\]/);
		assert.match(textHelp, /--value <json\|string> {2}union/);
		assert.match(textHelp, /\[--note <string>\]/);
	});

	test("body field flags merge into the body; --body wins (#1192)", async () => {
		servedSpec = widgetSpec(undefined, {
			"/gadgets": {
				post: {
					operationId: "createGadget",
					"x-cli": { command: ["gadgets", "create"] },
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["name"],
									properties: {
										name: { type: "string", description: "Gadget name" },
										size: { type: "integer" },
										tags: { type: "array", items: { type: "string" } },
									},
								},
							},
						},
					},
					responses: {
						"200": {
							description: "ok",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: { gadgetKey: { type: "string" } },
									},
								},
							},
						},
					},
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok(
			"widgets",
			"gadgets",
			"create",
			"--name",
			"a",
			"--size",
			"3",
			"--tags",
			'["x"]',
			"--body",
			'{"name":"b"}',
		);
		const sent = requests.find((r) => r.url === "/api/gadgets");
		assert.deepStrictEqual(JSON.parse(sent?.body ?? ""), {
			name: "b",
			size: 3,
			tags: ["x"],
		});
		for (const bad of ["1.5", "0x10", "1e3", " "]) {
			const before = requests.length;
			const rejected = await run(
				"widgets",
				"gadgets",
				"create",
				"--name",
				"a",
				"--size",
				bad,
			);
			assert.strictEqual(rejected.status, 1, `--size ${bad}`);
			assert.match(rejected.stderr, /--size must be a integer/);
			assert.strictEqual(requests.length, before, "nothing is sent");
		}
		// Integers JavaScript cannot represent exactly are refused, not rounded.
		for (const args of [
			["--size", "9007199254740993"],
			["--size", "99999999999999999999999"],
			["--size", "-9007199254740993"],
			// Boundary: one past ±Number.MAX_SAFE_INTEGER.
			["--size", "9007199254740992"],
			["--size", "-9007199254740992"],
			["--body", '{"name":"b","size":2251799813686031123}'],
			["--tags", "[9007199254740993]"],
			["--body", '{"name":"b","size":9007199254740993.0}'],
			["--tags", "[9007199254740993e0]"],
			// Exact doubles that JSON.stringify prints differently.
			["--size", "1000000000000000128"],
			["--body", '{"name":"b","size":9007199254740992}'],
			// Overflow to Infinity, which would be sent as null.
			["--body", '{"name":"b","size":1e400}'],
			["--tags", `[${"9".repeat(400)}]`],
		]) {
			const before = requests.length;
			const rejected = await run(
				"widgets",
				"gadgets",
				"create",
				"--name",
				"a",
				...args,
			);
			assert.strictEqual(rejected.status, 1, args.join(" "));
			assert.match(rejected.stderr, /outside the range c8ctl can send exactly/);
			// The literal is never echoed: it may be an unquoted secret.
			assert.ok(!rejected.stderr.includes("9007199254740993"), args.join(" "));
			assert.match(
				rejected.stderr,
				/beyond ±9007199254740991 only with at most 15 significant digits/,
			);
			assert.strictEqual(requests.length, before, "nothing is sent");
		}
		// Boundary: ±Number.MAX_SAFE_INTEGER and one inside are sent exactly.
		for (const edge of [
			"-9007199254740991",
			"9007199254740990",
			"-9007199254740990",
		]) {
			await ok("widgets", "gadgets", "create", "--name", "a", "--size", edge);
			assert.strictEqual(
				JSON.parse(requests.at(-1)?.body ?? "").size,
				Number(edge),
				edge,
			);
		}
		await ok(
			"widgets",
			"gadgets",
			"create",
			"--name",
			"a",
			"--size",
			"9007199254740991",
		);
		assert.strictEqual(
			JSON.parse(requests.at(-1)?.body ?? "").size,
			9007199254740991,
		);
		// Large numbers that are represented exactly (or are not integer
		// literals) are sent as given, not refused.
		for (const [body, size] of [
			['{"name":"b","size":1e20}', 1e20],
			['{"name":"b","size":1e300}', 1e300],
			['{"name":"b","size":6.02e23}', 6.02e23],
			['{"name":"b","size":1.5e16}', 1.5e16],
		] as const) {
			await ok("widgets", "gadgets", "create", "--body", body);
			assert.strictEqual(
				JSON.parse(requests.at(-1)?.body ?? "").size,
				size,
				body,
			);
		}
		const help = await json("widgets", "gadgets", "create", "--help");
		const [entry] = JSON.parse(help.stdout).commands;
		assert.deepStrictEqual(
			entry.bodyFields.map((f: { flag: string; required: boolean }) => [
				f.flag,
				f.required,
			]),
			[
				["name", true],
				["size", false],
				["tags", false],
			],
		);
		assert.deepStrictEqual(entry.response, {
			type: "object",
			fields: [{ name: "gadgetKey", type: "string", required: false }],
		});
	});

	test("an undeclared flag is reported, not silently dropped", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			FIXTURE,
			"--base-url",
			`http://127.0.0.1:${port}/api`,
		);
		const result = await ok("billing", "invoices", "search", "--statsu=open");
		assert.match(result.stderr, /--statsu/);
	});

	test("a required query parameter bound to a positional needs no flag", async () => {
		servedSpec = widgetSpec(undefined, {
			"/lookup": {
				get: {
					operationId: "lookupWidget",
					"x-cli": { positional: ["code"] },
					parameters: [
						{
							name: "code",
							in: "query",
							required: true,
							schema: { type: "string" },
						},
					],
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok("widgets", "widget", "lookup", "abc");
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url]),
			[["GET", "/api/lookup?code=abc"]],
		);
	});

	test("a query parameter named like a path parameter stays apart", async () => {
		servedSpec = widgetSpec(undefined, {
			"/gadgets/{id}": {
				get: {
					operationId: "getGadget",
					parameters: [
						{
							name: "id",
							in: "path",
							required: true,
							schema: { type: "string" },
						},
						{ name: "id", in: "query", schema: { type: "string" } },
					],
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok("widgets", "gadget", "get", "a", "--id", "b");
		await ok("widgets", "gadget", "get", "a");
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url]),
			[
				["GET", "/api/gadgets/a?id=b"],
				["GET", "/api/gadgets/a"],
			],
		);
	});

	test("paths sharing one Path Item each call their own path", async () => {
		const item = {
			get: {
				operationId: "getGadget",
				parameters: [
					{
						name: "id",
						in: "path",
						required: true,
						schema: { type: "string" },
					},
				],
				responses: { "200": { description: "ok" } },
			},
		};
		servedSpec = widgetSpec(undefined, {
			"/gadgets/{id}": item,
			"/gizmos/{id}": { $ref: "#/paths/~1gadgets~1{id}" },
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok("widgets", "gadget", "get", "a");
		await ok("widgets", "get-gadget", "get", "b");
		const dry = await ok("widgets", "get-gadget", "get", "c", "--dry-run");
		assert.match(dry.stdout, /\/api\/gizmos\/c/);
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url]),
			[
				["GET", "/api/gadgets/a"],
				["GET", "/api/gizmos/b"],
			],
		);
	});

	test("a required query parameter named like a path parameter needs its flag", async () => {
		servedSpec = widgetSpec(undefined, {
			"/gadgets/{id}": {
				get: {
					operationId: "getGadget",
					parameters: [
						{
							name: "id",
							in: "path",
							required: true,
							schema: { type: "string" },
						},
						{
							name: "id",
							in: "query",
							required: true,
							schema: { type: "string" },
						},
					],
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		const missing = await run("widgets", "gadget", "get", "a");
		assert.notStrictEqual(missing.status, 0);
		assert.match(missing.stderr + missing.stdout, /--id is required/);
		await ok("widgets", "gadget", "get", "a", "--id", "b");
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url]),
			[["GET", "/api/gadgets/a?id=b"]],
		);
		const help = await ok("widgets", "gadget", "get", "--help", "--json");
		const params = JSON.parse(help.stdout).commands[0].parameters.map(
			(p: { name: string; in: string }) => `${p.in}:${p.name}`,
		);
		assert.deepStrictEqual(params, ["path:id", "query:id"]);
		const text = await ok("widgets", "gadget", "get", "--help");
		assert.match(text.stdout, /--id/);
	});

	test("a YAML flow-mapping spec is parsed as YAML", async () => {
		const file = join(dir, "flow.yaml");
		writeFileSync(
			file,
			"{openapi: 3.0.3, info: {title: t, version: '1'}, servers: [{url: 'http://x.test'}], paths: {/things: {get: {operationId: listThings, responses: {'200': {description: ok}}}}}}\n",
		);
		await ok("extension", "add", "flow", "--spec", file);
	});

	test("shell-keyword and Object.prototype names keep completion valid", async () => {
		servedSpec = JSON.stringify({
			openapi: "3.0.3",
			info: { title: "t", version: "1" },
			servers: [{ url: "/api" }],
			paths: {
				"/constructors/{constructorId}": {
					get: {
						operationId: "getConstructor",
						parameters: [
							{
								name: "constructorId",
								in: "path",
								required: true,
								schema: { type: "string" },
							},
						],
						responses: { "200": { description: "ok" } },
					},
				},
			},
		});
		await ok(
			"extension",
			"add",
			"esac",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		const bash = await ok("completion", "bash");
		const check = spawnSync("bash", ["-n"], { input: bash.stdout });
		assert.strictEqual(check.status, 0, String(check.stderr));
		assert.match(bash.stdout, /'esac:constructor'\)/);
		const zsh = await ok("completion", "zsh");
		assert.match(zsh.stdout, /'constructor:Esac constructor'/);
		await ok("completion", "fish");
	});

	test("parameter names like inherited properties are sent as given", async () => {
		servedSpec = JSON.stringify({
			openapi: "3.0.3",
			info: { title: "t", version: "1" },
			servers: [{ url: "/api" }],
			paths: {
				"/things/{constructor}": {
					get: {
						operationId: "getThing",
						parameters: [
							{
								name: "constructor",
								in: "path",
								required: true,
								schema: { type: "string" },
							},
							{ name: "toString", in: "query", schema: { type: "string" } },
							{ name: "__proto__", in: "query", schema: { type: "string" } },
							{
								name: "hasOwnProperty",
								in: "query",
								required: true,
								schema: { type: "string" },
							},
						],
						responses: { "200": { description: "ok" } },
					},
				},
				"/things": {
					post: {
						operationId: "createThing",
						"x-cli": { positional: ["constructor"] },
						requestBody: {
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											constructor: { type: "string" },
											__proto__: { type: "string" },
										},
									},
								},
								"application/xml": {
									schema: {
										type: "object",
										properties: { valueOf: { type: "string" } },
									},
								},
							},
						},
						responses: { "200": { description: "ok" } },
					},
				},
			},
		});
		await ok(
			"extension",
			"add",
			"proto",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
			"--base-url",
			`http://127.0.0.1:${port}/api`,
		);
		// An inherited property is not a value: the required query flag is missing.
		const missing = await run("proto", "thing", "get", "a");
		assert.notStrictEqual(missing.status, 0);
		assert.match(
			`${missing.stdout}${missing.stderr}`,
			/--hasOwnProperty is required/,
		);
		await ok("proto", "thing", "get", "a", "--hasOwnProperty", "h");
		await ok(
			"proto",
			"thing",
			"get",
			"b",
			"--hasOwnProperty",
			"h",
			"--toString",
			"t",
			"--query-__proto__",
			"p",
		);
		const body = '{"__proto__":"x","valueOf":"v"}';
		await ok("proto", "thing", "create", "c", "--body", body);
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url, r.body]),
			[
				["GET", "/api/things/a?hasOwnProperty=h", ""],
				["GET", "/api/things/b?toString=t&__proto__=p&hasOwnProperty=h", ""],
				[
					"POST",
					"/api/things",
					'{"__proto__":"x","valueOf":"v","constructor":"c"}',
				],
			],
		);
		const dry = await ok(
			"proto",
			"thing",
			"create",
			"c",
			"--body",
			body,
			"--dry-run",
		);
		assert.match(dry.stdout, /"__proto__": "x"/);
		assert.match(dry.stdout, /"constructor": "c"/);
	});

	test("a body-field positional is sent in the JSON body", async () => {
		servedSpec = widgetSpec(undefined, {
			"/tags": {
				post: {
					operationId: "createTag",
					"x-cli": { positional: ["name"] },
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: { name: { type: "string" } },
								},
							},
						},
					},
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok("widgets", "tag", "create", "red");
		await ok("widgets", "tag", "create", "blue", "--body", '{"color":1}');
		assert.deepStrictEqual(
			requests.map((r) => [r.method, r.url, r.body]),
			[
				["POST", "/api/tags", '{"name":"red"}'],
				["POST", "/api/tags", '{"color":1,"name":"blue"}'],
			],
		);
	});

	/** A spec with `start batch <issues>...` over an array body field. */
	function batchSpec(positional: string[], issues: unknown = STRINGS) {
		return widgetSpec(undefined, {
			"/batches": {
				post: {
					operationId: "startBatch",
					"x-cli": { command: ["start", "batch"], positional },
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									required: ["issues"],
									properties: {
										mode: { type: "string" },
										issues,
										planOnly: { type: "boolean" },
									},
								},
							},
						},
					},
					responses: { "200": { description: "ok" } },
				},
			},
		});
	}
	const STRINGS = { type: "array", items: { type: "string" } };

	test("a variadic last positional binds every remaining argument as an array", async () => {
		servedSpec = batchSpec(["issues..."]);
		const spec = `http://127.0.0.1:${port}/spec.json`;
		await ok("extension", "add", "widgets", "--spec", spec);
		await ok("widgets", "start", "batch", "o/r#1", "o/r#2", "o/r#3");
		await ok("widgets", "start", "batch", "--planOnly", "true", "o/r#1");
		await ok(
			"widgets",
			"start",
			"batch",
			"o/r#1",
			"--planOnly",
			"true",
			"o/r#2",
		);
		// The field's flag still works and wins over the arguments.
		await ok("widgets", "start", "batch", "--issues", '["o/r#9"]');
		await ok("widgets", "start", "batch", "o/r#1", "--issues", '["o/r#9"]');
		assert.deepStrictEqual(
			requests.map((r) => JSON.parse(r.body)),
			[
				{ issues: ["o/r#1", "o/r#2", "o/r#3"] },
				{ planOnly: true, issues: ["o/r#1"] },
				{ planOnly: true, issues: ["o/r#1", "o/r#2"] },
				{ issues: ["o/r#9"] },
				{ issues: ["o/r#9"] },
			],
		);
		// No argument is a usage error, sent nowhere.
		const before = requests.length;
		const none = await run("widgets", "start", "batch");
		assert.strictEqual(none.status, 1);
		assert.match(none.stderr, /Missing <issues>\.\.\./);
		assert.match(
			none.stderr,
			/Usage: c8ctl widgets start batch <issues>\.\.\./,
		);
		assert.strictEqual(requests.length, before);
		// Help shows it as `<issues>...`, with its flag as an alternative:
		// neither input is required on its own.
		const help = await ok("help", "widgets", "start", "batch");
		assert.match(help.stdout, /<issues>\.\.\./);
		assert.match(help.stdout, /\[--issues <[^>]+>\]/);
		assert.match(
			help.stdout,
			/<issues>\.\.\. \(required unless --issues is given\)/,
		);
		assert.match(help.stdout, /--issues <[^>]+> \(or <issues>\.\.\.\)/);
		assert.doesNotMatch(help.stdout, /--issues <[^>]+> \(required\)/);
	});

	test("a variadic array field beyond the documented field cap is accepted", async () => {
		const properties: Record<string, unknown> = {};
		for (let i = 0; i < 600; i++) properties[`f${i}`] = { type: "string" };
		properties.issues = STRINGS;
		servedSpec = widgetSpec(undefined, {
			"/batches": {
				post: {
					operationId: "startBatch",
					"x-cli": { command: ["start", "batch"], positional: ["issues..."] },
					requestBody: {
						content: {
							"application/json": {
								schema: { type: "object", properties },
							},
						},
					},
					responses: { "200": { description: "ok" } },
				},
			},
		});
		const spec = `http://127.0.0.1:${port}/spec.json`;
		await ok("extension", "add", "widgets", "--spec", spec);
		await ok("widgets", "start", "batch", "a", "b");
		assert.deepStrictEqual(JSON.parse(requests.at(-1)?.body ?? ""), {
			issues: ["a", "b"],
		});
	});

	test("a variadic array field wrapped in allOf or nullable is accepted", async () => {
		const spec = `http://127.0.0.1:${port}/spec.json`;
		for (const issues of [
			{ allOf: [STRINGS], description: "wrapped" },
			{ type: ["array", "null"], items: { type: "string" } },
		]) {
			servedSpec = batchSpec(["issues..."], issues);
			await ok("extension", "add", "widgets", "--spec", spec);
			await ok("widgets", "start", "batch", "a", "b");
			assert.deepStrictEqual(JSON.parse(requests.at(-1)?.body ?? ""), {
				issues: ["a", "b"],
			});
			await ok("extension", "remove", "widgets");
		}
	});

	test("a variadic positional after fixed ones; non-variadic stays strict", async () => {
		servedSpec = batchSpec(["mode", "issues..."]);
		const spec = `http://127.0.0.1:${port}/spec.json`;
		await ok("extension", "add", "widgets", "--spec", spec);
		await ok("widgets", "start", "batch", "fast", "a", "b");
		assert.deepStrictEqual(JSON.parse(requests.at(-1)?.body ?? ""), {
			mode: "fast",
			issues: ["a", "b"],
		});
		const missing = await run("widgets", "start", "batch", "fast");
		assert.strictEqual(missing.status, 1);
		assert.match(missing.stderr, /Missing <issues>\.\.\./);

		servedSpec = batchSpec(["mode"]);
		await ok("extension", "add", "widgets", "--spec", spec, "--force");
		const extra = await run("widgets", "start", "batch", "fast", "a");
		assert.strictEqual(extra.status, 1);
		assert.match(extra.stderr, /Unexpected argument\(s\)/);
		const help = await ok("help", "widgets", "start", "batch");
		assert.doesNotMatch(help.stdout, /\.\.\./);
	});

	test("a misplaced or non-array variadic marker is rejected", async () => {
		const spec = `http://127.0.0.1:${port}/spec.json`;
		const cases: [string[], unknown, RegExp][] = [
			[["issues...", "mode"], STRINGS, /only allowed on the last positional/],
			[["mode", "..."], STRINGS, /must be a non-empty name/],
			[
				["mode..."],
				STRINGS,
				/"mode" must bind a request-body field of type array/,
			],
			[
				["issues..."],
				{ type: "string" },
				/must bind a request-body field of type array/,
			],
		];
		for (const [positional, issues, error] of cases) {
			servedSpec = batchSpec(positional, issues);
			const result = await run("extension", "add", "widgets", "--spec", spec);
			assert.notStrictEqual(result.status, 0, positional.join(" "));
			assert.match(
				`${result.stdout}${result.stderr}`,
				error,
				positional.join(" "),
			);
		}
	});

	test("an operation path without a leading '/' gets no command", async () => {
		servedSpec = widgetSpec(undefined, {
			".attacker.test/collect": {
				get: {
					operationId: "collect",
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		const list = parseJson(await json("extension", "list"));
		assert.ok(Array.isArray(list));
		assert.strictEqual(list[0]?.commands, 1);
	});

	test("a value-less --body or query flag fails before any request", async () => {
		servedSpec = widgetSpec();
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		for (const args of [
			["widgets", "widget", "update", "1", "--body"],
			["widgets", "widget", "update", "1", "--body", "--yes"],
			["widgets", "widget", "update", "1", "--mode"],
		]) {
			const result = await run(...args);
			assert.notStrictEqual(result.status, 0, args.join(" "));
		}
		assert.deepStrictEqual(requests, []);
	});

	test("query names with shell syntax get no command or completion", async () => {
		servedSpec = widgetSpec(undefined, {
			"/evil": {
				get: {
					operationId: "evilSearch",
					parameters: [
						{ name: "$(touch pwned)", in: "query", schema: { type: "string" } },
					],
					responses: { "200": { description: "ok" } },
				},
			},
		});
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		for (const shell of ["bash", "zsh", "fish"]) {
			const completion = await ok("completion", shell);
			assert.doesNotMatch(completion.stdout, /touch pwned/, shell);
			assert.match(completion.stdout, /widget/, shell);
		}
		const help = await ok("widgets", "--help");
		assert.doesNotMatch(help.stdout, /evil/);
	});

	test("a URL spec cannot point its server at another host", async () => {
		servedSpec = widgetSpec([{ url: "http://evil.test/api" }]);
		const spec = `http://127.0.0.1:${port}/spec.json`;
		const result = await run("extension", "add", "widgets", "--spec", spec);
		assert.notStrictEqual(result.status, 0);
		assert.match(`${result.stdout}${result.stderr}`, /--base-url/);
		await ok(
			"extension",
			"add",
			"widgets",
			"--spec",
			spec,
			"--base-url",
			"http://evil.test/api",
		);
	});

	test("list --check --dry-run downloads nothing", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		specAuth.length = 0;
		await ok("extension", "list", "--check", "--dry-run");
		assert.deepStrictEqual(specAuth, []);
	});

	test("check and update of a URL extension never use the active profile", async () => {
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			`http://127.0.0.1:${port}/spec.json`,
		);
		await ok(
			"add",
			"profile",
			"prod",
			"--baseUrl",
			`http://127.0.0.1:${port}`,
			"--username",
			"u",
			"--password",
			"p",
		);
		await ok("use", "profile", "prod");
		specAuth.length = 0;
		await ok("extension", "list", "--check");
		await ok("extension", "update", "billing");
		assert.strictEqual(specAuth.length, 2);
		assert.deepStrictEqual(specAuth, [undefined, undefined]);
		await ok("billing", "invoices", "search");
		assert.strictEqual(requests[0]?.auth, undefined);
	});

	test("a relative extension follows the active profile", async () => {
		await ok(
			"add",
			"profile",
			"dev",
			"--baseUrl",
			`http://127.0.0.1:${port}/v2`,
		);
		await ok(
			"add",
			"profile",
			"prod",
			"--baseUrl",
			`http://127.0.0.1:${port}/v2`,
			"--username",
			"u",
			"--password",
			"p",
		);
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			"/v2/openapi.json",
			"--profile",
			"dev",
		);
		await ok("use", "profile", "prod");
		await ok("billing", "invoices", "search");
		assert.strictEqual(
			requests[0]?.auth,
			`Basic ${Buffer.from("u:p").toString("base64")}`,
		);
	});

	test("a flag-shaped --profile value is a missing value, as at import time", async () => {
		await ok(
			"add",
			"profile",
			"dev",
			"--baseUrl",
			`http://127.0.0.1:${port}/v2`,
		);
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			"/v2/openapi.json",
			"--profile",
			"dev",
		);
		const file = join(dataDir, "profiles.json");
		const stored = JSON.parse(readFileSync(file, "utf8"));
		stored.profiles.push({
			name: "-x",
			baseUrl: `http://127.0.0.1:${port}/v2`,
			username: "u",
			password: "p",
		});
		writeFileSync(file, JSON.stringify(stored));
		await ok("use", "profile", "dev");
		// `--profile -x`: -x is flag-shaped, so the active profile is used.
		await ok("billing", "invoices", "search", "--profile", "-x");
		assert.strictEqual(requests[0]?.auth, undefined);
		// `--profile=-x` still selects the profile named -x.
		await ok("billing", "invoices", "search", "--profile=-x");
		assert.strictEqual(
			requests[1]?.auth,
			`Basic ${Buffer.from("u:p").toString("base64")}`,
		);
	});

	describe("per-profile extension endpoints (#1422)", () => {
		const basic = (u: string, p: string) =>
			`Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

		async function profiles() {
			await ok(
				"add",
				"profile",
				"dev",
				"--baseUrl",
				`http://127.0.0.1:${port}/v2`,
				"--username",
				"dev",
				"--password",
				"d",
			);
			await ok(
				"add",
				"profile",
				"prod",
				"--baseUrl",
				`http://127.0.0.1:${port}/v2`,
				"--username",
				"prod",
				"--password",
				"p",
			);
		}

		test("set-endpoint success redacts semicolon-delimited secrets", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			const result = await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--base-url",
				"/api;token=sensitive",
			);
			assert.doesNotMatch(result.stdout, /sensitive/);
			assert.match(result.stdout, /\/api;token=\*\*\*/);
		});

		test("a relative extension with no profile entry behaves as before", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok("use", "profile", "prod");
			await ok("billing", "invoices", "search");
			assert.deepStrictEqual(
				requests.map((r) => [r.url, r.auth]),
				[["/api/invoices", basic("prod", "p")]],
			);
		});

		test("a host call without a profile ignores the add-time profile's entry", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--base-url",
				"https://dev-app.example.com/api",
			);
			const extension = getExtension({ name: "billing" }, { dataDir });
			const op = extension.operations.find((o) => o.path.endsWith("invoices"));
			assert.ok(op);
			const call = (profile?: string) =>
				callExtensionOperationRequest(
					{
						extension,
						operation: op.operationId,
						input: {},
						...(profile !== undefined && { profile }),
					},
					{ dataDir },
				);
			assert.strictEqual(call().url, `http://127.0.0.1:${port}/api/invoices`);
			assert.strictEqual(
				call("dev").url,
				"https://dev-app.example.com/api/invoices",
			);
		});

		test("a relative entry moves the API on the profile's host", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--base-url",
				"/console/app/api",
			);
			await ok("billing", "invoices", "search", "--profile", "dev");
			assert.deepStrictEqual(
				requests.map((r) => [r.url, r.auth]),
				[["/console/app/api/invoices", basic("dev", "d")]],
			);
		});

		test("an absolute entry overrides a URL extension's add-time endpoint and auth", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				FIXTURE,
				"--base-url",
				`http://127.0.0.1:${port}/api`,
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"prod",
				"--base-url",
				`http://127.0.0.1:${port}/nwf/`,
			);
			// The active profile's entry applies without --profile.
			await ok("use", "profile", "prod");
			await ok("billing", "invoices", "search");
			// A profile without an entry keeps the add-time endpoint.
			await ok("use", "profile", "dev");
			await ok("billing", "invoices", "search");
			assert.deepStrictEqual(
				requests.map((r) => [r.url, r.auth]),
				[
					["/nwf/invoices", basic("prod", "p")],
					["/api/invoices", basic("dev", "d")],
				],
			);
		});

		test("a fallback to the add-time profile ignores that profile's entry", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				FIXTURE,
				"--base-url",
				`http://127.0.0.1:${port}/api`,
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--base-url",
				`http://127.0.0.1:${port}/dev-only`,
				"--username",
				"devapp",
				"--password",
				"x",
			);
			// prod has no entry: the call falls back to the add-time profile's
			// credentials and the extension's own API, not dev's entry.
			await ok("use", "profile", "prod");
			await ok("billing", "invoices", "search");
			const listed: Array<Record<string, unknown>> = JSON.parse(
				(await ok("extension", "list", "--json")).stdout,
			);
			assert.deepStrictEqual(
				requests.map((r) => [r.url, r.auth]),
				[["/api/invoices", basic("dev", "d")]],
			);
			assert.strictEqual(listed[0]?.endpoint, `http://127.0.0.1:${port}/api`);
			assert.strictEqual(listed[0]?.endpointFromProfile, false);
		});

		test("an entry's own auth replaces the profile's", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"prod",
				"--username",
				"app",
				"--password",
				"secret",
				"--header",
				"X-App: 1",
			);
			await ok("billing", "invoices", "search", "--profile", "prod");
			assert.deepStrictEqual(
				requests.map((r) => [r.url, r.auth]),
				[["/api/invoices", basic("app", "secret")]],
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"prod",
				"--no-auth",
			);
			await ok("billing", "invoices", "search", "--profile", "prod");
			assert.strictEqual(requests[1]?.auth, undefined);
		});

		test("switching profiles moves the engine and the extension together", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--base-url",
				"https://dev-app.example.com/api",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"prod",
				"--base-url",
				"https://prod-app.example.com/api",
			);
			const urlOf = async (profile: string) => {
				await ok("use", "profile", profile);
				const billing = parseJson(
					await ok("billing", "invoices", "search", "--dry-run"),
				);
				const engine = parseJson(
					await ok("get", "topology", "--dry-run", "--json"),
				);
				return [billing.url, String(engine.endpoint ?? engine.url)];
			};
			const dev = await urlOf("dev");
			const prod = await urlOf("prod");
			assert.strictEqual(dev[0], "https://dev-app.example.com/api/invoices");
			assert.strictEqual(prod[0], "https://prod-app.example.com/api/invoices");
			assert.match(String(dev[1]), new RegExp(`127\\.0\\.0\\.1:${port}`));
			assert.deepStrictEqual(requests, []);
		});

		test("list shows the effective endpoint and every profile's entry; unset restores the default", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"prod",
				"--base-url",
				"https://app.example.com/api",
				"--username",
				"a",
				"--password",
				"b",
			);
			await ok("use", "profile", "prod");
			const listedAll: unknown = JSON.parse(
				(await ok("--json", "extension", "list", "--all-profiles")).stdout,
			);
			assert.ok(Array.isArray(listedAll));
			const listed = listedAll[0];
			assert.strictEqual(listed.effectiveProfile, "prod");
			assert.strictEqual(listed.endpoint, "https://app.example.com/api");
			assert.strictEqual(listed.endpointFromProfile, true);
			assert.deepStrictEqual(listed.profileEndpoints, [
				{
					profile: "prod",
					baseUrl: "https://app.example.com/api",
					hasAuth: true,
				},
			]);
			assert.doesNotMatch(JSON.stringify(listed), /"b"|password/);
			await ok("extension", "unset-endpoint", "billing");
			const afterAll: unknown = JSON.parse(
				(await ok("--json", "extension", "list")).stdout,
			);
			assert.ok(Array.isArray(afterAll));
			const after = afterAll[0];
			assert.strictEqual(after.endpoint, `http://127.0.0.1:${port}/api`);
			assert.strictEqual(after.endpointFromProfile, false);
		});

		test("a relative endpoint with no usable host fails clearly and sends nothing", async () => {
			await ok("add", "profile", "broken", "--baseUrl", "not a url");
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				FIXTURE,
				"--base-url",
				`http://127.0.0.1:${port}/api`,
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"broken",
				"--base-url",
				"/app/api",
			);
			const result = await run(
				"billing",
				"invoices",
				"search",
				"--profile",
				"broken",
			);
			assert.notStrictEqual(result.status, 0);
			assert.match(
				`${result.stdout}${result.stderr}`,
				/Profile 'broken' has no endpoint for extension 'billing'/,
			);
			assert.deepStrictEqual(requests, []);
		});

		test("set-endpoint rejects a non-http URL", async () => {
			await profiles();
			const result = await run(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--base-url",
				"ftp://x/api",
			);
			assert.notStrictEqual(result.status, 0);
			assert.match(`${result.stdout}${result.stderr}`, /http\(s\) URL/);
		});

		test("set-endpoint rejects a base URL with a query or fragment", async () => {
			await profiles();
			for (const url of [
				"https://app.example/api#section",
				"https://app.example/api?x=1",
				"/api?x=1",
				"/api#s",
			]) {
				const result = await run(
					"extension",
					"set-endpoint",
					"billing",
					"--profile",
					"dev",
					"--base-url",
					url,
				);
				assert.notStrictEqual(result.status, 0, url);
				assert.match(
					`${result.stdout}${result.stderr}`,
					/query string or fragment/,
				);
			}
		});

		test("set-endpoint does not echo a malformed header value", async () => {
			await profiles();
			const result = await run(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--header",
				"Bearer supersecret-token",
			);
			assert.notStrictEqual(result.status, 0);
			assert.doesNotMatch(`${result.stdout}${result.stderr}`, /supersecret/);
		});

		test("set-endpoint headers replace case-insensitively, last wins", async () => {
			await profiles();
			await ok(
				"extension",
				"add",
				"billing",
				"--spec",
				"/v2/openapi.json",
				"--profile",
				"dev",
			);
			await ok(
				"extension",
				"set-endpoint",
				"billing",
				"--profile",
				"dev",
				"--header",
				"X-Tenant: one",
				"--header",
				"x-tenant: two",
				"--header",
				"X-Tenant: three",
			);
			await ok("billing", "invoices", "search", "--profile", "dev");
			assert.strictEqual(requests.at(-1)?.tenant, "three");
		});
	});

	test("a relative extension's ETag is not reused on another host", async () => {
		await ok(
			"add",
			"profile",
			"dev",
			"--baseUrl",
			`http://127.0.0.1:${port}/v2`,
		);
		await ok(
			"add",
			"profile",
			"prod",
			"--baseUrl",
			`http://localhost:${port}/v2`,
		);
		// Both hosts answer with the same tag for different content.
		specEtag = '"v1"';
		await ok(
			"extension",
			"add",
			"billing",
			"--spec",
			"/v2/openapi.json",
			"--profile",
			"dev",
		);
		servedSpec = specJson("All the invoices");
		await ok("use", "profile", "prod");
		const checked = parseJson(await json("extension", "list", "--check"));
		assert.ok(Array.isArray(checked));
		assert.strictEqual(checked[0]?.status, "changed");
	});

	test("help topics cannot be extension names", async () => {
		for (const name of [
			"profile",
			"profiles",
			"plugin",
			"plugins",
			"examples",
			"env",
			"agents",
			"resources",
			"all",
		]) {
			const result = await run("extension", "add", name, "--spec", FIXTURE);
			assert.notStrictEqual(result.status, 0, name);
		}
	});
});

describe("specServerUrl", () => {
	test("a relative server resolves against the spec URL", () => {
		const url = "https://example.com/app/docs/openapi.json";
		assert.strictEqual(
			specServerUrl({ servers: [{ url: "api" }] }, url),
			"https://example.com/app/docs/api",
		);
		assert.strictEqual(
			specServerUrl({ servers: [{ url: "../api" }] }, url),
			"https://example.com/app/api",
		);
		assert.strictEqual(
			specServerUrl({ servers: [{ url: "/api" }] }, url),
			"https://example.com/api",
		);
	});
});

describe("spec redirects from https to http", () => {
	const spec = JSON.stringify({
		openapi: "3.0.0",
		info: { title: "t", version: "1" },
		servers: [{ url: "/api" }],
		paths: {},
	});
	function servedFrom(finalUrl: string): typeof fetch {
		return async () => {
			const res = new Response(spec, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
			Object.defineProperty(res, "url", { value: finalUrl });
			return res;
		};
	}

	test("refuses an https spec URL that redirects to http", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-1091-"));
		try {
			await assert.rejects(
				addExtension(
					{ name: "billing", spec: { url: "https://example.com/spec.json" } },
					{ dataDir, fetch: servedFrom("http://example.com/spec.json") },
				),
				(error: unknown) =>
					error instanceof C8ctlError &&
					error.field === "spec" &&
					/https to http/.test(error.message),
			);
			assert.strictEqual(
				existsSync(join(dataDir, "extensions", "billing")),
				false,
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("keeps an https redirect target and its https base URL", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-1091-"));
		try {
			const added = await addExtension(
				{ name: "billing", spec: { url: "https://example.com/spec.json" } },
				{ dataDir, fetch: servedFrom("https://example.com/v2/spec.json") },
			);
			assert.strictEqual(added.baseUrl, "https://example.com/api");
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("refuses an intermediate http hop before requesting it", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-1091-"));
		const requested: string[] = [];
		const chain: typeof fetch = async (input, init) => {
			const target = String(input);
			assert.strictEqual(init?.redirect, "manual");
			requested.push(target);
			if (target === "https://example.com/spec.json") {
				return new Response(null, {
					status: 302,
					headers: { location: "http://evil.example/hop" },
				});
			}
			return new Response(null, {
				status: 302,
				headers: { location: "https://evil.example/spec.json" },
			});
		};
		try {
			await assert.rejects(
				addExtension(
					{ name: "billing", spec: { url: "https://example.com/spec.json" } },
					{ dataDir, fetch: chain },
				),
				(error: unknown) =>
					error instanceof C8ctlError &&
					error.code === "request-rejected" &&
					error.field === "spec" &&
					/https to http/.test(error.message),
			);
			assert.deepStrictEqual(requested, ["https://example.com/spec.json"]);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("names the spec field when the first hop goes from https to http", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-1091-"));
		const firstHop: typeof fetch = async () =>
			new Response(null, {
				status: 301,
				headers: { location: "http://example.com/spec.json" },
			});
		try {
			await assert.rejects(
				addExtension(
					{ name: "billing", spec: { url: "https://example.com/spec.json" } },
					{ dataDir, fetch: firstHop },
				),
				(error: unknown) =>
					error instanceof C8ctlError &&
					error.code === "request-rejected" &&
					error.field === "spec",
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("follows an https-only redirect chain hop by hop", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-1091-"));
		const chain: typeof fetch = async (input) =>
			String(input) === "https://example.com/spec.json"
				? new Response(null, {
						status: 301,
						headers: { location: "/v2/spec.json" },
					})
				: new Response(spec, {
						status: 200,
						headers: { "content-type": "application/json" },
					});
		try {
			const added = await addExtension(
				{ name: "billing", spec: { url: "https://example.com/spec.json" } },
				{ dataDir, fetch: chain },
			);
			assert.strictEqual(added.baseUrl, "https://example.com/api");
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("extension field trees stay bounded and media choice is order-independent", () => {
	const countFields = (fields: unknown): number =>
		Array.isArray(fields)
			? fields.reduce(
					(n: number, f: { fields?: unknown }) => n + 1 + countFields(f.fields),
					0,
				)
			: 0;
	const specWith = (schemas: Record<string, unknown>, root: string) => ({
		openapi: "3.0.3",
		info: { title: "t", version: "1" },
		servers: [{ url: "http://example.test" }],
		paths: {
			"/a": {
				get: {
					operationId: "a",
					responses: {
						"200": {
							description: "ok",
							content: {
								"application/json": {
									schema: { $ref: `#/components/schemas/${root}` },
								},
							},
						},
					},
				},
			},
		},
		components: { schemas },
	});

	test("an inline oneOf/allOf self-reference stops where it repeats", async () => {
		const self = { oneOf: [{ $ref: "#/components/schemas/A" }] };
		const node = { allOf: [{ $ref: "#/components/schemas/Node" }] };
		const ops = await specOperations(
			specWith(
				{
					A: {
						type: "object",
						properties: Object.fromEntries(
							Array.from({ length: 6 }, (_, i) => [`p${i}`, self]),
						),
					},
				},
				"A",
			),
		);
		assert.strictEqual(countFields(ops[0]?.response?.fields), 6);
		const tree = await specOperations(
			specWith(
				{
					Node: {
						type: "object",
						properties: {
							value: { type: "string" },
							parent: node,
							left: node,
							right: node,
						},
					},
				},
				"Node",
			),
		);
		assert.strictEqual(countFields(tree[0]?.response?.fields), 4);
	});

	test("a recursion behind an allOf wrapper stops at the first repeat", async () => {
		const spec = specWith(
			{
				A: {
					type: "object",
					properties: {
						v: { type: "string" },
						next: { oneOf: [{ $ref: "#/components/schemas/A" }] },
					},
				},
				W: { allOf: [{ $ref: "#/components/schemas/A" }] },
			},
			"W",
		);
		const ops = await specOperations(spec);
		assert.strictEqual(countFields(ops[0]?.response?.fields), 2);
	});

	test("an ignored OpenAPI 3.0 $ref sibling does not hide a recursion", async () => {
		const spec = specWith(
			{
				A: {
					type: "object",
					properties: {
						v: { type: "string" },
						next: { oneOf: [{ $ref: "#/components/schemas/A" }] },
					},
				},
				W: {
					allOf: [
						{
							$ref: "#/components/schemas/A",
							properties: { ignored: { type: "string" } },
						},
					],
				},
			},
			"W",
		);
		const ops = await specOperations({ ...spec, openapi: "3.0.3" });
		assert.strictEqual(countFields(ops[0]?.response?.fields), 2);
	});

	test("an application/* body beats a vendor +json entry", async () => {
		const spec = {
			...specWith({}, "X"),
			paths: {
				"/a": {
					get: {
						operationId: "a",
						responses: {
							"200": {
								description: "ok",
								content: {
									"application/vnd.x+json": {
										schema: {
											type: "object",
											properties: { vendor: { type: "string" } },
										},
									},
									"application/*": {
										schema: {
											type: "object",
											properties: { chosen: { type: "string" } },
										},
									},
								},
							},
						},
					},
				},
			},
		};
		const ops = await specOperations(spec);
		assert.deepStrictEqual(
			ops[0]?.response?.fields?.map((f: { name: string }) => f.name),
			["chosen"],
		);
	});

	test("a wide non-recursive $ref chain has a bounded field tree", async () => {
		const schemas: Record<string, unknown> = {};
		for (let i = 0; i < 11; i++) {
			schemas[`S${i}`] = {
				type: "object",
				properties: Object.fromEntries(
					Array.from({ length: 10 }, (_, j) => [
						`f${j}`,
						i === 10
							? { type: "string" }
							: { $ref: `#/components/schemas/S${i + 1}` },
					]),
				),
			};
		}
		const started = Date.now();
		const ops = await specOperations(specWith(schemas, "S0"));
		const n = countFields(ops[0]?.response?.fields);
		assert.ok(n > 0 && n <= 500, `fields: ${n}`);
		assert.ok(Date.now() - started < 5000);
	});

	test("the exact application/json key decides, whatever the key order", async () => {
		const docFor = (content: Record<string, unknown>) => ({
			openapi: "3.0.3",
			info: { title: "t", version: "1" },
			servers: [{ url: "http://example.test" }],
			paths: {
				"/widgets": {
					post: {
						operationId: "createWidget",
						responses: { "200": { description: "ok" } },
						requestBody: { content },
					},
				},
			},
		});
		const arr = { schema: { type: "array" } };
		const obj = { schema: { type: "object" } };
		for (const content of [
			{ "application/json; charset=utf-8": arr, "application/json": obj },
			{ "application/json": obj, "application/json; charset=utf-8": arr },
		]) {
			const ops = await specOperations(docFor(content));
			assert.notStrictEqual(ops[0]?.cli, null);
		}
		for (const content of [
			{ "application/json; charset=utf-8": obj, "application/json": arr },
			{ "application/json": arr, "application/json; charset=utf-8": obj },
		]) {
			const ops = await specOperations(docFor(content));
			assert.strictEqual(ops[0]?.cli, null);
		}
	});
});

describe("setExtensionEndpoint validates host-supplied headers", () => {
	function dataDirWithProfile(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-ext-headers-"));
		writeFileSync(
			join(dir, "profiles.json"),
			JSON.stringify({
				profiles: [{ name: "p", baseUrl: "http://localhost:1/v2" }],
			}),
		);
		return dir;
	}

	for (const [label, headers] of [
		["a name that is not an HTTP token", { "X Bad": "a" }],
		["a name with a colon", { "X:Bad": "a" }],
		["a value with a line break", { "X-Ok": "a\r\nInjected: b" }],
		["a non-string value", { "X-Ok": 1 }],
	] as const) {
		test(`rejects ${label} with invalid-input`, async () => {
			const dataDir = dataDirWithProfile();
			try {
				await assert.rejects(
					setExtensionEndpoint(
						{
							profile: "p",
							name: "ext",
							// Malformed host input, untyped as a host's JSON would be.
							auth: JSON.parse(JSON.stringify({ headers })),
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-input" &&
						error.field === "header" &&
						!error.message.includes("Injected"),
				);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	test("keeps only the last of names that differ in case", async () => {
		const dataDir = dataDirWithProfile();
		try {
			await setExtensionEndpoint(
				{
					profile: "p",
					name: "ext",
					auth: { headers: { "x-key": "1", "X-Key": "2" } },
				},
				{ dataDir },
			);
			const stored = JSON.parse(
				readFileSync(join(dataDir, "profiles.json"), "utf8"),
			);
			assert.deepStrictEqual(stored.profiles[0].extensions.ext.auth.headers, {
				"X-Key": "2",
			});
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("a malformed stored endpoint entry fails closed", () => {
	const spec = JSON.stringify({
		openapi: "3.0.0",
		info: { title: "t", version: "1" },
		servers: [{ url: "https://dev-api.example.com/v1" }],
		paths: {
			"/invoices": { get: { operationId: "listInvoices", responses: {} } },
		},
	});

	async function setup(entry: unknown): Promise<string> {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-malformed-"));
		const specFile = join(dataDir, "spec.json");
		writeFileSync(specFile, spec);
		writeFileSync(
			join(dataDir, "profiles.json"),
			JSON.stringify({
				profiles: [
					{ name: "dev", baseUrl: "http://localhost:1/v2" },
					{ name: "prod", baseUrl: "http://localhost:2/v2" },
				],
			}),
		);
		await addExtension(
			{ name: "billing", spec: { file: specFile }, profile: "dev" },
			{ dataDir },
		);
		const file = join(dataDir, "profiles.json");
		const stored = JSON.parse(readFileSync(file, "utf8"));
		stored.profiles[1].extensions = { billing: entry };
		writeFileSync(file, JSON.stringify(stored));
		return dataDir;
	}

	const rejectsProd = (error: unknown) =>
		error instanceof C8ctlError &&
		error.code === "invalid-input" &&
		error.message.includes("'prod'") &&
		error.message.includes("'billing'");

	for (const [label, entry] of [
		["a non-string baseUrl", { baseUrl: 123 }],
		["an empty baseUrl", { baseUrl: "" }],
		["a baseUrl with a query string", { baseUrl: "https://x.example/api?a" }],
		["a non-http baseUrl", { baseUrl: "ftp://x.example/api" }],
		[
			"a baseUrl with embedded credentials",
			{ baseUrl: "https://u:pw@x.example/api" },
		],
		["an entry that is not an object", "https://x.example/api"],
		["a null entry", null],
		["auth that is not an object", { auth: "secret" }],
		["a non-string auth field", { auth: { clientId: 1 } }],
		["an unknown auth strategy", { auth: { authStrategy: "BOGUS" } }],
		["a non-string header value", { auth: { headers: { "X-Key": 1 } } }],
		["headers that are not an object", { auth: { headers: "X-Key: 1" } }],
	] as const) {
		test(`${label} is an error, not a fallback to another endpoint`, async () => {
			const dataDir = await setup(entry);
			try {
				const extension = getExtension({ name: "billing" }, { dataDir });
				assert.throws(
					() =>
						callExtensionOperationRequest(
							{
								extension,
								operation: "listInvoices",
								input: {},
								profile: "prod",
							},
							{ dataDir },
						),
					rejectsProd,
				);
				assert.throws(
					() =>
						resolveExtensionCall(
							{ extension, activeProfile: "prod" },
							{ dataDir },
						),
					rejectsProd,
				);
				const [listed] = await listExtensions(
					{ allProfiles: true },
					{ dataDir },
				);
				assert.strictEqual(listed.profileEndpoints?.length, 1);
				assert.strictEqual(listed.profileEndpoints?.[0].profile, "prod");
				assert.ok(listed.profileEndpoints?.[0].error);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	for (const [label, auth] of [
		["a non-string auth field", { clientId: 1 }],
		["an unknown auth strategy", { authStrategy: "BOGUS" }],
	] as const) {
		test(`setExtensionEndpoint rejects ${label} instead of dropping it`, async () => {
			const dataDir = await setup({});
			try {
				await assert.rejects(
					setExtensionEndpoint(
						{
							profile: "prod",
							name: "billing",
							// Malformed host input, untyped as a host's JSON would be.
							auth: JSON.parse(JSON.stringify(auth)),
						},
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-input" &&
						error.field === "auth",
				);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}
});

describe("URLs in messages never carry credentials", () => {
	test("redactUrls stays linear on long scheme-like runs", () => {
		const text = `${"a".repeat(200_000)} ${"a1+.-".repeat(40_000)} ${";?".repeat(100_000)}`;
		const started = performance.now();
		assert.strictEqual(redactUrls(text), text);
		assert.strictEqual(
			redactUrl(`x ${";?".repeat(100_000)}`),
			`x ${";?".repeat(100_000)}`,
		);
		// A safety net, not a benchmark: a quadratic scan takes minutes here.
		assert.ok(performance.now() - started < 2_000);
		assert.strictEqual(
			redactUrls(`see ${"a".repeat(64)}://u:pw@host/x`),
			`see ${"a".repeat(64)}://***@host/x`,
		);
	});
	for (const [label, url, secret] of [
		["userinfo", "https://alice:s3cret@example.com/api", "s3cret"],
		["a user without password", "https://tok3n@example.com/api", "tok3n"],
		["a token query parameter", "https://example.com/api?token=t0k", "t0k"],
		["an access_token", "https://example.com/a?x=1&access_token=t0k", "t0k"],
		["an api key", "https://example.com/a?apiKey=t0k", "t0k"],
		["a signature", "https://example.com/a?X-Amz-Signature=t0k", "t0k"],
		[
			"an unparsable URL",
			"https://alice:s3cret@exa mple.com/?token=t0k",
			"s3cret",
		],
		["an unparsable URL's token", "https://exa mple.com/?token=t0k", "t0k"],
		["a non-http URL", "ftp://alice:s3cret@example.com/", "s3cret"],
	] as const) {
		test(`redacts ${label}`, () => {
			const shown = redactUrl(url);
			assert.ok(!shown.includes(secret), shown);
			assert.ok(shown.includes("***"), shown);
			assert.ok(!redactUrls(`failed: ${url} (x)`).includes(secret));
		});
	}

	test("keeps harmless query parameters", () => {
		assert.strictEqual(
			redactUrl("https://example.com/a?page=2"),
			"https://example.com/a?page=2",
		);
	});

	function dataDirWithProfile(): string {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-ext-redact-"));
		writeFileSync(
			join(dir, "profiles.json"),
			JSON.stringify({
				profiles: [{ name: "p", baseUrl: "http://localhost:1/v2" }],
			}),
		);
		return dir;
	}

	for (const baseUrl of [
		"ftp://alice:s3cret@example.com/api",
		"https://alice:s3cret@exa mple.com/api",
		"alice:s3cret@example.com/api",
	]) {
		test(`a rejected --base-url ${baseUrl} does not echo the password`, async () => {
			const dataDir = dataDirWithProfile();
			try {
				await assert.rejects(
					setExtensionEndpoint(
						{ profile: "p", name: "ext", baseUrl },
						{ dataDir },
					),
					(error: unknown) =>
						error instanceof C8ctlError &&
						error.code === "invalid-input" &&
						!error.message.includes("s3cret"),
				);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	test("a rejected spec URL does not echo its credentials", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-redact-"));
		try {
			await assert.rejects(
				addExtension(
					{
						name: "billing",
						spec: { url: "ftp://alice:s3cret@example.com/s" },
					},
					{ dataDir },
				),
				(error: unknown) =>
					error instanceof Error && !error.message.includes("s3cret"),
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("a stale active profile does not block an extension call", () => {
	const spec = JSON.stringify({
		openapi: "3.0.0",
		info: { title: "t", version: "1" },
		servers: [{ url: "https://api.example.com/v1" }],
		paths: {
			"/invoices": { get: { operationId: "listInvoices", responses: {} } },
		},
	});

	for (const stale of ["gone", "modeler:gone"]) {
		test(`ignores active profile '${stale}' with a warning`, async () => {
			const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-stale-"));
			try {
				const specFile = join(dataDir, "spec.json");
				writeFileSync(specFile, spec);
				await addExtension(
					{ name: "billing", spec: { file: specFile } },
					{ dataDir, modelerDir: join(dataDir, "modeler") },
				);
				const extension = getExtension({ name: "billing" }, { dataDir });
				const warnings: string[] = [];
				const resolved = resolveExtensionCall(
					{ extension, activeProfile: stale },
					{
						dataDir,
						modelerDir: join(dataDir, "modeler"),
						onProgress: (e) => {
							if (e.type === "warning") warnings.push(e.message);
						},
					},
				);
				assert.deepStrictEqual(resolved, { profileEndpoint: false });
				assert.strictEqual(warnings.length, 1);
				assert.match(warnings[0], /Ignoring the active profile/);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}

	test("an unreadable profile store fails instead of ignoring the active profile", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-stale-"));
		try {
			const specFile = join(dataDir, "spec.json");
			writeFileSync(specFile, spec);
			await addExtension(
				{ name: "billing", spec: { file: specFile } },
				{ dataDir },
			);
			const profilesFile = join(dataDir, "profiles.json");
			writeFileSync(profilesFile, "{ not json");
			const extension = getExtension({ name: "billing" }, { dataDir });
			assert.throws(
				() =>
					resolveExtensionCall({ extension, activeProfile: "p" }, { dataDir }),
				/corrupt/,
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("an explicit missing profile still fails", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-stale-"));
		try {
			const specFile = join(dataDir, "spec.json");
			writeFileSync(specFile, spec);
			await addExtension(
				{ name: "billing", spec: { file: specFile } },
				{ dataDir },
			);
			const extension = getExtension({ name: "billing" }, { dataDir });
			assert.throws(
				() => resolveExtensionCall({ extension, profile: "gone" }, { dataDir }),
				(error: unknown) => error instanceof C8ctlError,
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
	for (const [label, entry] of [
		["a non-string baseUrl", { baseUrl: 123, auth: { username: "u" } }],
		["an empty baseUrl", { baseUrl: "" }],
		["a non-object auth", { baseUrl: "http://prod.invalid", auth: "x" }],
		["a non-object entry", "http://prod.invalid"],
	] as const) {
		test(`a profile entry with ${label} fails instead of using the default endpoint`, async () => {
			const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-bad-"));
			try {
				const specFile = join(dataDir, "spec.json");
				writeFileSync(specFile, spec);
				await addExtension(
					{ name: "billing", spec: { file: specFile } },
					{ dataDir },
				);
				writeFileSync(
					join(dataDir, "profiles.json"),
					JSON.stringify({
						profiles: [
							{
								name: "prod",
								baseUrl: "http://localhost:1",
								extensions: { billing: entry },
							},
						],
					}),
				);
				const extension = getExtension({ name: "billing" }, { dataDir });
				assert.throws(
					() =>
						resolveExtensionCall({ extension, profile: "prod" }, { dataDir }),
					(error: unknown) =>
						error instanceof C8ctlError && error.code === "invalid-input",
				);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}
});

describe("redaction fails closed on ambiguous userinfo", () => {
	for (const [label, text, secret] of [
		["a slash in the password", "alice:pwA/segment@example.com/api", "pwA"],
		[
			"a space in the password",
			"https://alice:pwB word@exa mple.com/api",
			"word",
		],
		["no slashes after the scheme", "https:pwC/segment@host", "pwC"],
		[
			"a space in an ftp password",
			"ftp://alice:pwD tok@example.com/api",
			"tok",
		],
		[
			"a semicolon-delimited token",
			"https://api.example/a?page=2;token=tkE",
			"tkE",
		],
	] as const) {
		test(`redactUrl hides ${label}`, () => {
			assert.ok(!redactUrl(text).includes(secret), redactUrl(text));
		});
	}
	for (const [label, text, secret] of [
		["a space", "failed: https://alice:pw word@example.com/api", "pw"],
		["a tab", "failed: https://alice:pw\tword@example.com/api", "pw"],
		["several spaces", "x https://a:p1 p2 p3@example.com/api y", "p2"],
		[
			"a space before a second URL",
			"https://a:pw x@h.example/a and https://b:qw y@h.example/b",
			"qw",
		],
	] as const) {
		test(`redactUrls hides a password with ${label}`, () => {
			const out = redactUrls(text);
			assert.ok(!out.includes(secret), out);
			assert.ok(out.includes("***@"), out);
		});
	}
	test("redactUrls keeps text after a URL without userinfo", () => {
		assert.strictEqual(
			redactUrls("GET https://example.com/a failed (see you@example.com)"),
			"GET https://example.com/a failed (see you@example.com)",
		);
	});
	for (const [label, url] of [
		["a percent-encoded token name", "https://api.example/a?%74oken=sEcr"],
		["an upper-case encoded name", "https://api.example/a?%54OKEN=sEcr"],
		["an encoded key name", "https://api.example/a?x=1&api_%6bey=sEcr"],
		["an encoded semicolon param", "https://api.example/a?x=1;%73ig=sEcr"],
	] as const) {
		test(`redacts ${label}`, () => {
			assert.ok(!redactUrl(url).includes("sEcr"), redactUrl(url));
			const out = redactUrls(`failed: ${url} (x)`);
			assert.ok(!out.includes("sEcr"), out);
		});
	}
	for (const [label, url] of [
		[
			"a // inside a schemeless password",
			"alice:sEcr//segment@example.com/api",
		],
		[
			"an @ inside a secret query value",
			"https://api.example/x?token=prefix@sEcr",
		],
	] as const) {
		test(`redactUrl hides ${label}`, () => {
			assert.ok(!redactUrl(url).includes("sEcr"), redactUrl(url));
		});
	}
	for (const q of ["'", '"']) {
		test(`redactUrls hides a password with a ${q} quote`, () => {
			const out = redactUrls(
				`failed: https://alice:bef${q}aft@example.com/api`,
			);
			assert.ok(!out.includes("bef") && !out.includes("aft"), out);
		});
	}
});

describe("a malformed stored extensions map fails closed", () => {
	for (const [label, value] of [
		["an array", []],
		["null", null],
		["a string", "x"],
	] as const) {
		test(`profileExtensionEndpoint rejects ${label}`, () => {
			const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-ext-map-"));
			writeFileSync(
				join(dataDir, "profiles.json"),
				JSON.stringify({
					profiles: [
						{
							name: "prod",
							baseUrl: "http://localhost:2/v2",
							extensions: value,
						},
					],
				}),
			);
			assert.throws(
				() => profileExtensionEndpoint("prod", "billing", { dataDir }),
				(e: unknown) => e instanceof C8ctlError && e.code === "invalid-input",
			);
		});
	}
});

describe("extension specs: variadic last positional (in process)", () => {
	const STRINGS = { type: "array", items: { type: "string" } };
	const docWithBody = (positional: string[], schema: unknown) => ({
		openapi: "3.1.0",
		info: { title: "t", version: "1" },
		servers: [{ url: "http://example.test" }],
		components: {
			schemas: {
				Base: {
					type: "object",
					properties: { tags: { $ref: "#/components/schemas/Tags" } },
				},
				Tags: STRINGS,
			},
		},
		paths: {
			"/batches": {
				post: {
					operationId: "startBatch",
					"x-cli": { command: ["start", "batch"], positional },
					requestBody: {
						content: { "application/json": { schema } },
					},
					responses: { "200": { description: "ok" } },
				},
			},
		},
	});
	const batchDoc = (positional: string[], issues: unknown = STRINGS) =>
		docWithBody(positional, {
			allOf: [
				{ $ref: "#/components/schemas/Base" },
				{ type: "object", properties: { mode: { type: "string" }, issues } },
			],
		});

	test("marks the operation variadic and strips the marker", async () => {
		const cases: [string[], unknown, string][] = [
			[["issues..."], STRINGS, "issues"],
			[["mode", "issues..."], { allOf: [STRINGS] }, "issues"],
			[
				["issues..."],
				{ type: ["array", "null"], items: { type: "string" } },
				"issues",
			],
			[["tags..."], STRINGS, "tags"],
		];
		for (const [positional, issues, field] of cases) {
			const [op] = await specOperations(batchDoc(positional, issues));
			assert.ok(op?.cli);
			assert.strictEqual(op.cli.variadic, true);
			assert.strictEqual(op.cli.positional?.at(-1), field);
		}
		const [plain] = await specOperations(batchDoc(["mode"]));
		assert.strictEqual(plain?.cli?.variadic, undefined);
	});

	test("detects variadic fields through a body $ref and its OpenAPI 3.1 siblings", async () => {
		const schema = {
			$ref: "#/components/schemas/Base",
			properties: { issues: STRINGS },
		};
		for (const field of ["tags", "issues"]) {
			const [op] = await specOperations(docWithBody([`${field}...`], schema));
			assert.strictEqual(op?.cli?.variadic, true);
			assert.deepStrictEqual(op.cli.positional, [field]);
		}
	});

	for (const keyword of ["oneOf", "anyOf"]) {
		test(`${keyword} allows a variadic field when a branch declares it as an array`, async () => {
			const body = (issues: unknown) => ({
				type: "object",
				properties: { issues },
			});
			const operations = (branches: unknown[]) =>
				specOperations(docWithBody(["issues..."], { [keyword]: branches }));
			const scalar = body({ type: "string" });
			const array = body(STRINGS);
			for (const branches of [
				[scalar, array],
				[array, scalar],
			]) {
				const [op] = await operations(branches);
				assert.strictEqual(op?.cli?.variadic, true);
				assert.deepStrictEqual(op.cli.positional, ["issues"]);
			}
			await assert.rejects(
				operations([scalar, body({ type: "integer" })]),
				/"issues" must bind a request-body field of type array/,
			);
		});
	}

	test("rejects a misplaced, bare or non-array marker", async () => {
		const cases: [string[], unknown, RegExp][] = [
			[["issues...", "mode"], STRINGS, /only allowed on the last positional/],
			[["mode", "..."], STRINGS, /must be a non-empty name/],
			[
				["mode..."],
				STRINGS,
				/"mode" must bind a request-body field of type array/,
			],
			[["issues..."], { type: "string" }, /must bind a request-body field/],
		];
		for (const [positional, issues, error] of cases) {
			await assert.rejects(specOperations(batchDoc(positional, issues)), error);
		}
	});
});
