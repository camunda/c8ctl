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

/** The help data of one operation, read against the component schemas. */
function operationDocs(
	doc: SpecJson,
	op: SpecMetadataDocsOperation,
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
	const requestBodyFields = bodySchema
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
): ApiSpecOperation[] {
	const doc: SpecJson = {
		openapi: "3.0.3",
		components: { schemas: schemas ?? {} },
	};
	return operations.map((op) => {
		try {
			return { ...op, ...operationDocs(doc, op) };
		} catch {
			return op;
		}
	});
}
