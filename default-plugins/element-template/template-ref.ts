/**
 * Template/BPMN input resolution shared by element-template subcommands.
 *
 * Covers:
 *   - Classifying a `<template>` argument as URL, local path, or OOTB id.
 *   - Loading a template from any of those sources (cache lookup for ids,
 *     fetch/parse for URLs and paths).
 *   - Resolving an id against `.camunda/element-templates/`, then the cache.
 *   - Reading BPMN input from a file path or stdin.
 *   - Extracting `modeler:executionPlatformVersion` from BPMN XML.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve as resolvePath } from "node:path";
import semver from "semver";
import type {} from "../../src/core/runtime.ts";
import {
	findById,
	nudgeIfStale,
	pickVersion,
	requireCachePresent,
} from "./cache.ts";
import {
	getPropertyDetail,
	getSettableProperties,
	isRecord,
	type PropertyDetail,
	parseTemplateJson,
	readFileOrUrl,
	type Template,
	type TemplateGroup,
	type TemplateProperty,
} from "./helpers.ts";
import type { ElementValue } from "./migration/element-values.ts";
import { resolveVendorBundle, type VendorBundle } from "./vendor.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;
const require = createRequire(import.meta.url);

export type BpmnInput = { xml: string; source: string };

export type TemplateRefUrl = { kind: "url"; value: string };
export type TemplateRefPath = { kind: "path"; value: string };
export type TemplateRefId = {
	kind: "id";
	id: string;
	version: number | undefined;
};
export type TemplateRef = TemplateRefUrl | TemplateRefPath | TemplateRefId;

export type LoadedTemplate = {
	template: Template;
	allDetails: PropertyDetail[];
	groupLabelMap: Map<string, string>;
	sourceByDetail: WeakMap<PropertyDetail, TemplateProperty>;
	autoResolvedVersion: boolean;
	engineVersionIgnoredByPinnedVersion: boolean;
};

/**
 * Read BPMN XML from a file path or stdin. Returns null if no input is available.
 *
 * Stdin is consumed via async iteration so a slow upstream writer (e.g.
 * `apply | lint` in a pipeline, or any producer that hasn't flushed yet)
 * is awaited until 'end'. Do not use `readFileSync(0)` here — when stdin
 * is a pipe with no buffered data yet, it throws EAGAIN, which gets
 * swallowed and surfaces as "no input".
 */
export async function readBpmnInput(
	filePath: string | undefined,
): Promise<BpmnInput | null> {
	if (filePath) {
		const resolved = resolvePath(filePath);
		if (!existsSync(resolved)) {
			throw new Error(`File not found: ${filePath}`);
		}
		return { xml: readFileSync(resolved, "utf-8"), source: resolved };
	}

	if (!process.stdin.isTTY) {
		process.stdin.setEncoding("utf-8");
		let xml = "";
		for await (const chunk of process.stdin) {
			xml += chunk;
		}
		if (!xml.trim()) {
			return null;
		}
		return { xml, source: "stdin" };
	}

	return null;
}

/**
 * Classify a template argument as one of:
 *   - { kind: 'url', value }
 *   - { kind: 'path', value }
 *   - { kind: 'id', id, version? }
 *
 * Detection rules (in order):
 *   1. starts with http:// or https://  → URL
 *   2. contains / or \, starts with `.`, or ends with .json → path
 *   3. matches `<id>` or `<id>@<n>`  → id
 */
export function parseTemplateRef(arg: string | undefined): TemplateRef | null {
	if (!arg) {
		return null;
	}
	if (/^http:\/\//.test(arg)) {
		throw new Error(
			`Insecure template URL rejected: ${arg}\n` +
				"Template URLs must use HTTPS to protect credentials and content integrity.",
		);
	}
	if (/^https:\/\//.test(arg)) {
		return { kind: "url", value: arg };
	}
	if (
		arg.includes("/") ||
		arg.includes("\\") ||
		arg.startsWith(".") ||
		arg.toLowerCase().endsWith(".json")
	) {
		return { kind: "path", value: arg };
	}
	const match = arg.match(/^([^@\s]+?)(?:@(\d+))?$/);
	if (!match) {
		return { kind: "path", value: arg };
	}
	return {
		kind: "id",
		id: match[1],
		version: match[2] !== undefined ? Number(match[2]) : undefined,
	};
}

