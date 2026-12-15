/**
 * The spec adapter of runtime extensions: an OpenAPI 3.x document (JSON or
 * YAML) in, the operations the generic command catalogue
 * (`createApiCatalog`) reads out.
 *
 * Command names come from `computeCliNaming` in `camunda-schema-bundler`,
 * the rule the SDKs' spec metadata and d8ctl use, so an extension gets the
 * same commands in c8ctl as in d8ctl: `x-cli.command`, aliases, positionals
 * and `x-cli.exclude` are honoured, and collisions are resolved the same way.
 * The bundler is loaded only when a spec is adapted (`extension add` and
 * `update`); running an extension's commands reads the cached result.
 */

import { C8ctlError, isRecord } from "../core/index.ts";
import type {
	ApiParamDoc,
	ApiResponseShape,
	ApiSchemaField,
	ApiSpecOperation,
} from "../utils/index.ts";

const HTTP_METHODS = [
	"get",
	"post",
	"put",
	"patch",
	"delete",
	"head",
	"options",
	"trace",
] as const;

type Json = Record<string, unknown>;

function invalidSpec(message: string, cause?: unknown): C8ctlError {
	return new C8ctlError("invalid-spec", message, {
		...(cause !== undefined && { cause }),
	});
}

/**
 * Parse an OpenAPI document from text: JSON, or YAML (a superset of JSON).
 *
 * @throws {C8ctlError} `invalid-spec` when it is neither, or not OpenAPI 3.
 */
export async function parseSpecDocument(text: string): Promise<Json> {
	let doc: unknown;
	let jsonError: unknown;
	try {
		doc = JSON.parse(text);
	} catch (error) {
		// Not JSON: try YAML, which also covers flow mappings such as
		// `{openapi: 3.0.3, paths: {}}` that start like JSON but are not.
		jsonError = error;
	}
	if (jsonError !== undefined) {
		const { parse } = await import("yaml");
		try {
			doc = parse(text);
		} catch (error) {
			const looksJson = text.trimStart().startsWith("{");
			const cause = looksJson ? jsonError : error;
			throw invalidSpec(
				`The spec is neither JSON nor valid YAML: ${cause instanceof Error ? cause.message : String(cause)}`,
				cause,
			);
		}
	}
	if (!isRecord(doc)) {
		throw invalidSpec("The spec is not an OpenAPI document (not an object).");
	}
	const version = doc.openapi;
	if (typeof version !== "string" || !version.startsWith("3.")) {
		throw invalidSpec(
			"The spec is not an OpenAPI 3.x document (no `openapi: 3.x` field).",
		);
	}
	if (!isRecord(doc.paths)) {
		throw invalidSpec("The spec has no `paths`.");
	}
	return doc;
}

