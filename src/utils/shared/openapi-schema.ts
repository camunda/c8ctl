/**
 * OpenAPI schema walking shared by the runtime extension adapter
 * (`services/extension-spec.ts`) and the SDK spec metadata catalogues
 * (`command-local/spec-metadata-docs.ts`): parameter docs and request and
 * response field trees from a document holding `#/components/schemas`.
 */

import {
	C8ctlError,
	isRecord,
	redactError,
	redactText,
} from "../../core/index.ts";
import type {
	ApiParamDoc,
	ApiSchemaField,
} from "../command-local/api-catalog.ts";

/** A JSON object of an OpenAPI document. */
export type SpecJson = Record<string, unknown>;
type Json = SpecJson;

/** The `invalid-spec` error of a spec that cannot be read. */
export function invalidSpec(message: string, cause?: unknown): C8ctlError {
	// The message may quote spec text (a `$ref`, a YAML source line): strip
	// terminal control sequences, then redact credentials.
	return new C8ctlError("invalid-spec", redactText(message), {
		...(cause !== undefined && { cause: redactError(cause) }),
	});
}

/** Follow a local JSON pointer (`#/a/b`) in `doc`. */
export function specPointer(doc: Json, ref: string): unknown {
	if (!ref.startsWith("#")) {
		throw invalidSpec(
			`The spec references another document (${ref}); only local references (#/…) are supported. Bundle the spec first.`,
		);
	}
	let node: unknown = doc;
	for (const raw of ref.slice(1).split("/").filter(Boolean)) {
		const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
		if (!isRecord(node) && !Array.isArray(node)) {
			throw invalidSpec(`Unresolvable reference ${ref}`);
		}
		node = Reflect.get(node, key);
		if (node === undefined) throw invalidSpec(`Unresolvable reference ${ref}`);
	}
	return node;
}

/** How deep a schema field tree goes before it stops. */
const MAX_SCHEMA_DEPTH = 8;

/** An object schema's properties and required names, merged through `$ref`, `allOf`, `oneOf`, `anyOf`. */
interface ObjectShape {
	properties: Map<string, unknown>;
	required: Set<string>;
	/** Property versions from `x-properties-added-in-version`, by name. */
	versions: Map<string, string>;
}

/**
 * The versions a schema's `x-properties-added-in-version` gives its
 * properties: a list of `{ propertyName, addedInVersion }` (or
 * `addedInVersionOverride`), as the Camunda spec writes it.
 */
function propertyVersions(schema: Json): [string, string][] {
	const list = schema["x-properties-added-in-version"];
	if (!Array.isArray(list)) return [];
	const out: [string, string][] = [];
	for (const e of list) {
		if (!isRecord(e) || typeof e.propertyName !== "string") continue;
		const v =
			typeof e.addedInVersion === "string"
				? e.addedInVersion
				: typeof e.addedInVersionOverride === "string"
					? e.addedInVersionOverride
					: undefined;
		if (v) out.push([e.propertyName, v]);
	}
	return out;
}

/** The `x-added-in-version` of a property or parameter schema, if any. */
function ownVersion(...schemas: unknown[]): string | undefined {
	for (const s of schemas) {
		if (isRecord(s) && typeof s["x-added-in-version"] === "string") {
			return s["x-added-in-version"];
		}
	}
	return undefined;
}

/** A schema with its `$ref`s followed; `refs` collects the refs passed. */
export function resolveSchema(
	doc: Json,
	schema: unknown,
	refs: string[],
): Json | undefined {
	let current = schema;
	while (isRecord(current) && typeof current.$ref === "string") {
		if (refs.includes(current.$ref)) return undefined;
		refs.push(current.$ref);
		current = specPointer(doc, current.$ref);
	}
	return isRecord(current) ? current : undefined;
}