export async function getExecutionPlatformVersion(
	xml: string,
	{ requireCamunda = false }: { requireCamunda?: boolean } = {},
): Promise<string | null> {
	const { BpmnModdle } = await import("bpmn-moddle");
	const moddle = new BpmnModdle();
	try {
		const { rootElement } = await moddle.fromXML(xml);
		const version = rootElement.$attrs?.["modeler:executionPlatformVersion"];
		if (requireCamunda) {
			const attrs = rootElement.$attrs ?? {};
			// XML prefixes are aliases; only the Modeler namespace owns this metadata.
			const metadata = Object.entries(attrs).filter(([name]) => {
				const [prefix, localName] = name.split(":");
				return (
					(localName === "executionPlatform" ||
						localName === "executionPlatformVersion") &&
					attrs[`xmlns:${prefix}`] === "http://camunda.org/schema/modeler/1.0"
				);
			});
			const platforms = metadata.filter(([name]) =>
				name.endsWith(":executionPlatform"),
			);
			const versions = metadata.filter(([name]) =>
				name.endsWith(":executionPlatformVersion"),
			);
			const engineVersion = versions[0]?.[1];
			if (
				platforms.length !== 1 ||
				versions.length !== 1 ||
				platforms[0][1] !== "Camunda Cloud" ||
				typeof engineVersion !== "string" ||
				!/^\d+\.\d+(?:\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?$/.test(
					engineVersion,
				)
			)
				return null;
			return semver.valid(
				/^\d+\.\d+$/.test(engineVersion) ? `${engineVersion}.0` : engineVersion,
			);
		}
		return typeof version === "string" ? version : null;
	} catch {
		return null;
	}
}

/** Zeebe extension elements (by local name) and the attributes holding a binding key and its value. */
const RAW_EXTENSION_VALUES: Record<
	string,
	{ bindingType: string; pairs: [key: string, value: string][] }
> = {
	input: { bindingType: "zeebe:input", pairs: [["target", "source"]] },
	output: { bindingType: "zeebe:output", pairs: [["source", "target"]] },
	header: { bindingType: "zeebe:taskHeader", pairs: [["key", "value"]] },
	property: { bindingType: "zeebe:property", pairs: [["name", "value"]] },
};

/**
 * Values of every element's zeebe extension elements, read with plain
 * bpmn-moddle (without the Zeebe descriptors) so diagnostics raised before
 * the BPMN is imported into the headless modeler, which loads the vendor
 * bundle, can still redact credential overrides. It covers all elements, not
 * only the selected ones, so it errs towards redacting more.
 */
export async function rawExtensionValues(xml: string): Promise<ElementValue[]> {
	const { BpmnModdle } = await import("bpmn-moddle");
	// XML that does not parse yields no values; the modeler import reports it.
	const rootElement = await new BpmnModdle()
		.fromXML(xml)
		.then((r) => r.rootElement)
		.catch(() => undefined);
	const values: ElementValue[] = [];
	const seen = new Set<object>();
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (!isRecord(node) || seen.has(node)) return;
		seen.add(node);
		const type = typeof node.$type === "string" ? node.$type : "";
		// Typed BPMN elements are capitalised (bpmn:Property); generic extension
		// elements keep the lower-case local name of the XML.
		const extension = RAW_EXTENSION_VALUES[type.slice(type.indexOf(":") + 1)];
		for (const [key, value] of extension?.pairs ?? []) {
			const k = node[key];
			const v = node[value];
			if (typeof k === "string" && typeof v === "string")
				values.push({
					bindingType: extension.bindingType,
					key: k,
					value: v,
					isFeel: v.startsWith("="),
				});
		}
		for (const [key, child] of Object.entries(node)) {
			if (key === "$children" || !key.startsWith("$")) visit(child);
		}
	};
	visit(rootElement);
	return values;
}

/** Missing constraints retain legacy eligibility; malformed declarations do not. */
export function isEngineCompatible(
	template: unknown,
	engineVersion: string,
): boolean {
	if (!isRecord(template)) return false;
	if (!("engines" in template)) return true;
	if (!isRecord(template.engines)) return false;
	if (!("camunda" in template.engines)) return true;
	const range = template.engines.camunda;
	return (
		typeof range === "string" &&
		range.trim() !== "" &&
		semver.validRange(range) !== null &&
		semver.satisfies(engineVersion, range)
	);
}

/**
 * Walk the moddle tree returned by bpmn-moddle and check whether any element
 * carries the given `id`. Used by the dry-run path to surface "element not
 * found" before reporting a successful preview.
 */
// Structural guard: an object we can index for tree traversal. Mirrors the
// previous `typeof node === "object" && node !== null` check (arrays included)
// so `containsId` can read properties without an `as` cast.
function isTraversable(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function containsId(node: unknown, id: string, seen: Set<object>): boolean {
	if (!isTraversable(node)) return false;
	if (seen.has(node)) return false;
	seen.add(node);
	const record = node;
	if (record.id === id) return true;
	for (const key of Object.keys(record)) {
		if (key.startsWith("$")) continue;
		const value = record[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				if (containsId(item, id, seen)) return true;
			}
		} else if (containsId(value, id, seen)) {
			return true;
		}
	}
	return false;
}

