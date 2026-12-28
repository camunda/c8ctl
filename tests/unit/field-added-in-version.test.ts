/**
 * Field-level `addedInVersion`: the spec's `x-properties-added-in-version`
 * reaches the catalogue's body flags and response tree, `--help` and
 * `catalog` show it, and a command warns when it uses a field that is newer
 * than the target cluster.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { apiDetailJson } from "../../src/framework/index.ts";
import {
	type ApiSpecOperation,
	bodyFieldDisplay,
	bodyFieldSegments,
	bodyFieldVersionsForDisplay,
	createApiCatalog,
	isVersionNewer,
	versionedInputs,
	withSpecMetadataDocs,
} from "../../src/utils/index.ts";
import { c8WithEnv, parseJson } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const SCHEMAS = {
	WidgetRequest: {
		type: "object",
		required: ["name"],
		properties: {
			name: { type: "string" },
			colour: { type: "string" },
			shape: { $ref: "#/components/schemas/Shape" },
			parts: { type: "array", items: { $ref: "#/components/schemas/Part" } },
		},
		"x-properties-added-in-version": [
			{ propertyName: "name", addedInVersionOverride: "8.6" },
			{ propertyName: "colour", addedInVersion: "8.10" },
		],
	},
	Shape: {
		type: "object",
		properties: { sides: { type: "integer" } },
		"x-properties-added-in-version": [
			{ propertyName: "sides", addedInVersion: "8.9" },
		],
	},
	Part: {
		type: "object",
		properties: { label: { type: "string" }, size: { type: "integer" } },
		"x-properties-added-in-version": [
			// Not newer than the operation (8.7): implied, so left out.
			{ propertyName: "label", addedInVersion: "8.7" },
			{ propertyName: "size", addedInVersion: "8.12" },
		],
	},
};

const OPERATION: ApiSpecOperation & {
	requestBodySchemaRef: string;
	successResponseSchemaRef: string;
	parameters: unknown[];
} = {
	operationId: "createWidget",
	path: "/widgets",
	method: "POST",
	eventuallyConsistent: false,
	vendorExtensions: { "x-added-in-version": "8.7" },
	hasRequestBody: true,
	queryParams: [{ name: "dryRunMode", required: false }],
	parameters: [
		{
			name: "dryRunMode",
			in: "query",
			schema: { type: "boolean", "x-added-in-version": "8.11" },
		},
	],
	optionalTenantIdInBody: false,
	optionalTenantIdsInBody: false,
	requestBodyContentTypes: ["application/json"],
	requestBodySchemaRef: "WidgetRequest",
	successResponseSchemaRef: "WidgetRequest",
	cli: {
		resource: "widget",
		verb: "create",
		command: ["widget", "create"],
		aliases: [],
		audience: "public",
		positional: [],
	},
};

describe("field-level addedInVersion in the catalog", () => {
	const [op] = withSpecMetadataDocs([OPERATION], SCHEMAS);
	const catalog = createApiCatalog({
		namespace: "test-api",
		operations: [op],
		versionProduct: "Camunda",
	});
	const [command] = catalog.commands();

	test("body fields (nested too) and parameters carry versions; responses do not", () => {
		assert.deepStrictEqual(
			op.requestBodyFields?.map((f) => [f.name, f.addedInVersion]),
			[
				["name", "8.6"],
				["colour", "8.10"],
				["shape", undefined],
				["parts", undefined],
			],
		);
		const shape = op.requestBodyFields?.find((f) => f.name === "shape");
		assert.strictEqual(shape?.fields?.[0]?.addedInVersion, "8.9");
		// Response trees leave the versions out.
		const response = op.response?.fields?.find((f) => f.name === "shape");
		assert.strictEqual(response?.fields?.[0]?.name, "sides");
		assert.strictEqual(response?.fields?.[0]?.addedInVersion, undefined);
		assert.strictEqual(op.parameterDocs?.[0]?.addedInVersion, "8.11");
	});

	test("body flags and the command keep the field versions", () => {
		assert.deepStrictEqual(
			command.bodyFlags.map((f) => [f.flag, f.addedInVersion]),
			[
				["name", "8.6"],
				["colour", "8.10"],
				["shape", undefined],
				["parts", undefined],
			],
		);
		// Nested fields by JSON Pointer; a nested field not newer than the
		// operation or its versioned ancestor is implied, so left out.
		assert.deepStrictEqual(command.bodyFieldVersions, {
			"/name": "8.6",
			"/colour": "8.10",
			"/shape/sides": "8.9",
			"/parts/size": "8.12",
		});
	});

	test("operation JSON help keeps nested field versions", () => {
		assert.deepStrictEqual(
			apiDetailJson(command).nestedBodyFieldsAddedInVersion,
			{ "shape.sides": "8.9", "parts.size": "8.12" },
		);
	});

	test("versionedInputs lists only the used fields that state a version", () => {
		assert.deepStrictEqual(
			versionedInputs(command, {
				query: { dryRunMode: "true" },
				body: { colour: "red", shape: {} },
			}),
			[
				{ label: "--dryRunMode", addedInVersion: "8.11" },
				{ label: "body field 'colour'", addedInVersion: "8.10" },
			],
		);
		// Nested objects and array items are checked too, each path once.
		assert.deepStrictEqual(
			versionedInputs(command, {
				query: {},
				body: {
					shape: { sides: 3 },
					parts: [{ label: "a" }, { size: 1 }, { size: 2 }],
				},
			}),
			[
				{ label: "body field 'shape.sides'", addedInVersion: "8.9" },
				{ label: "body field 'parts.size'", addedInVersion: "8.12" },
			],
		);
		assert.deepStrictEqual(versionedInputs(command, { query: {} }), []);
		// A nested field's name at the top level is not that field.
		assert.deepStrictEqual(
			versionedInputs(command, { query: {}, body: { sides: 3 } }),
			[],
		);
	});

	test("versionedInputs checks query parameters bound to positionals", () => {
		const bound = {
			...command,
			positionals: ["code", "id"],
			params: [
				...command.params,
				{ name: "code", in: "query", required: false, addedInVersion: "8.12" },
				{ name: "id", in: "path", required: false, addedInVersion: "8.12" },
				{ name: "id", in: "query", required: false, addedInVersion: "8.12" },
			],
		} satisfies typeof command;
		assert.deepStrictEqual(
			versionedInputs(bound, { query: {}, params: { code: "x", id: "1" } }),
			[{ label: "<code>", addedInVersion: "8.12" }],
		); // An omitted positional is an own key with the value undefined.
		assert.deepStrictEqual(
			versionedInputs(bound, {
				query: {},
				params: { code: undefined, id: "1" },
			}),
			[],
		);
	});

	test("versionedInputs checks body fields bound to positionals", () => {
		const bound = {
			...command,
			positionals: ["name"],
			bodyFieldVersions: { "/name": "8.12" },
		} satisfies typeof command;
		assert.deepStrictEqual(
			versionedInputs(bound, { query: {}, params: { name: "x" } }),
			[{ label: "body field 'name'", addedInVersion: "8.12" }],
		);
		// Listed once when --body sets it too; omitted positionals are skipped.
		assert.deepStrictEqual(
			versionedInputs(bound, {
				query: {},
				params: { name: "x" },
				body: { name: "y" },
			}),
			[{ label: "body field 'name'", addedInVersion: "8.12" }],
		);
		assert.deepStrictEqual(
			versionedInputs(bound, { query: {}, params: { name: undefined } }),
			[],
		);
	});

	test("versionedInputs checks body-bound positionals but not path/query bindings as body", () => {
		const bound = {
			...command,
			positionals: ["name", "code", "tagId"],
			params: [
				{
					name: "code",
					in: "query",
					required: false,
					addedInVersion: "8.12",
				},
				{
					name: "tagId",
					in: "path",
					required: true,
					addedInVersion: "8.12",
				},
			],
			bodyFieldVersions: {
				"/name": "8.11",
				"/code": "8.13",
				"/tagId": "8.14",
			},
		} satisfies typeof command;
		assert.deepStrictEqual(
			versionedInputs(bound, {
				query: {},
				params: { name: "red", code: "filter", tagId: "7" },
			}),
			[
				{ label: "<code>", addedInVersion: "8.12" },
				{ label: "body field 'name'", addedInVersion: "8.11" },
			],
		);
	});

	test("a dotted property name and a nested field keep their own versions", () => {
		const schemas = {
			DottedRequest: {
				type: "object",
				properties: {
					"a.b": { type: "integer" },
					a: { $ref: "#/components/schemas/Inner" },
					"x/y": { type: "integer" },
					"t~u": { type: "integer" },
				},
				"x-properties-added-in-version": [
					{ propertyName: "a.b", addedInVersion: "8.11" },
					{ propertyName: "x/y", addedInVersion: "8.13" },
					{ propertyName: "t~u", addedInVersion: "8.14" },
				],
			},
			Inner: {
				type: "object",
				properties: { b: { type: "integer" } },
				"x-properties-added-in-version": [
					{ propertyName: "b", addedInVersion: "8.12" },
				],
			},
		};
		const [dottedOp] = withSpecMetadataDocs(
			[
				{
					...OPERATION,
					operationId: "createDotted",
					requestBodySchemaRef: "DottedRequest",
					successResponseSchemaRef: "DottedRequest",
				},
			],
			schemas,
		);
		const [built] = createApiCatalog({
			namespace: "test-api",
			operations: [dottedOp],
			versionProduct: "Camunda",
		}).commands();
		assert.deepStrictEqual(built.bodyFieldVersions, {
			"/a.b": "8.11",
			"/a/b": "8.12",
			"/x~1y": "8.13",
			"/t~0u": "8.14",
		});
		const dotted = { ...built, positionals: [] } satisfies typeof command;
		assert.deepStrictEqual(
			versionedInputs(dotted, {
				query: {},
				body: { "a.b": 1, a: { b: 2 }, "x/y": 3, "t~u": 4 },
			}),
			[
				{ label: `body field '["a.b"]'`, addedInVersion: "8.11" },
				{ label: "body field 'a.b'", addedInVersion: "8.12" },
				{ label: "body field 'x/y'", addedInVersion: "8.13" },
				{ label: "body field 't~u'", addedInVersion: "8.14" },
			],
		);
		assert.deepStrictEqual(
			versionedInputs(dotted, { query: {}, body: { a: { b: 2 } } }),
			[{ label: "body field 'a.b'", addedInVersion: "8.12" }],
		);
		assert.deepStrictEqual(
			versionedInputs(dotted, { query: {}, body: { "a.b": 1 } }),
			[{ label: `body field '["a.b"]'`, addedInVersion: "8.11" }],
		);
		assert.deepStrictEqual(
			bodyFieldVersionsForDisplay(dotted.bodyFieldVersions ?? {}),
			{
				'["a.b"]': "8.11",
				"a.b": "8.12",
				"x/y": "8.13",
				"t~u": "8.14",
			},
		);
		// Help labels: the nested field under its displayed path; the top-level
		// dotted name is a body flag, so help lists it with the flags instead;
		// names that cannot be flags (`/`, `~`) stay in the nested list.
		const detail = apiDetailJson({ ...dotted, addedInVersion: "8.6" });
		assert.deepStrictEqual(
			"nestedBodyFieldsAddedInVersion" in detail
				? detail.nestedBodyFieldsAddedInVersion
				: undefined,
			{ "a.b": "8.12", "x/y": "8.13", "t~u": "8.14" },
		);
		assert.strictEqual(bodyFieldDisplay("/a/b.c/d"), 'a["b.c"].d');
		assert.deepStrictEqual(bodyFieldSegments("/a~1b/~0c"), ["a/b", "~c"]);
	});

	test("isVersionNewer compares on the segments the field names", () => {
		assert.strictEqual(isVersionNewer("8.10", "8.9.3"), true);
		assert.strictEqual(isVersionNewer("8.10", "8.10.0-SNAPSHOT"), false);
		assert.strictEqual(isVersionNewer("8.9", "8.10.1"), false);
		assert.strictEqual(isVersionNewer("8.10", "9.0.0"), false);
		assert.strictEqual(isVersionNewer("8.10", "unknown"), undefined);
	});
});

describe("field-level addedInVersion through the CLI", () => {
	let server: Server;
	let baseUrl = "";
	let gatewayVersion = "8.9.0";
	const urls: string[] = [];
	let dataDir = "";

	before(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-field-version-"));
		server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				urls.push(`${req.method} ${req.url}`);
				res.setHeader("content-type", "application/json");
				if (req.url?.endsWith("/topology")) {
					res.end(
						JSON.stringify({
							brokers: [],
							clusterSize: 1,
							partitionsCount: 1,
							replicationFactor: 1,
							gatewayVersion,
							lastCompletedChangeId: "-1",
						}),
					);
					return;
				}
				res.statusCode = 204;
				res.end();
			});
		});
		const port = await listenOnLoopback(server);
		baseUrl = `http://127.0.0.1:${port}/v2`;
	});

	after(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dataDir, { recursive: true, force: true });
	});

	const env = () => ({
		CAMUNDA_BASE_URL: baseUrl,
		CAMUNDA_AUTH_STRATEGY: "NONE",
		CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
		CAMUNDA_SDK_VALIDATION: "none",
		C8CTL_DATA_DIR: dataDir,
	});

	test("--help shows the version of each body field", async () => {
		const r = await c8WithEnv(env(), "cluster-api", "job", "update", "--help");
		assert.strictEqual(r.status, 0, r.stderr);
		assert.match(
			r.stdout,
			/--jobLeaseToken <string> {2}string {2}\(Camunda 8\.10\+\)/,
		);
		// A nested field shows under its body field.
		assert.match(r.stdout, /^ {8}changeset\.priority {2}\(Camunda 8\.10\+\)$/m);
	});

	test("--help --json and catalog carry the field versions", async () => {
		const help = await c8WithEnv(
			env(),
			"cluster-api",
			"job",
			"update",
			"--help",
			"--json",
		);
		assert.strictEqual(help.status, 0, help.stderr);
		assert.match(
			help.stdout,
			/"name":\s?"jobLeaseToken",[^}]*"addedInVersion":\s?"8\.10"/,
		);
		assert.match(help.stdout, /"name":\s?"jobLeaseToken"/);
		const catalog = await c8WithEnv(env(), "cluster-api", "catalog");
		assert.strictEqual(catalog.status, 0, catalog.stderr);
		const entries = parseJson(catalog);
		const commands =
			entries && typeof entries === "object" && "commands" in entries
				? entries.commands
				: undefined;
		assert.ok(Array.isArray(commands));
		const update = commands.find(
			(c: { operationId?: string }) => c.operationId === "updateJob",
		);
		assert.strictEqual(update?.bodyFieldsAddedInVersion?.jobLeaseToken, "8.10");
		assert.strictEqual(
			update?.bodyFieldsAddedInVersion?.["changeset.priority"],
			"8.10",
		);
		assert.match(
			help.stdout,
			/"nestedBodyFieldsAddedInVersion":\s?\{[^}]*"changeset\.priority":\s?"8\.10"/,
		);
	});

	test("a field newer than the cluster warns; a current one does not", async () => {
		const args = [
			"cluster-api",
			"job",
			"update",
			"1",
			"--changeset",
			"{}",
			"--jobLeaseToken",
			"t",
		];
		gatewayVersion = "8.9.0";
		const old = await c8WithEnv(env(), ...args);
		assert.strictEqual(old.status, 0, old.stderr);
		assert.match(
			old.stdout + old.stderr,
			/body field 'jobLeaseToken' needs Camunda 8\.10 or later; the cluster runs 8\.9\.0/,
		);

		gatewayVersion = "8.9.0";
		const nested = await c8WithEnv(
			env(),
			"cluster-api",
			"job",
			"update",
			"1",
			"--changeset",
			'{"priority":5}',
		);
		assert.strictEqual(nested.status, 0, nested.stderr);
		assert.match(
			nested.stdout + nested.stderr,
			/body field 'changeset\.priority' needs Camunda 8\.10 or later; the cluster runs 8\.9\.0/,
		);

		gatewayVersion = "8.10.0";
		const current = await c8WithEnv(env(), ...args);
		assert.strictEqual(current.status, 0, current.stderr);
		assert.doesNotMatch(current.stdout + current.stderr, /needs Camunda/);
	});

	test("version warnings sanitize escape sequences from the topology version", async () => {
		gatewayVersion = "8.9.0\u001b]52;c;clipboard\u0007";
		const result = await c8WithEnv(
			env(),
			"cluster-api",
			"job",
			"update",
			"1",
			"--jobLeaseToken",
			"t",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout + result.stderr, /cluster runs 8\.9\.0/);
		assert.ok(!(result.stdout + result.stderr).includes("\u001b"));
		assert.ok(!(result.stdout + result.stderr).includes("\u0007"));
	});

	test("a command that uses no versioned field does not probe the cluster", async () => {
		urls.length = 0;
		const r = await c8WithEnv(
			env(),
			"cluster-api",
			"job",
			"update",
			"1",
			"--changeset",
			"{}",
		);
		assert.strictEqual(r.status, 0, r.stderr);
		assert.ok(!urls.some((u) => u.endsWith("/topology")), urls.join(", "));
	});
});

describe("body-flag nullability of cached field trees", () => {
	test("a field tree states nullable; one cached without it stays unknown", () => {
		const [op] = withSpecMetadataDocs([OPERATION], SCHEMAS);
		assert.ok(
			op.requestBodyFields?.every((f) => typeof f.nullable === "boolean"),
		);
		const legacy = {
			...op,
			requestBodyFields: op.requestBodyFields?.map(
				({ nullable: _, ...f }) => f,
			),
		};
		const [fresh] = createApiCatalog({
			namespace: "test-api",
			operations: [op],
		}).commands();
		const [cached] = createApiCatalog({
			namespace: "test-api",
			operations: [legacy],
		}).commands();
		assert.strictEqual(
			fresh.bodyFlags.find((f) => f.flag === "colour")?.nullable,
			false,
		);
		// Unknown nullability: the flag keeps accepting null, as before.
		assert.ok(cached.bodyFlags.every((f) => f.nullable === undefined));
	});
});
