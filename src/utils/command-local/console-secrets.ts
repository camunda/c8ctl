/**
 * The Console operations whose success response carries a one-time secret
 * (a new API client's `clientSecret`, a monitoring client's `password`).
 * Derived from the response schemas in `@camunda8/console-api`'s spec
 * metadata, so an SDK that adds such an operation is covered without a
 * change here. `c8ctl console` requires `--secret-file <path>` on them.
 */

import { specMetadata } from "@camunda8/console-api/spec-metadata";
import { consoleApiCatalog } from "./console-api-catalog.ts";

/** A response field name that holds a secret. */
export const SECRET_FIELD_NAME = /secret|password/i;

type Schema = Record<string, unknown>;

function isSchema(value: unknown): value is Schema {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolve(schema: unknown, schemas: Record<string, unknown>): unknown {
	if (isSchema(schema) && typeof schema.$ref === "string") {
		return schemas[schema.$ref.replace(/^.*\//, "")];
	}
	return schema;
}

/**
 * The top-level string properties of `schema` (following `$ref` and
 * `allOf`) whose name says they hold a secret.
 */
export function secretResponseFields(
	schema: unknown,
	schemas: Record<string, unknown>,
	seen: Set<unknown> = new Set(),
): string[] {
	const s = resolve(schema, schemas);
	if (!isSchema(s) || seen.has(s)) return [];
	seen.add(s);
	const fields: string[] = [];
	if (Array.isArray(s.allOf)) {
		for (const part of s.allOf) {
			fields.push(...secretResponseFields(part, schemas, seen));
		}
	}
	if (isSchema(s.properties)) {
		for (const [name, prop] of Object.entries(s.properties)) {
			const p = resolve(prop, schemas);
			if (SECRET_FIELD_NAME.test(name) && isSchema(p) && p.type === "string") {
				fields.push(name);
			}
		}
	}
	return [...new Set(fields)];
}

const SECRET_FIELDS: ReadonlyMap<string, readonly string[]> = (() => {
	const schemas: Record<string, unknown> = { ...specMetadata.schemas };
	const map = new Map<string, readonly string[]>();
	for (const op of Object.values(specMetadata.operations)) {
		const ref = op.successResponseSchemaRef;
		if (!ref) continue;
		const fields = secretResponseFields({ $ref: ref }, schemas);
		if (fields.length > 0 && op.methodName) map.set(op.methodName, fields);
	}
	return map;
})();

/**
 * The secret response fields of the Console operation whose client method
 * is `method`; empty for an operation that returns no secret.
 */
export function consoleSecretFields(method: string): readonly string[] {
	return SECRET_FIELDS.get(method) ?? [];
}

/** Every Console client method that returns a one-time secret. */
export function consoleSecretOperations(): readonly string[] {
	return [...SECRET_FIELDS.keys()].sort();
}

/** The `console …` commands that return a one-time secret, e.g. `console client create`. */
export function consoleSecretCommands(): string[] {
	return consoleApiCatalog
		.commands()
		.filter((c) => consoleSecretFields(c.clientMethod).length > 0)
		.map((c) => `console ${c.command.join(" ")}`)
		.sort();
}