export async function elementExistsInBpmn(
	xml: string,
	elementId: string,
): Promise<boolean> {
	const { BpmnModdle } = await import("bpmn-moddle");
	const moddle = new BpmnModdle();
	const { rootElement } = await moddle.fromXML(xml);
	return containsId(rootElement, elementId, new Set<object>());
}

export async function readTemplateFromPathOrUrl(
	input: string,
): Promise<Template> {
	const content = await readFileOrUrl(input);
	return parseTemplateJson(content);
}

/**
 * Directories searched for local templates, nearest first — the walk mirrors
 * Desktop Modeler's ElementTemplatesProvider
 * (https://github.com/camunda/camunda-modeler/blob/main/app/lib/config/providers/ElementTemplatesProvider.js):
 * `.camunda/element-templates` in `startDir` and every ancestor up to and
 * including the filesystem root, then `resources/element-templates` in the
 * Modeler's user-data dir.
 */
function localTemplateDirs(startDir: string): string[] {
	const dirs: string[] = [];
	for (let dir = resolvePath(startDir); ; dir = dirname(dir)) {
		dirs.push(join(dir, ".camunda", "element-templates"));
		if (dirname(dir) === dir) break;
	}
	dirs.push(join(c8ctl.getModelerDataDir(), "resources", "element-templates"));
	return dirs;
}

type LocalTemplateEntry = { template: unknown; file: string };

/** Follows symlinks, like the Modeler's glob; a dangling one is skipped. */
function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Read every `**\/*.json` under `dirs`, in order; a file holds one template or
 * an array. As in the Modeler, a missing or unreadable directory is skipped
 * but a malformed file is an error.
 */
function readLocalTemplates(
	dirs: string[],
	{ skipMalformed = false }: { skipMalformed?: boolean } = {},
): LocalTemplateEntry[] {
	const result: LocalTemplateEntry[] = [];
	for (const dir of dirs) {
		let files: string[];
		try {
			files = readdirSync(dir, { recursive: true, withFileTypes: true })
				.filter((e) => e.name.toLowerCase().endsWith(".json"))
				.map((e) => join(e.parentPath, e.name))
				.filter(isFile)
				.sort();
		} catch {
			continue;
		}
		for (const file of files) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(file, "utf-8"));
			} catch (error) {
				if (skipMalformed) continue;
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`template ${file} parse error: ${message}`);
			}
			for (const template of Array.isArray(parsed) ? parsed : [parsed]) {
				result.push({ template, file });
			}
		}
	}
	return result;
}

/**
 * Validate templates with bpmn-js-element-templates' Cloud validator — the
 * `elementTemplatesLoader` of `CloudElementTemplatesCoreModule`, the same
 * path the Modeler loads templates through: schema validation, and a
 * duplicate id+version keeps the first (nearest) one. Rejected templates are
 * reported as warnings, as the Modeler reports them without aborting.
 */
function validateLocalTemplates(
	id: string,
	entries: LocalTemplateEntry[],
): Template[] {
	const {
		Modeler,
		CloudElementTemplatesCoreModule,
		ZeebeModdleExtension,
		HeadlessTextRendererModule,
	}: VendorBundle = require(resolveVendorBundle());
	const modeler = new Modeler({
		additionalModules: [
			HeadlessTextRendererModule,
			CloudElementTemplatesCoreModule,
		],
		moddleExtensions: { zeebe: ZeebeModdleExtension },
	});
	const fileOf = new Map(entries.map((e) => [e.template, e.file]));
	const logger = c8ctl.getLogger();
	modeler.get("eventBus").on("elementTemplates.errors", (event) => {
		const errors =
			isRecord(event) && Array.isArray(event.errors) ? event.errors : [];
		const duplicates: unknown[] = [];
		for (const error of errors) {
			const file = isRecord(error) ? fileOf.get(error.template) : undefined;
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("already used")) {
				duplicates.push(isRecord(error) ? error.template : undefined);
				continue;
			}
			logger.warn(
				`Ignoring element template${file ? ` in ${file}` : ""}: ${message}`,
			);
		}
		// One line per run: a copy of every version is common, e.g. a bundle
		// beside the versioned files.
		if (duplicates.length > 0) {
			const versions = duplicates.flatMap((t) =>
				isRecord(t) && t.version !== undefined ? [String(t.version)] : [],
			);
			logger.warn(
				`Ignoring ${duplicates.length} element template(s) for ${id} whose id and version are already used (${versions.join(", ")}); the nearest one wins.`,
			);
		}
	});
	modeler
		.get("elementTemplatesLoader")
		.setTemplates(entries.map((e) => e.template));
	return modeler.get("elementTemplates").getAll(id) ?? [];
}