function collectObject(
	doc: Json,
	schema: unknown,
	shape: ObjectShape,
	required: boolean,
	done: Map<unknown, boolean> = new Map(),
): void {
	if (!isRecord(schema)) return;
	// Each schema is collected once per shape (again only to add its
	// required names): shared references stay linear and cycles end.
	const prior = done.get(schema);
	if (prior === true || (prior === false && !required)) return;
	done.set(schema, required);
	if (typeof schema.$ref === "string") {
		collectObject(doc, specPointer(doc, schema.$ref), shape, required, done);
		// OpenAPI 3.0 ignores keywords beside `$ref`; 3.1 applies them too.
		if (!refSiblingsApply(doc)) return;
	}
	if (isRecord(schema.properties)) {
		for (const [name, prop] of Object.entries(schema.properties)) {
			if (!shape.properties.has(name)) shape.properties.set(name, prop);
		}
	}
	for (const [name, version] of propertyVersions(schema)) {
		if (!shape.versions.has(name)) shape.versions.set(name, version);
	}
	if (required && Array.isArray(schema.required)) {
		for (const r of schema.required)
			if (typeof r === "string") shape.required.add(r);
	}
	if (Array.isArray(schema.allOf)) {
		for (const sub of schema.allOf)
			collectObject(doc, sub, shape, required, done);
	}
	// A union's fields are the fields of any variant; none is required.
	for (const key of ["oneOf", "anyOf"]) {
		const list = schema[key];
		if (Array.isArray(list)) {
			for (const sub of list) collectObject(doc, sub, shape, false, done);
		}
	}
}

/** Computed schema types, per schema object (a schema belongs to one document). */
const typeCache = new WeakMap<object, string>();

/** The JSON type of a resolved schema, e.g. `string`, `object`, `array<integer>`. */
export function schemaType(
	doc: Json,
	s: Json,
	visiting: Set<unknown> = new Set(),
): string {
	const cached = typeCache.get(s);
	if (cached !== undefined) return cached;
	// A schema already on the path (an array of itself) ends the recursion.
	if (visiting.has(s)) return "unknown";
	visiting.add(s);
	const type = computeSchemaType(doc, s, visiting);
	visiting.delete(s);
	typeCache.set(s, type);
	return type;
}

function computeSchemaType(doc: Json, s: Json, visiting: Set<unknown>): string {
	const t = Array.isArray(s.type)
		? s.type.filter((x) => x !== "null")[0]
		: s.type;
	if (t === "array") {
		const items = resolveSchema(doc, s.items, []);
		return `array<${items ? schemaType(doc, items, visiting) : "unknown"}>`;
	}
	if (typeof t === "string") return t;
	if (isRecord(s.properties)) return "object";
	if (Array.isArray(s.allOf)) {
		// A wrapper (`allOf: [{ $ref: Key }]` plus a description) has the
		// type of what it wraps; a merge of objects is an object.
		const types = new Set(
			s.allOf.map((v) => {
				const r = resolveSchema(doc, v, []);
				return r ? schemaType(doc, r, visiting) : "object";
			}),
		);
		// An annotation-only member (`{ description }`) does not restrict
		// the type: `allOf: [{ $ref: Key }, { description }]` is still a Key.
		types.delete("unknown");
		const only = types.size === 1 ? [...types][0] : undefined;
		return only ?? "object";
	}
	const variants: unknown = Array.isArray(s.oneOf) ? s.oneOf : s.anyOf;
	if (Array.isArray(variants)) {
		const types = new Set(
			variants.map((v) => {
				const r = resolveSchema(doc, v, []);
				return r ? schemaType(doc, r, visiting) : "object";
			}),
		);
		// A `{ type: "null" }` variant only makes the value nullable.
		if (types.size > 1) types.delete("null");
		return types.size === 1 ? [...types][0] : "union";
	}
	return "unknown";
}

/** At most this many fields in one operation's field tree (request or response). */
const MAX_SCHEMA_FIELDS = 500;

/** The state of one field tree being built. */
interface FieldTree {
	/** Fields that may still be added. */
	budget: number;
}

/**
 * The fields of an object schema (or of an array's items), as a finite
 * tree: a schema already on the path (through a `$ref` or an inline
 * `allOf`/`oneOf`/`anyOf`), the depth limit or the tree's size limit
 * stops nesting.
 */