/** Follow a local JSON pointer (`#/a/b`) in `doc`. */
function pointer(doc: Json, ref: string): unknown {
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

/** Resolve a `$ref` chain to the object it names (siblings of a ref are dropped). */
function deref(doc: Json, node: unknown): Json | undefined {
	let current = node;
	const seen = new Set<string>();
	while (isRecord(current) && typeof current.$ref === "string") {
		if (seen.has(current.$ref)) {
			throw invalidSpec(`Cyclic reference ${current.$ref}`);
		}
		seen.add(current.$ref);
		current = pointer(doc, current.$ref);
	}
	return isRecord(current) ? current : undefined;
}

/** Top-level body property names of a schema (through `$ref`, `allOf`, `oneOf`, `anyOf`). */
function bodyFields(
	doc: Json,
	schema: unknown,
	out: Set<string>,
	visiting: Set<unknown>,
): void {
	if (!isRecord(schema) || visiting.has(schema)) return;
	visiting.add(schema);
	if (typeof schema.$ref === "string") {
		bodyFields(doc, pointer(doc, schema.$ref), out, visiting);
	}
	if (isRecord(schema.properties)) {
		for (const name of Object.keys(schema.properties)) out.add(name);
	}
	for (const key of ["allOf", "oneOf", "anyOf"]) {
		const list = schema[key];
		if (Array.isArray(list)) {
			for (const s of list) bodyFields(doc, s, out, visiting);
		}
	}
}

/** How deep a schema field tree goes before it stops. */
const MAX_SCHEMA_DEPTH = 8;

/** An object schema's properties and required names, merged through `$ref`, `allOf`, `oneOf`, `anyOf`. */
interface ObjectShape {
	properties: Map<string, unknown>;
	required: Set<string>;
}

/** A schema with its `$ref`s followed; `refs` collects the refs passed. */
function resolveSchema(
	doc: Json,
	schema: unknown,
	refs: string[],
): Json | undefined {
	let current = schema;
	while (isRecord(current) && typeof current.$ref === "string") {
		if (refs.includes(current.$ref)) return undefined;
		refs.push(current.$ref);
		current = pointer(doc, current.$ref);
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
		collectObject(doc, pointer(doc, schema.$ref), shape, required, done);
		// OpenAPI 3.0 ignores keywords beside `$ref`; 3.1 applies them too.
		if (!refSiblingsApply(doc)) return;
	}
	if (isRecord(schema.properties)) {
		for (const [name, prop] of Object.entries(schema.properties)) {
			if (!shape.properties.has(name)) shape.properties.set(name, prop);
		}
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
function schemaType(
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
	if (isRecord(s.properties) || Array.isArray(s.allOf)) return "object";
	const variants: unknown = Array.isArray(s.oneOf) ? s.oneOf : s.anyOf;
	if (Array.isArray(variants)) {
		const types = new Set(
			variants.map((v) => {
				const r = resolveSchema(doc, v, []);
				return r ? schemaType(doc, r, visiting) : "object";
			}),
		);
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
function schemaFields(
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
	const shape: ObjectShape = { properties: new Map(), required: new Set() };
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
		return {
			name,
			type: resolved ? schemaType(doc, resolved) : "object",
			required: shape.required.has(name),
			...(description && { description: description.trim() }),
			...(fields && fields.length > 0 && { fields }),
		};
	});
}

/**
 * The JSON media entry of a content map that applies to a sent
 * `application/json` body, independent of key order: an exact
 * `application/json` key, then `application/json` with parameters, then
 * `application/*`, then the any-type range; ties go to the first key in
 * sorted order. `undefined` when no key matches.
 */
function bestJsonMedia(content: Json): [string, unknown] | undefined {
	let best: [string, unknown] | undefined;
	let bestRank = 0;
	for (const [type, media] of Object.entries(content).sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		const exact = type.trim().toLowerCase() === "application/json";
		const rank = exact ? 4 : jsonMediaSpecificity(type);
		if (rank > bestRank) {
			bestRank = rank;
			best = [type, media];
		}
	}
	return best;
}

/** The JSON media schema of a content map (`application/json`, else any `+json`). */
function jsonSchemaOf(content: unknown): unknown {
	if (!isRecord(content)) return undefined;
	const pick =
		bestJsonMedia(content) ??
		Object.entries(content)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.find(([t]) => /[/+]json\b/i.test(t));
	return pick && isRecord(pick[1]) ? pick[1].schema : undefined;
}

/** The success (2xx) response shape of an operation, when it has a JSON schema. */
function responseShape(doc: Json, op: Json): ApiResponseShape | undefined {
	if (!isRecord(op.responses)) return undefined;
	const codes = Object.keys(op.responses)
		.filter((c) => /^2(\d\d|XX)$/i.test(c))
		.sort();
	for (const code of codes) {
		const res = deref(doc, op.responses[code]);
		const schema = res ? jsonSchemaOf(res.content) : undefined;
		if (schema === undefined) continue;
		const refs: string[] = [];
		const s = resolveSchema(doc, schema, refs);
		if (!s) continue;
		const fields = schemaFields(doc, schema, [], 0);
		return {
			type: schemaType(doc, s),
			...(fields && fields.length > 0 && { fields }),
		};
	}
	return undefined;
}

/** The documentation of a parameter object. */
function paramDoc(doc: Json, p: Json): ApiParamDoc {
	const schema = resolveSchema(doc, p.schema, []);
	const example =
		p.example ??
		(isRecord(p.examples)
			? Object.values(p.examples)
					.map((e) => (isRecord(e) ? e.value : undefined))
					.find((v) => v !== undefined)
			: undefined) ??
		schema?.example;
	return {
		name: String(p.name),
		in: p.in === "path" ? "path" : "query",
		required: p.in === "path" || p.required === true,
		...(schema && { type: schemaType(doc, schema) }),
		...(typeof p.description === "string" && {
			description: p.description.trim(),
		}),
		...(example !== undefined && { example }),
	};
}

/**
 * Whether a media type is exactly `application/json`, the type the
 * extension command sends its body as. A vendor JSON type
 * (`application/merge-patch+json`) is not: a server requiring it would
 * answer 415 to the `application/json` request.
 */
function jsonMediaSpecificity(type: string): number {
	const base = (type.split(";")[0] ?? "").trim().toLowerCase();
	// A media range (`application/*`, `*/*`) includes `application/json`;
	// OpenAPI applies the most specific matching entry.
	if (base === "application/json") return 3;
	if (base === "application/*") return 2;
	if (base === "*/*") return 1;
	return 0;
}

/** Keywords that describe a schema without restricting its values. */
const ANNOTATION_KEYWORDS = new Set([
	"title",
	"description",
	"$comment",
	"examples",
	"example",
	"default",
	"deprecated",
	"readOnly",
	"writeOnly",
]);

/**
 * Whether a schema accepts every JSON object, so that `not` it rejects
 * every object: `true`, `{}`, or `{ type: "object" }` (alone or among
 * other types) with only annotations beside it.
 */
interface EveryObjectState {
	/** Schemas on the current `acceptsEveryObject` path (cycle guard). */
	visiting: Set<unknown>;
	/** Completed `acceptsEveryObject` results, so shared refs cost linear work. */
	done: Map<unknown, boolean>;
	/** `schemaAcceptsObject`'s path and cache, for nested `not`. */
	acceptsVisiting: Set<unknown>;
	acceptsDone: Map<unknown, boolean>;
}

function acceptsEveryObject(
	doc: Json,
	schema: unknown,
	state: EveryObjectState,
): boolean {
	if (schema === true) return true;
	if (!isRecord(schema) || Array.isArray(schema)) return false;
	const known = state.done.get(schema);
	if (known !== undefined) return known;
	// A cycle proves nothing: treat it as not accepting every object.
	if (state.visiting.has(schema)) return false;
	state.visiting.add(schema);
	try {
		const result = everyObjectAccepted(doc, schema, state);
		state.done.set(schema, result);
		return result;
	} finally {
		state.visiting.delete(schema);
	}
}

function everyObjectAccepted(
	doc: Json,
	schema: Record<string, unknown>,
	state: EveryObjectState,
): boolean {
	const hasRef = typeof schema.$ref === "string";
	if (hasRef) {
		const target = pointer(doc, String(schema.$ref));
		if (!acceptsEveryObject(doc, target, state)) return false;
		// OpenAPI 3.0 ignores keywords beside `$ref`.
		if (!refSiblingsApply(doc)) return true;
	}
	return Object.entries(schema).every(([key, value]) => {
		if (ANNOTATION_KEYWORDS.has(key)) return true;
		if (key === "$ref") return true;
		if (key === "type") {
			return (
				value === "object" || (Array.isArray(value) && value.includes("object"))
			);
		}
		if (key === "allOf") {
			return (
				Array.isArray(value) &&
				value.every((s) => acceptsEveryObject(doc, s, state))
			);
		}
		if (key === "anyOf") {
			return (
				Array.isArray(value) &&
				value.some((s) => acceptsEveryObject(doc, s, state))
			);
		}
		if (key === "oneOf") {
			// Exactly one branch must match: only a single branch is provable.
			return (
				Array.isArray(value) &&
				value.length === 1 &&
				acceptsEveryObject(doc, value[0], state)
			);
		}
		if (key === "additionalProperties") {
			// Only a schema accepting every JSON value (`true`, `{}`) leaves
			// extra properties unrestricted: they may be of any type.
			return acceptsEveryValue(value);
		}
		if (key === "not") {
			// `not X` accepts every object when X accepts none.
			return !schemaAcceptsObject(
				doc,
				value,
				state.acceptsVisiting,
				state.acceptsDone,
			);
		}
		return false;
	});
}

/** Whether a schema accepts every JSON value: `true` or annotations only. */
function acceptsEveryValue(schema: unknown): boolean {
	if (schema === true) return true;
	if (!isRecord(schema) || Array.isArray(schema)) return false;
	return Object.keys(schema).every((key) => ANNOTATION_KEYWORDS.has(key));
}

/**
 * Whether a JSON body schema accepts an object, the only body `--body`
 * builds (it must be a JSON object). A schema without a type accepts one;
 * a composition accepts one when its branches allow it.
 */
function schemaAcceptsObject(
	doc: Json,
	schema: unknown,
	visiting: Set<unknown>,
	done: Map<unknown, boolean> = new Map(),
): boolean {
	if (schema === undefined || schema === true) return true;
	if (!isRecord(schema)) return false;
	// A schema evaluated before (e.g. shared by sibling branches) reuses its
	// result, so shared references cost linear, not exponential, work.
	const known = done.get(schema);
	if (known !== undefined) return known;
	// Only a true cycle (the schema is on the current path) short-circuits.
	if (visiting.has(schema)) return true;
	visiting.add(schema);
	try {
		const result = objectAccepted(doc, schema, visiting, done);
		done.set(schema, result);
		return result;
	} finally {
		visiting.delete(schema);
	}
}

function isPlainObject(value: unknown): boolean {
	return isRecord(value) && !Array.isArray(value);
}

/** Whether keywords beside `$ref` apply (OpenAPI 3.1 and later). */
function refSiblingsApply(doc: Json): boolean {
	const version = typeof doc.openapi === "string" ? doc.openapi : "";
	return !/^3\.0(\.|$)/.test(version) && !version.startsWith("2");
}

function objectAccepted(
	doc: Json,
	schema: Record<string, unknown>,
	visiting: Set<unknown>,
	done: Map<unknown, boolean>,
): boolean {
	if (typeof schema.$ref === "string") {
		if (!schemaAcceptsObject(doc, pointer(doc, schema.$ref), visiting, done)) {
			return false;
		}
		// OpenAPI 3.0 ignores keywords beside `$ref`; 3.1 applies them too.
		if (!refSiblingsApply(doc)) return true;
	}
	// `enum` and `const` restrict the value even without a `type`.
	if (Array.isArray(schema.enum) && !schema.enum.some(isPlainObject)) {
		return false;
	}
	if ("const" in schema && !isPlainObject(schema.const)) return false;
	const type = schema.type;
	if (typeof type === "string" && type !== "object") return false;
	if (Array.isArray(type) && !type.includes("object")) return false;
	// `not` rejects objects when the negated schema accepts any object.
	if (
		"not" in schema &&
		acceptsEveryObject(doc, schema.not, {
			visiting: new Set(),
			done: new Map(),
			acceptsVisiting: visiting,
			acceptsDone: done,
		})
	) {
		return false;
	}
	const all = schema.allOf;
	if (
		Array.isArray(all) &&
		!all.every((s) => schemaAcceptsObject(doc, s, visiting, done))
	) {
		return false;
	}
	for (const key of ["oneOf", "anyOf"]) {
		const list = schema[key];
		if (
			Array.isArray(list) &&
			list.length > 0 &&
			!list.some((s) => schemaAcceptsObject(doc, s, visiting, done))
		) {
			return false;
		}
	}
	return true;
}

/**
 * Whether the extension command can send an operation's request body: it
 * sends no body, or a JSON object as `application/json` (or a media range
 * that includes it: `application/*`, or the any-type range). A body the
 * operation offers only as another media type (multipart, form, XML,
 * binary, text) or whose JSON schema is not an object (an array, a
 * string) cannot be built from `--body`; such an operation gets no command.
 */
export function requestBodyIsSupported(doc: Json, op: Json): boolean {
	if (op.requestBody === undefined) return true;
	const body = deref(doc, op.requestBody);
	if (!body || !isRecord(body.content)) return body?.required !== true;
	const entries = Object.entries(body.content);
	if (entries.length === 0) return body.required !== true;
	// OpenAPI selects the most specific entry that matches the sent type.
	const pick = bestJsonMedia(body.content);
	if (!pick) return false;
	const best = pick[1];
	return schemaAcceptsObject(
		doc,
		isRecord(best) ? best.schema : undefined,
		new Set(),
	);
}

/** One operation of the document, before naming. */
interface RawOperation {
	operationId: string;
	method: string;
	path: string;
	summary?: string;
	description?: string;
	pathParams: string[];
	queryParams: { name: string; required: boolean }[];
	bodyFields: string[];
	requestBodyContentTypes: string[];
	hasRequestBody: boolean;
	/** Whether the command can send the request body (see `requestBodyIsSupported`). */
	bodySupported: boolean;
	vendorExtensions?: Record<string, unknown>;
	parameterDocs: ApiParamDoc[];
	requestBodyFields?: ApiSchemaField[];
	response?: ApiResponseShape;
}

function collectOperations(doc: Json): RawOperation[] {
	const ops: RawOperation[] = [];
	const paths = isRecord(doc.paths) ? doc.paths : {};
	for (const [path, rawItem] of Object.entries(paths)) {
		// A path must start with '/': otherwise it would extend the server's
		// host (`.attacker.test/x`) and send credentials elsewhere.
		if (!path.startsWith("/")) continue;
		const item = deref(doc, rawItem);
		if (!item) continue;
		const itemParams = Array.isArray(item.parameters) ? item.parameters : [];
		for (const method of HTTP_METHODS) {
			const op = item[method];
			if (!isRecord(op)) continue;
			const opParams = Array.isArray(op.parameters) ? op.parameters : [];
			// An operation parameter overrides a path item one with the same (in, name).
			const merged = new Map<string, Json>();
			for (const raw of [...itemParams, ...opParams]) {
				const p = deref(doc, raw);
				if (!p || typeof p.name !== "string") continue;
				merged.set(`${String(p.in)}\0${p.name}`, p);
			}
			const pathParams: string[] = [];
			const queryParams: { name: string; required: boolean }[] = [];
			const parameterDocs: ApiParamDoc[] = [];
			for (const p of merged.values()) {
				const name = String(p.name);
				if (p.in === "path") pathParams.push(name);
				else if (p.in === "query") {
					queryParams.push({ name, required: p.required === true });
				} else continue;
				parameterDocs.push(paramDoc(doc, p));
			}
			const contentTypes: string[] = [];
			const fields = new Set<string>();
			const body = op.requestBody ? deref(doc, op.requestBody) : undefined;
			if (body && isRecord(body.content)) {
				for (const [type, media] of Object.entries(body.content)) {
					contentTypes.push(type);
					if (isRecord(media)) bodyFields(doc, media.schema, fields, new Set());
				}
			}
			const bodySchema = body ? jsonSchemaOf(body.content) : undefined;
			const requestBodyFields =
				bodySchema !== undefined
					? schemaFields(doc, bodySchema, [], 0)
					: undefined;
			const response = responseShape(doc, op);
			const vendorExtensions = Object.fromEntries(
				Object.entries(op).filter(([k]) => k.startsWith("x-")),
			);
			ops.push({
				operationId:
					typeof op.operationId === "string" && op.operationId !== ""
						? op.operationId
						: `${method}_${path}`,
				method,
				path,
				...(typeof op.summary === "string" && { summary: op.summary }),
				...(typeof op.description === "string" && {
					description: op.description,
				}),
				pathParams,
				queryParams,
				bodyFields: [...fields].sort(),
				requestBodyContentTypes: contentTypes,
				hasRequestBody: op.requestBody !== undefined,
				bodySupported: requestBodyIsSupported(doc, op),
				...(Object.keys(vendorExtensions).length > 0 && { vendorExtensions }),
				parameterDocs,
				...(requestBodyFields && { requestBodyFields }),
				...(response && { response }),
			});
		}
	}
	return ops;
}

/**
 * The shape of every spec-derived word that becomes a command word, a
 * positional or a flag name. These words are written into shell completion
 * scripts, so a word with shell syntax (`$(…)`, quotes, spaces) would run
 * as code there: an operation with such a word gets no command.
 */
export const SAFE_CLI_WORD = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Whether every command word, positional and query name of an operation is safe. */
export function cliWordsAreSafe(
	cli: {
		readonly command: readonly string[];
		readonly aliases: readonly (readonly string[])[];
		readonly positional: readonly string[];
	},
	queryParams: readonly { readonly name: string }[],
): boolean {
	return [
		...cli.command,
		...cli.aliases.flat(),
		...cli.positional,
		...queryParams.map((q) => q.name),
	].every((word) => SAFE_CLI_WORD.test(word));
}

export interface SpecOperationsOptions {
	/** Include operator-audience operations (hidden by default). */
	operator?: boolean;
}

/**
 * The catalogue operations of an OpenAPI document, named with
 * `computeCliNaming`. An operation without a command (`x-cli.exclude`, a
 * method the transport does not send, a request body it cannot build
 * (`requestBodyIsSupported`), or an operator operation without
 * `operator`) has `cli: null`.
 *
 * @throws {C8ctlError} `invalid-spec` for a malformed document or `x-cli`,
 *   or a name collision the naming rule cannot resolve.
 */
export async function specOperations(
	doc: Json,
	options: SpecOperationsOptions = {},
): Promise<ApiSpecOperation[]> {
	const ops = collectOperations(doc);
	const { computeCliNaming } = await import("camunda-schema-bundler");
	let names: ReturnType<typeof computeCliNaming>;
	try {
		names = computeCliNaming(
			ops.map((op) => ({
				operationId: op.operationId,
				method: op.method,
				path: op.path,
				pathParams: op.pathParams,
				queryParams: op.queryParams.map((q) => q.name),
				bodyFields: op.bodyFields,
				bodyContentTypes: op.requestBodyContentTypes,
				...(op.vendorExtensions && { vendorExtensions: op.vendorExtensions }),
			})),
		);
	} catch (error) {
		throw invalidSpec(
			`The spec's operations cannot be named: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
	return ops.map((op, i) => {
		const cli = names[i];
		const visible =
			cli &&
			(options.operator || cli.audience !== "operator") &&
			op.bodySupported &&
			cliWordsAreSafe(cli, op.queryParams);
		return {
			operationId: op.operationId,
			path: op.path,
			method: op.method,
			...(op.summary !== undefined && { summary: op.summary }),
			...(op.description !== undefined && { description: op.description }),
			eventuallyConsistent: false,
			hasRequestBody: op.hasRequestBody,
			queryParams: op.queryParams,
			optionalTenantIdInBody: false,
			optionalTenantIdsInBody: false,
			requestBodyContentTypes: op.requestBodyContentTypes,
			...(op.vendorExtensions && { vendorExtensions: op.vendorExtensions }),
			...(op.parameterDocs.length > 0 && { parameterDocs: op.parameterDocs }),
			...(op.requestBodyFields && {
				requestBodyFields: op.requestBodyFields,
			}),
			...(op.response && { response: op.response }),
			cli: visible
				? {
						resource: cli.resource,
						verb: cli.verb,
						command: cli.command,
						aliases: cli.aliases,
						audience: cli.audience,
						positional: cli.positional,
					}
				: null,
		};
	});
}

/**
 * The spec's API base URL: `servers[0].url` with its variables at their
 * defaults, resolved against the spec URL as OpenAPI defines it.
 *
 * @throws {C8ctlError} `invalid-spec` when the spec declares no server.
 */
export function specServerUrl(doc: Json, specUrl: string): string {
	const servers = Array.isArray(doc.servers) ? doc.servers : [];
	const first: unknown = servers[0];
	if (!isRecord(first) || typeof first.url !== "string" || first.url === "") {
		throw invalidSpec(
			"The spec declares no servers; pass --base-url <url> to say where its API is.",
		);
	}
	let raw = first.url;
	if (isRecord(first.variables)) {
		for (const [name, variable] of Object.entries(first.variables)) {
			const value =
				isRecord(variable) && variable.default !== undefined
					? String(variable.default)
					: "";
			raw = raw.split(`{${name}}`).join(value);
		}
	}
	const strip = (s: string) => s.replace(/\/+$/, "");
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return strip(raw);
	// A relative server resolves against the spec URL (OpenAPI 3: "relative
	// to the location where the OpenAPI document is being served"), so
	// `<app>/docs/openapi.json` + `api` → `<app>/docs/api`.
	return strip(new URL(raw, specUrl).toString());
}
