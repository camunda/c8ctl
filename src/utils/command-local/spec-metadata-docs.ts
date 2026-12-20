/**
 * Maps the SDKs' spec metadata (`./spec-metadata` of
 * `@camunda8/orchestration-cluster-api` and `@camunda8/hub-api`, bundler
 * schemaVersion 2.2.0+) to the catalogue's help data: parameter docs, the
 * top-level request body fields (each a `--<field>` flag) and the success
 * response field tree. The schemas come from the SDK, never a vendored copy.
 */

import { isRecord } from "../../core/index.ts";
import {
	resolveSchema,
	type SpecJson,
	schemaFields,
	schemaType,
	specParamDoc,
	specPointer,
	withoutFieldVersions,
} from "../shared/openapi-schema.ts";
import type {
	ApiParamDoc,
	ApiResponseShape,
	ApiSchemaField,
	ApiSpecOperation,
} from "./api-catalog.ts";

/** The fields of an SDK spec metadata operation this mapping reads. */
export interface SpecMetadataDocsOperation extends ApiSpecOperation {
	readonly parameters?: readonly unknown[];
	readonly requestBodySchemaRef?: string;
	readonly requestBodyUnionRefs?: readonly string[];
	readonly successResponseSchemaRef?: string;
}

const schemaRef = (name: string): SpecJson => ({
	$ref: `#/components/schemas/${name}`,
});

const HTTP_METHODS = new Set([
	"get",
	"put",
	"post",
	"delete",
	"options",
	"head",
	"patch",
	"trace",
]);

/**
 * The inline JSON request body schema of an operation in a raw spec
 * document, keyed by operation id. The bundler's metadata names only a
 * component `$ref` body (`requestBodySchemaRef`); a spec served by a
 * cluster (springdoc) inlines every request body, so those fields are read
 * from the spec itself, against its own components.
 */
export function inlineRequestBodySchemas(spec: unknown): Map<string, SpecJson> {
	const bodies = new Map<string, SpecJson>();
	if (!isRecord(spec) || !isRecord(spec.paths)) return bodies;
	for (const [path, item] of Object.entries(spec.paths)) {
		if (!isRecord(item)) continue;
		for (const [method, operation] of Object.entries(item)) {
			if (!HTTP_METHODS.has(method) || !isRecord(operation)) continue;
			// The bundler names an operation without an `operationId`
			// (or with an empty one) `${method}_${path}`; key it the same way.
			const operationId =
				typeof operation.operationId === "string" &&
				operation.operationId !== ""
					? operation.operationId
					: `${method}_${path}`;
			try {
				let body: unknown = operation.requestBody;
				for (
					let i = 0;
					i < 8 && isRecord(body) && typeof body.$ref === "string";
					i++
				) {
					body = specPointer(spec, body.$ref);
				}
				if (!isRecord(body) || !isRecord(body.content)) continue;
				// Requests send bare `application/json`: prefer it exactly, then a
				// parameterized variant, then a wildcard range that matches it
				// (`application/*`, `*/*`), then a vendor JSON media type.
				const types = Object.keys(body.content);
				const media =
					types.find((m) => m.trim().toLowerCase() === "application/json") ??
					types.find((m) => /^application\/json\s*(?:;|$)/i.test(m)) ??
					types.find((m) => /^application\/\*\s*(?:;|$)/i.test(m.trim())) ??
					types.find((m) => /^\*\/\*\s*(?:;|$)/i.test(m.trim())) ??
					types.find((m) => /^application\/(?:[\w.+-]+\+)?json\b/i.test(m));
				const entry = media === undefined ? undefined : body.content[media];
				if (isRecord(entry) && isRecord(entry.schema)) {
					bodies.set(operationId, entry.schema);
				}
			} catch {
				// An unresolvable body keeps the operation's plain metadata.
			}
		}
	}
	return bodies;
}

/** The help data of one operation, read against the component schemas. */
function operationDocs(
	doc: SpecJson,
	op: SpecMetadataDocsOperation,
	inline?: { spec: SpecJson; bodies: ReadonlyMap<string, SpecJson> },
): {
	parameterDocs?: ApiParamDoc[];
	requestBodyFields?: ApiSchemaField[];
	response?: ApiResponseShape;
} {
	const parameterDocs = (op.parameters ?? [])
		.filter(
			(p): p is SpecJson =>
				isRecord(p) &&
				typeof p.name === "string" &&
				(p.in === "path" || p.in === "query"),
		)
		.map((p) => specParamDoc(doc, p));
	const unionRefs = op.requestBodyUnionRefs ?? [];
	const bodySchema = op.requestBodySchemaRef
		? schemaRef(op.requestBodySchemaRef)
		: unionRefs.length > 0
			? { oneOf: unionRefs.map(schemaRef) }
			: undefined;
	// The bundler picks the first media type with a component `$ref`, even
	// when `application/json` (what requests send) is inline. The raw spec's
	// JSON schema wins whenever it is available.
	const inlineBody = inline?.bodies.get(op.operationId);
	const requestBodyFields =
		inline && inlineBody
			? schemaFields(inline.spec, inlineBody, [], 0)
			: bodySchema
				? schemaFields(doc, bodySchema, [], 0)
				: undefined;
	let response: ApiResponseShape | undefined;
	if (op.successResponseSchemaRef) {
		const ref = schemaRef(op.successResponseSchemaRef);
		const resolved = resolveSchema(doc, ref, []);
		if (resolved) {
			const fields = schemaFields(doc, ref, [], 0);
			const bare = fields && withoutFieldVersions(fields);
			response = {
				type: schemaType(doc, resolved),
				...(bare && bare.length > 0 && { fields: bare }),
			};
		}
	}
	return {
		...(parameterDocs.length > 0 && { parameterDocs }),
		...(requestBodyFields &&
			requestBodyFields.length > 0 && { requestBodyFields }),
		...(response && { response }),
	};
}

/**
 * The operations of an SDK's spec metadata, each with the parameter docs,
 * request body fields and response shape its component schemas give. An
 * operation whose schemas do not resolve keeps its plain metadata.
 */
export function withSpecMetadataDocs(
	operations: readonly SpecMetadataDocsOperation[],
	schemas: Readonly<Record<string, unknown>> | undefined,
	/**
	 * The raw spec the metadata was bundled from: an operation whose request
	 * body is inline (no component `$ref`) takes its body fields from it.
	 */
	spec?: unknown,
): ApiSpecOperation[] {
	const inline = isRecord(spec)
		? { spec, bodies: inlineRequestBodySchemas(spec) }
		: undefined;
	const doc: SpecJson = {
		openapi: "3.0.3",
		components: { schemas: schemas ?? {} },
	};
	return operations.map((op) => {
		try {
			return { ...op, ...operationDocs(doc, op, inline) };
		} catch {
			return op;
		}
	});
}