export function schemaFields(
	doc: Json,
	schema: unknown,
	refs: readonly string[],
	depth: number,
	tree: FieldTree = { budget: MAX_SCHEMA_FIELDS },
	ancestors: readonly ReadonlySet<unknown>[] = [],
): ApiSchemaField[] | undefined {
	if (depth > MAX_SCHEMA_DEPTH || tree.budget <= 0) return undefined;
	const seen = [...refs];
	const s = resolveSchema(doc, schema, seen);
	if (!s) return undefined;
	const type = schemaType(doc, s);
	if (type.startsWith("array<")) {
		return schemaFields(doc, s.items, seen, depth, tree, ancestors);
	}
	const shape: ObjectShape = {
		properties: new Map(),
		required: new Set(),
		versions: new Map(),
	};
	// The unresolved schema, so 3.1 keywords beside its `$ref` count too.
	const done = new Map<unknown, boolean>();
	collectObject(doc, schema, shape, true, done);
	if (shape.properties.size === 0) return undefined;
	// A node is identified by the schemas that contribute its properties
	// (wrappers without own properties do not count). Repeating an
	// ancestor's exact set is a recursion; a base shared through `allOf`
	// with different siblings, or referenced on its own, is not. A `$ref`
	// whose sibling properties are ignored (OpenAPI 3.0) contributes none.
	const siblingsApply = refSiblingsApply(doc);
	const contributors = new Set(
		[...done.keys()].filter(
			(k) =>
				isRecord(k) &&
				isRecord(k.properties) &&
				(siblingsApply || typeof k.$ref !== "string"),
		),
	);
	const repeats = (a: ReadonlySet<unknown>): boolean =>
		a.size === contributors.size && [...a].every((k) => contributors.has(k));
	if (ancestors.some(repeats)) return undefined;
	const path = [...ancestors, contributors];
	const entries = [...shape.properties].slice(0, Math.max(0, tree.budget));
	tree.budget -= entries.length;
	return entries.map(([name, prop]) => {
		const propRefs = [...seen];
		const resolved = resolveSchema(doc, prop, propRefs);
		const description =
			(isRecord(prop) && typeof prop.description === "string"
				? prop.description
				: undefined) ??
			(resolved && typeof resolved.description === "string"
				? resolved.description
				: undefined);
		const fields = resolved
			? schemaFields(doc, prop, seen, depth + 1, tree, path)
			: undefined;
		const addedInVersion =
			shape.versions.get(name) ?? ownVersion(prop, resolved);
		return {
			name,
			type: resolved ? schemaType(doc, resolved) : "object",
			required: shape.required.has(name),
			// Always stated, so a field tree from before nullability was
			// recorded (no `nullable`) can be told from a non-nullable field.
			nullable: resolved ? schemaNullable(doc, resolved) : prop !== false,
			...(description && { description: description.trim() }),
			...(addedInVersion && { addedInVersion }),
			...(fields && fields.length > 0 && { fields }),
		};
	});
}

/**
 * A field tree without `addedInVersion`. Response trees leave the versions
 * out: they matter for the fields a request sends, and they would make the
 * help of large responses much longer.
 */
export function withoutFieldVersions(
	fields: readonly ApiSchemaField[],
): ApiSchemaField[] {
	// A response tree states only `nullable: true`, as before.
	return fields.map(
		({ addedInVersion: _, fields: nested, nullable, ...f }) => ({
			...f,
			...(nullable === true && { nullable }),
			...(nested && { fields: withoutFieldVersions(nested) }),
		}),
	);
}

/** Completed nullability results per spec document, keyed by schema. */
const nullableMemo = new WeakMap<object, WeakMap<object, boolean>>();

/** Whether a resolved schema also takes JSON `null`. */
export function schemaNullable(doc: Json, s: Json): boolean {
	let memo = nullableMemo.get(doc);
	if (!memo) {
		memo = new WeakMap();
		nullableMemo.set(doc, memo);
	}
	return nullableWalk(doc, s, { visiting: new Set(), memo, cuts: 0 });
}