/**
 * Every local template with `id`, from the directories in `localTemplateDirs`
 * merged into one pool (no nearest-directory-wins fallback) and validated.
 * Only templates with the requested id are validated, so an unrelated invalid
 * template doesn't produce noise.
 */
export function findLocalTemplates(startDir: string, id: string): Template[] {
	const entries = readLocalTemplates(localTemplateDirs(startDir)).filter(
		(e) => isRecord(e.template) && e.template.id === id,
	);
	return entries.length === 0 ? [] : validateLocalTemplates(id, entries);
}

/**
 * Whether any local template file declares `id` at `version`, before
 * validation. Validation only drops templates, so `false` means
 * `findLocalTemplates` cannot yield that version either, and the caller can
 * skip loading the validator.
 */
export function hasLocalTemplateVersion(
	startDir: string,
	id: string,
	version: number | string,
): boolean {
	return readLocalTemplates(localTemplateDirs(startDir)).some(
		({ template }) =>
			isRecord(template) &&
			template.id === id &&
			Number(template.version) === Number(version),
	);
}

/**
 * Local templates declaring one of `ids`, before validation, so a diagnostic
 * raised before the validator loads can still redact their credentials.
 * Malformed properties and groups are dropped rather than trusted.
 */
export function unvalidatedLocalTemplates(
	startDir: string,
	ids: string[],
): Template[] {
	const isProperty = (value: unknown): value is TemplateProperty =>
		isRecord(value) &&
		(value.binding === undefined ||
			(isRecord(value.binding) &&
				Object.values(value.binding).every((v) => typeof v === "string")));
	const isGroup = (value: unknown): value is TemplateGroup =>
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.label === "string";
	// Malformed files are skipped: their errors are raised by validation,
	// which then needs these templates to redact them.
	return readLocalTemplates(localTemplateDirs(startDir), {
		skipMalformed: true,
	}).flatMap(({ template }) =>
		isRecord(template) &&
		typeof template.id === "string" &&
		ids.includes(template.id) &&
		Array.isArray(template.properties)
			? [
					{
						id: template.id,
						properties: template.properties.filter(isProperty),
						groups: Array.isArray(template.groups)
							? template.groups.filter(isGroup)
							: undefined,
					},
				]
			: [],
	);
}

type TemplatePickOptions = {
	executionPlatformVersion?: string | null;
	/**
	 * Unpinned picks consider only `isEngineCompatible` versions (strict:
	 * a malformed `engines.camunda` is incompatible), as `update` requires.
	 */
	requireEngineCompatibility?: boolean;
};

/**
 * Pick `ref`'s version from `candidates`: a pinned version must match
 * exactly; otherwise the highest engine-compatible version wins.
 */
function pickTemplate(
	candidates: Template[],
	ref: TemplateRefId,
	{
		executionPlatformVersion,
		requireEngineCompatibility = false,
	}: TemplatePickOptions,
): Template | null {
	const eligible =
		requireEngineCompatibility && ref.version === undefined
			? candidates.filter((template) =>
					isEngineCompatible(template, executionPlatformVersion ?? ""),
				)
			: candidates;
	return pickVersion(eligible, {
		version: ref.version,
		executionPlatformVersion: requireEngineCompatibility
			? undefined
			: executionPlatformVersion,
	});
}

/**
 * Resolve an `<id>[@<v>]` reference: a project-local template (searched from
 * `searchDir` upward, see `findLocalTemplates`) wins, otherwise the OOTB
 * cache. The version is picked once over the merged local pool with the same
 * rules as for the cache, so local and OOTB resolution agree. Only the
 * fallback touches the cache, so a local hit works with a cold cache. Every
 * subcommand that takes an id goes through here.
 */
export async function resolveTemplateId(
	ref: TemplateRefId,
	{
		searchDir = process.cwd(),
		localTemplates,
		...options
	}: TemplatePickOptions & {
		searchDir?: string;
		/** Preloaded `findLocalTemplates(searchDir, ref.id)`. */
		localTemplates?: Template[];
		/** Reads the cache contents in place of `templates.json`, on a local miss only. */
		loadTemplates?: () => Template[];
	} = {},
): Promise<Template> {
	return (
		pickTemplate(
			localTemplates ?? findLocalTemplates(searchDir, ref.id),
			ref,
			options,
		) ?? resolveOotbTemplate(ref, options)
	);
}

/**
 * Resolve an `<id>[@<v>]` reference to a single template object using the
 * local cache, bootstrapping if needed. `executionPlatformVersion` (from the
 * BPMN file) drives version selection when no explicit version is pinned.
 */
export async function resolveOotbTemplate(
	ref: TemplateRefId,
	{
		executionPlatformVersion,
		requireEngineCompatibility = false,
		loadTemplates,
	}: {
		executionPlatformVersion?: string | null;
		requireEngineCompatibility?: boolean;
		/** Reads the cache contents in place of `templates.json`. */
		loadTemplates?: () => Template[];
	} = {},
): Promise<Template> {
	const logger = c8ctl.getLogger();
	requireCachePresent();
	nudgeIfStale(logger);

	const candidates = loadTemplates
		? loadTemplates().filter((t) => t.id === ref.id)
		: findById(ref.id);
	if (candidates.length === 0) {
		throw new Error(
			`Element template '${ref.id}' not found. Run 'c8ctl element-template sync' to refresh the cache, ` +
				"or use 'c8ctl element-template search <query>' to find an id.",
		);
	}

	const picked = pickTemplate(candidates, ref, {
		executionPlatformVersion,
		requireEngineCompatibility,
	});
	if (!picked) {
		if (ref.version !== undefined) {
			const known = candidates
				.map((t) => t.version)
				.filter((v): v is number => Number.isFinite(Number(v)))
				.sort((a, b) => Number(a) - Number(b));
			const available =
				known.length > 0
					? `Available: ${known.join(", ")}.`
					: "No known versions in cache.";
			throw new Error(
				`Element template '${ref.id}' has no version ${ref.version}. ${available}`,
			);
		}
		const available = candidates
			.map((t) => {
				const versionLabel = Number.isFinite(Number(t.version))
					? String(t.version)
					: "unversioned";
				return `${versionLabel} (${t.engines?.camunda || "any"})`;
			})
			.join(", ");
		throw new Error(
			`Element template '${ref.id}' has no version compatible with execution platform ` +
				`${executionPlatformVersion}. Available: ${available}.`,
		);
	}
	return picked;
}

/**
 * Load and parse a template (OOTB id, local path, or URL), and produce the
 * derived views the inspect subcommands need: settable property details,
 * a group id→label map, and a side-table from detail → source property.
 *
 * The side-table preserves access to the raw schema-shaped property for
 * JSON projection without leaking the back-reference into the detail
 * itself. Required because two distinct properties can share the same
 * `binding.name` + type (template authors use it for operation-conditional
 * duplicates), so we can't recover identity from the detail's name+type
 * tuple.
 */
export async function loadTemplate(
	templateArg: string,
	{
		executionPlatformVersion,
	}: { executionPlatformVersion?: string | null } = {},
): Promise<LoadedTemplate> {
	const ref = parseTemplateRef(templateArg);
	if (!ref) {
		throw new Error("Missing template argument.");
	}
	let template: Template;
	let engineVersionIgnoredByPinnedVersion = false;
	if (ref.kind === "id") {
		engineVersionIgnoredByPinnedVersion =
			ref.version !== undefined && Boolean(executionPlatformVersion);
		template = await resolveTemplateId(ref, {
			executionPlatformVersion:
				ref.version === undefined ? executionPlatformVersion : undefined,
		});
	} else {
		template = await readTemplateFromPathOrUrl(ref.value);
	}

	const settable = getSettableProperties(template.properties);
	const groupLabelMap = new Map(
		(template.groups ?? []).map((g) => [g.id, g.label]),
	);
	const sourceByDetail = new WeakMap<PropertyDetail, TemplateProperty>();
	const allDetails = settable.map((p) => {
		const detail = getPropertyDetail(p, groupLabelMap);
		sourceByDetail.set(detail, p);
		return detail;
	});
	// `autoResolvedVersion` is true when the user gave an OOTB id without
	// pinning `@<n>` and we picked the latest. The info card surfaces
	// this as a dim parenthetical on the Version row instead of a
	// separate stderr warning.
	return {
		template,
		allDetails,
		groupLabelMap,
		sourceByDetail,
		// Only mark "auto-resolved latest" when no engine constraint was
		// provided; with --engine-version we resolve the latest compatible
		// version, which is not necessarily the absolute latest.
		autoResolvedVersion:
			ref.kind === "id" &&
			ref.version === undefined &&
			!executionPlatformVersion,
		engineVersionIgnoredByPinnedVersion,
	};
}