interface NullableWalk {
	visiting: Set<unknown>;
	memo: WeakMap<object, boolean>;
	/** Times a schema already on the path ended the recursion. */
	cuts: number;
}

function nullableWalk(doc: Json, s: Json, w: NullableWalk): boolean {
	// An enum or const without null refuses it, even beside a null type
	// or `nullable: true`, which only adds null to `type`.
	if (Array.isArray(s.enum) && !s.enum.includes(null)) return false;
	if ("const" in s && s.const !== null) return false;
	if (s.nullable === true) return true;
	if (s.type === "null") return true;
	if (Array.isArray(s.type)) return s.type.includes("null");
	// An OpenAPI 3.1 value constraint: null passes only when listed.
	if ("const" in s) return s.const === null && s.type === undefined;
	if (Array.isArray(s.enum))
		return s.type === undefined && s.enum.includes(null);
	if (s.type !== undefined) return false;
	// An unconstrained schema (`{}` or annotations only) takes any value.
	if (
		!["oneOf", "anyOf", "allOf", "not", "properties", "items"].some(
			(k) => k in s,
		)
	)
		return true;
	const known = w.memo.get(s);
	if (known !== undefined) return known;
	// A schema already on the path ends the recursion.
	if (w.visiting.has(s)) {
		w.cuts++;
		return false;
	}
	w.visiting.add(s);
	const cutsBefore = w.cuts;
	let result = false;
	try {
		const takesNull = (v: unknown): boolean => {
			// Boolean schemas: `true` takes any value, `false` none.
			if (typeof v === "boolean") return v;
			const r = resolveSchema(doc, v, []);
			return r !== undefined && nullableWalk(doc, r, w);
		};
		// null must satisfy a variant and every `allOf` member; an
		// annotation-only member (`{ description }`) takes any value. A
		// schema with neither (`properties`, `items`, `not`) refuses it.
		const variants: unknown = Array.isArray(s.oneOf) ? s.oneOf : s.anyOf;
		const allOf: unknown = s.allOf;
		// `not` takes null when its schema refuses it.
		const hasNot = "not" in s;
		const notOk = !hasNot || !takesNull(s.not);
		// `not` alone does not open a schema that `properties` or
		// `items` already close to null.
		const shaped = "properties" in s || "items" in s;
		result =
			(Array.isArray(variants) ||
				Array.isArray(allOf) ||
				(hasNot && !shaped)) &&
			notOk &&
			(!Array.isArray(variants) || variants.some(takesNull)) &&
			(!Array.isArray(allOf) || allOf.every(takesNull));
	} finally {
		w.visiting.delete(s);
	}
	// A result that depended on a cut recursion depends on the path, so
	// only a result reached without one is kept (under `not` a cut can
	// turn into true, so neither value is safe to keep). Shared branches are
	// then evaluated once, not once per path that reaches them.
	if (w.cuts === cutsBefore) w.memo.set(s, result);
	return result;
}

/** The documentation of a parameter object. */
export function specParamDoc(doc: Json, p: Json): ApiParamDoc {
	const schema = resolveSchema(doc, p.schema, []);
	const example =
		p.example ??
		(isRecord(p.examples)
			? Object.values(p.examples)
					.map((e) => (isRecord(e) ? e.value : undefined))
					.find((v) => v !== undefined)
			: undefined) ??
		schema?.example;
	const addedInVersion = ownVersion(p, p.schema, schema);
	return {
		name: String(p.name),
		in: p.in === "path" ? "path" : "query",
		required: p.in === "path" || p.required === true,
		...(schema && { type: schemaType(doc, schema) }),
		...(typeof p.description === "string" && {
			description: p.description.trim(),
		}),
		...(example !== undefined && { example }),
		...(addedInVersion && { addedInVersion }),
	};
}

/** Whether keywords beside `$ref` apply (OpenAPI 3.1 and later). */
export function refSiblingsApply(doc: Json): boolean {
	const version = typeof doc.openapi === "string" ? doc.openapi : "";
	return !/^3\.0(\.|$)/.test(version) && !version.startsWith("2");
}
