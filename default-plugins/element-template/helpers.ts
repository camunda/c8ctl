/**
 * Helpers for the element-template plugin: --set parsing, file/URL fetching,
 * shared element-template schema types.
 */

import {
	existsSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { resolve as resolvePath } from "node:path";
import semver from "semver";
import type {} from "../../src/core/runtime.ts";
import { maybePrependFeel } from "./migration/binding.ts";

export { maybePrependFeel } from "./migration/binding.ts";
export { globToRegex } from "./migration/plan.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;

/**
 * User-Agent header sent on every outbound HTTP call this plugin makes
 * (connector release listing/bundle downloads and ad-hoc template URL
 * loads),
 * so traffic from c8ctl is attributable in upstream logs.
 */
export const USER_AGENT = `c8ctl-plugin-element-template/${c8ctl.version}`;

/**
 * Subcommands that write the primary payload to stdout (apply, get)
 * must call this once before the first write. Closing the downstream
 * pipe early (e.g. `apply <id> ... | head -c 100`) raises EPIPE on
 * `process.stdout`; without a listener Node treats it as an
 * uncaught 'error' event and crashes with a stack trace. Swallow it
 * and exit cleanly — there's no useful work left to do once the
 * consumer has gone away.
 *
 * Idempotent: the handler is registered at most once per process so
 * repeated calls from different subcommand modules don't accumulate.
 */
let stdoutEpipeInstalled = false;
export function installStdoutEpipeHandler(): void {
	if (stdoutEpipeInstalled) {
		return;
	}
	stdoutEpipeInstalled = true;
	process.stdout.on("error", (err: NodeJS.ErrnoException) => {
		if (err.code === "EPIPE") {
			process.exit(0);
		}
		throw err;
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

export const CONCURRENT_EDIT_MESSAGE =
	"BPMN changed while this command ran; refusing to overwrite concurrent edits.";

/**
 * Overwrite `targetPath` atomically: write to a sibling temp file in
 * the same directory, then `renameSync` over the target. POSIX
 * `rename` is atomic on the same filesystem, so a kill mid-write
 * never destroys the user's BPMN file.
 *
 * Symlinks are resolved once up front and every later step uses the real
 * path, so a link survives and its target receives the new contents. Hard
 * links are not preserved: the target gets a new inode.
 *
 * With `expectedContents`, a target that no longer holds them is not
 * overwritten. With `directWriteFallback` (apply, edit), EXDEV falls back to
 * a direct `writeFileSync`, which covers exotic setups like FUSE mounts.
 * Without it (update), replacement failures MUST leave the original
 * untouched, including EXDEV.
 */
export function atomicOverwriteFile(
	targetPath: string,
	contents: string,
	expectedContents?: string,
	directWriteFallback = false,
): void {
	const target = realpathSync(targetPath);
	const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		writeFileSync(tmp, contents, "utf-8");
		// Recheck after preparing the sibling; external writers can still race rename.
		if (
			expectedContents !== undefined &&
			readFileSync(target, "utf-8") !== expectedContents
		)
			throw new Error(CONCURRENT_EDIT_MESSAGE);
		renameSync(tmp, target);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Best-effort cleanup — the original error is what matters.
		}
		if (directWriteFallback && isRecord(error) && error.code === "EXDEV") {
			if (
				expectedContents !== undefined &&
				readFileSync(target, "utf-8") !== expectedContents
			)
				throw new Error(CONCURRENT_EDIT_MESSAGE);
			writeFileSync(target, contents, "utf-8");
			return;
		}
		throw error;
	}
}

/**
 * Real path of an existing file. Callers pin it before they read, so a
 * retargeted link cannot redirect the later write. A missing path stays as
 * given, so the read reports it as not found.
 */
export function pinFilePath(path: string): string {
	return existsSync(path) ? realpathSync(path) : path;
}

// ---------------------------------------------------------------------------
// Shared element-template schema types
//
// The element-templates JSON schema is documented but not published as TS
// types. We declare only what this plugin reads/writes — fields are
// optional unless the schema mandates them, and unknown values stay
// `unknown` so consumers narrow at the use site.
// ---------------------------------------------------------------------------

export type TemplateBinding = {
	type?: string;
	name?: string;
	key?: string;
	property?: string;
	source?: string;
};

export type TemplateChoice = { value: string; name?: string };

export type TemplateCondition = {
	property?: string;
	equals?: unknown;
	oneOf?: unknown[];
	isActive?: boolean;
	allMatch?: TemplateCondition[];
};

export type TemplateConstraints = {
	notEmpty?: boolean;
	pattern?: { value: string; message?: string };
};

export type TemplateProperty = {
	id?: string;
	type?: string;
	label?: string;
	description?: string;
	binding?: TemplateBinding;
	group?: string;
	optional?: boolean;
	value?: unknown;
	feel?: string;
	choices?: TemplateChoice[];
	condition?: TemplateCondition;
	constraints?: TemplateConstraints;
};

export type TemplateGroup = { id: string; label: string };

export type Template = {
	id?: string;
	name?: string;
	version?: number;
	description?: string;
	documentationRef?: string;
	appliesTo?: string[];
	elementType?: { value: string };
	engines?: { camunda?: string };
	category?: { id?: string; name?: string };
	deprecated?: boolean | { message?: string };
	icon?: { contents?: string };
	groups?: TemplateGroup[];
	keywords?: string[];
	properties: TemplateProperty[];
	metadata?: { upstreamRef?: string } & Record<string, unknown>;
};

export type PropertyDetail = {
	id?: string;
	name: string | null;
	type?: string;
	label?: string;
	description?: string;
	groupId?: string;
	group?: string;
	bindingType?: string;
	bindingShorthand?: string;
	required: boolean;
	feel?: string;
	default?: unknown;
	choices?: { value: string; label?: string }[];
	condition?: TemplateCondition;
	conditionText: string | null;
	pattern?: { value: string; message?: string };
};

export type ParsedSetArg = {
	bindingTypeFilter: string | null;
	name: string;
	value: string;
};

export type ParsedPluginArgs = {
	inPlace: boolean;
	setArgs: string[];
	valuesFile: string | null;
	positionals: string[];
	error: string | null;
};

export type ParsedEngineVersionFlag = {
	engineVersion: string | null;
	rest: string[];
};

// Concrete version forms accepted for --engine-version:
// - x.y
// - x.y.z
// - x.y[-prerelease] / x.y.z[-prerelease]
// Ranges (e.g. ^8.8, >=8.8, 8.8 || 8.9) are intentionally excluded.
const ENGINE_VERSION_PATTERN = /^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/;

// Re-export the host Logger type so call sites in this plugin can refer
// to it without each importing from the host.
import type { Logger } from "../../src/core/logger.ts";

export type { Logger };

// ---------------------------------------------------------------------------
// File / URL fetching
// ---------------------------------------------------------------------------

export function isUrl(input: string): boolean {
	return input.startsWith("https://") || input.startsWith("http://");
}

/**
 * Rewrite a GitHub blob URL to the raw content URL.
 *   https://github.com/<owner>/<repo>/blob/<ref>/<path>
 * → https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>
 */
export function toRawGitHubUrl(url: string): string {
	const match = url.match(
		/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/,
	);
	if (match) {
		const [, owner, repo, rest] = match;
		return `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`;
	}
	return url;
}

export async function readFileOrUrl(input: string): Promise<string> {
	if (input.startsWith("http://")) {
		throw new Error(
			`Insecure template URL rejected: ${input}\n` +
				"Template URLs must use HTTPS to protect credentials and content integrity.",
		);
	}
	if (isUrl(input)) {
		const resolvedUrl = toRawGitHubUrl(input);
		const response = await fetch(resolvedUrl, {
			headers: { "User-Agent": USER_AGENT },
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) {
			throw new Error(
				`Failed to fetch ${resolvedUrl}: HTTP ${response.status}`,
			);
		}
		return response.text();
	}
	const resolved = resolvePath(input);
	if (!existsSync(resolved)) {
		throw new Error(`File not found: ${input}`);
	}
	return readFileSync(resolved, "utf-8");
}

// ---------------------------------------------------------------------------
// --set flag: template property mutation
// ---------------------------------------------------------------------------

/** Binding type shorthand prefixes for disambiguation. */
export const BINDING_TYPE_SHORTHANDS: Record<string, string> = {
	input: "zeebe:input",
	output: "zeebe:output",
	header: "zeebe:taskHeader",
	property: "zeebe:property",
	taskDefinition: "zeebe:taskDefinition",
};

/** Get the user-facing binding name for a template property. */
export function getBindingName(prop: TemplateProperty): string | null {
	const b = prop.binding;
	if (!b) return null;
	if (b.name !== undefined) return b.name;
	if (b.key !== undefined) return b.key;
	if (b.property !== undefined) return b.property;
	// zeebe:output bindings use `source` as the user-facing identifier
	// (the expression that produces the value). Without this fallback,
	// output bindings are invisible to `--set` and `get-properties`.
	if (b.source !== undefined) return b.source;
	return null;
}

/** Get the shorthand label for a binding type (e.g. "zeebe:taskHeader" → "header"). */
export function getBindingTypeShorthand(bindingType: string): string {
	const entry = Object.entries(BINDING_TYPE_SHORTHANDS).find(
		([, v]) => v === bindingType,
	);
	return entry ? entry[0] : bindingType;
}

/** Return only the properties that can be targeted by --set. */
export function getSettableProperties(
	properties: TemplateProperty[],
): TemplateProperty[] {
	return properties.filter(
		(p) => p.type !== "Hidden" && getBindingName(p) !== null,
	);
}

/**
 * A property is "required" if either `optional: false` or
 * `constraints.notEmpty: true`. The element-template schema accepts both
 * forms; templates in the wild use them interchangeably.
 */
export function isPropertyRequired(prop: TemplateProperty): boolean {
	if (prop.optional === false) return true;
	if (prop.constraints?.notEmpty === true) return true;
	return false;
}

/**
 * Render an element-template `condition` object as a human-readable
 * expression. Handles the common forms (`equals`, `oneOf`, `isActive`)
 * and best-effort handles `allMatch`. Returns null for unrecognised
 * shapes so the caller can fall back to a generic "(conditional)"
 * marker.
 *
 * Examples:
 *   { property: "method", equals: "POST" }        → 'method = "POST"'
 *   { property: "method", oneOf: ["POST","PUT"] } → 'method ∈ {"POST", "PUT"}'
 *   { property: "auth", isActive: true }          → 'auth is active'
 */
export function formatCondition(
	condition: TemplateCondition | undefined,
): string | null {
	if (!condition) return null;
	if (Array.isArray(condition.allMatch)) {
		const parts = condition.allMatch
			.map((c) => formatCondition(c))
			.filter((p): p is string => Boolean(p));
		return parts.length > 0 ? parts.join(" AND ") : null;
	}
	if (!condition.property) return null;
	if (Object.hasOwn(condition, "equals")) {
		return `${condition.property} = ${formatConditionValue(condition.equals)}`;
	}
	if (Array.isArray(condition.oneOf)) {
		return `${condition.property} ∈ {${condition.oneOf.map(formatConditionValue).join(", ")}}`;
	}
	if (condition.isActive === true) return `${condition.property} is active`;
	if (condition.isActive === false) return `${condition.property} is inactive`;
	return null;
}

function formatConditionValue(value: unknown): string {
	return JSON.stringify(value);
}

/**
 * Build the structured property descriptor used by both text and JSON
 * output of `get-properties`. Surfaces every field an agent or human
 * needs to pick a value without re-reading the raw template.
 */
export function getPropertyDetail(
	prop: TemplateProperty,
	groupLabelMap?: Map<string, string>,
): PropertyDetail {
	const bindingName = getBindingName(prop);
	const bindingType = prop.binding?.type;
	const detail: PropertyDetail = {
		// `id` is the schema's stable identifier — optional in the spec
		// (~37% of OOTB properties don't have one) but the only reliable
		// discriminator for properties that share binding name + type
		// (operation-conditional duplicates).
		id: prop.id,
		name: bindingName,
		type: prop.type,
		label: prop.label,
		description: prop.description,
		// Both `groupId` (raw template id, used by --group filtering) and
		// `group` (user-facing label) are exposed so callers can filter
		// by the stable id without giving up the readable display string.
		groupId: prop.group,
		group: prop.group
			? (groupLabelMap?.get(prop.group) ?? prop.group)
			: undefined,
		bindingType,
		bindingShorthand: bindingType
			? getBindingTypeShorthand(bindingType)
			: undefined,
		required: isPropertyRequired(prop),
		feel: prop.feel,
		default: prop.value,
		choices: prop.choices?.map((c) => ({ value: c.value, label: c.name })),
		condition: prop.condition ?? undefined,
		conditionText: formatCondition(prop.condition),
	};
	if (prop.constraints?.pattern) {
		detail.pattern = {
			value: prop.constraints.pattern.value,
			message: prop.constraints.pattern.message,
		};
	}
	return detail;
}

/**
 * Parse a --set key=value string. If key contains a `:` prefix,
 * resolve the binding type shorthand.
 *
 * Whitespace normalisation applied to the value:
 * - Leading and trailing whitespace is stripped so that
 *   `--set 'key=  hello  '` is equivalent to `--set key=hello`.
 * - If the value starts with `=` (a FEEL expression), leading whitespace
 *   immediately after the `=` prefix is also stripped, so that
 *   `--set 'key== value'` is equivalent to `--set 'key==value'`.
 * - Internal whitespace is preserved: `hello world` stays `hello world`.
 */
export function parseSetArg(arg: string): ParsedSetArg {
	const eqIndex = arg.indexOf("=");
	if (eqIndex === -1) {
		throw new Error(
			`Invalid --set format: "${arg}". Expected key=value (e.g. --set method=POST)`,
		);
	}

	const key = arg.slice(0, eqIndex);
	let value = arg.slice(eqIndex + 1).trim();
	// Normalise FEEL values: strip leading whitespace immediately after the
	// `=` prefix so `= value` and `=value` are equivalent.
	if (value.startsWith("=") && value.length > 1) {
		value = `=${value.slice(1).trimStart()}`;
	}

	const colonIndex = key.indexOf(":");
	if (colonIndex !== -1) {
		const prefix = key.slice(0, colonIndex);
		const name = key.slice(colonIndex + 1);
		const bindingType = BINDING_TYPE_SHORTHANDS[prefix];
		if (!bindingType) {
			const valid = Object.keys(BINDING_TYPE_SHORTHANDS).join(", ");
			throw new Error(
				`Unknown binding type prefix "${prefix}". Valid prefixes: ${valid}`,
			);
		}
		return { bindingTypeFilter: bindingType, name, value };
	}

	return { bindingTypeFilter: null, name: key, value };
}

/**
 * Find every template property matching a binding name, optionally
 * filtered by binding type. Returns a non-empty array — the caller
 * applies the value to ALL matches.
 *
 * Multi-match handling:
 *   - Same name + SAME binding type → conditional duplicates (template
 *     authors use these to vary defaults/labels per operation while
 *     all targeting the same `<zeebe:input target="x">`). Apply the
 *     value to all; the engine's condition evaluation drops inactive
 *     ones at apply time.
 *   - Same name + DIFFERENT binding types → genuine ambiguity (e.g.
 *     `correlationKey` as both `zeebe:input` and `zeebe:taskHeader`
 *     writes to two different BPMN locations). Throw, ask the user
 *     to qualify with `<binding-type>:<name>`.
 */
export function findPropertiesByBindingName(
	properties: TemplateProperty[],
	name: string,
	bindingTypeFilter: string | null,
): TemplateProperty[] {
	const settable = getSettableProperties(properties);

	const matches = settable.filter((p) => {
		if (getBindingName(p) !== name) return false;
		if (bindingTypeFilter && p.binding?.type !== bindingTypeFilter)
			return false;
		return true;
	});

	if (matches.length === 0) {
		const available = [
			...new Set(
				settable.map(getBindingName).filter((n): n is string => Boolean(n)),
			),
		];
		throw new Error(
			`Unknown property "${name}". Available properties for --set:\n  ${available.join(", ")}`,
		);
	}

	// Multi-match across binding types is genuinely ambiguous — different
	// binding types write to different BPMN locations.
	const types = new Set(matches.map((p) => p.binding?.type));
	if (types.size > 1) {
		const qualified = [...types].map(
			(t) => `${getBindingTypeShorthand(t ?? "")}:${name}`,
		);
		throw new Error(
			`Ambiguous property "${name}" matches ${matches.length} bindings across ${types.size} binding types. ` +
				`Use a qualified name: ${qualified.join(", ")}`,
		);
	}

	return matches;
}

export function validateDropdownValue(
	prop: TemplateProperty,
	name: string,
	value: string,
): void {
	if (!prop.choices) return;
	const validValues = prop.choices.map((c) => c.value);
	if (!validValues.includes(value)) {
		throw new Error(
			`Invalid value "${value}" for "${name}". Valid choices: ${validValues.join(", ")}`,
		);
	}
}

/**
 * Apply --set overrides to template properties. Mutates the template
 * in place. When a name matches multiple conditional duplicates, the
 * value is set on all of them — the engine's condition evaluation
 * picks the active one at apply time. Returns the list of binding
 * names that were set (deduped) for the post-apply unmet-condition
 * warning check.
 */
export function applySetOverrides(
	properties: TemplateProperty[],
	setArgs: string[],
): TemplateProperty[] {
	// Track by object reference so qualified sets like `input:foo=...` and
	// `header:foo=...` preserve their binding type through to warnUnmetConditions.
	const setProperties = new Set<TemplateProperty>();
	// Resolve the effective (last-wins) value per property before validating,
	// so a later override (e.g. --set after --values-file) can replace an
	// earlier invalid dropdown value instead of failing on it.
	const effective = new Map<
		TemplateProperty,
		{ name: string; value: string }
	>();

	for (const arg of setArgs) {
		const { bindingTypeFilter, name, value } = parseSetArg(arg);
		const matches = findPropertiesByBindingName(
			properties,
			name,
			bindingTypeFilter,
		);

		for (const prop of matches) {
			effective.set(prop, { name, value: maybePrependFeel(prop, value) });
			setProperties.add(prop);
		}
	}

	for (const [prop, { name, value }] of effective) {
		if (prop.choices) {
			validateDropdownValue(prop, name, value);
		}
	}
	for (const [prop, { value }] of effective) {
		prop.value = value;
	}

	return [...setProperties];
}

/**
 * Check which --set bindings actually made it into the output XML.
 * Warn for any that were dropped (unmet condition).
 */
export function warnUnmetConditions(
	logger: Logger,
	resultXml: string,
	setProperties: TemplateProperty[],
): void {
	for (const prop of setProperties) {
		if (!prop.binding) continue;

		const name = getBindingName(prop);
		if (!name) continue;

		const bt = prop.binding.type;
		let present = false;
		if (bt === "zeebe:input") present = resultXml.includes(`target="${name}"`);
		else if (bt === "zeebe:taskHeader")
			present = resultXml.includes(`key="${name}"`);
		else if (bt === "zeebe:taskDefinition") present = true;
		else present = resultXml.includes(name);

		if (!present) {
			logger.warn(
				`Property "${name}" was set but not applied (unmet condition). Check that controlling properties are also set.`,
			);
		}
	}
}

// ---------------------------------------------------------------------------
// Plugin arg parser — extracts --set, --values-file, --in-place/-i, positionals
// ---------------------------------------------------------------------------

/**
 * Parse plugin args, separating flags from positionals.
 * - `--set foo=bar` (or `--set=foo=bar`) is repeatable, collected into setArgs[]
 * - `--values-file <path>` (or `--values-file=-`) loads a JSON object of name→value
 *   pairs; use `-` to read from stdin. Last occurrence wins.
 * - `--in-place` / `-i` is a boolean
 * - everything else is a positional
 *
 * `--help` / `-h` is handled by the host before args reach here.
 * Unknown flags return { error: '...' } so the caller can warn and exit.
 */
export function parseArgs(args: string[]): ParsedPluginArgs {
	const result: ParsedPluginArgs = {
		inPlace: false,
		setArgs: [],
		valuesFile: null,
		positionals: [],
		error: null,
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--") {
			result.positionals.push(...args.slice(i + 1));
			break;
		}

		if (arg === "--in-place" || arg === "-i") {
			result.inPlace = true;
			continue;
		}

		if (arg === "--set") {
			const next = args[i + 1];
			if (next === undefined) {
				result.error = "--set requires a value (e.g. --set method=POST)";
				return result;
			}
			result.setArgs.push(next);
			i++;
			continue;
		}

		if (arg.startsWith("--set=")) {
			result.setArgs.push(arg.slice("--set=".length));
			continue;
		}

		if (arg === "--values-file") {
			const next = args[i + 1];
			if (next === undefined) {
				result.error =
					"--values-file requires a path (e.g. --values-file config.json or --values-file -)";
				return result;
			}
			result.valuesFile = next;
			i++;
			continue;
		}

		if (arg.startsWith("--values-file=")) {
			result.valuesFile = arg.slice("--values-file=".length);
			continue;
		}

		if (arg.startsWith("-")) {
			result.error = `Unknown flag: ${arg}`;
			return result;
		}

		result.positionals.push(arg);
	}

	return result;
}

/**
 * Read a `--values-file` argument: parse the JSON object and return
 * an array of `name=value` strings compatible with `--set` processing.
 * Pass `"-"` to read from stdin.
 *
 * Throws on missing file, invalid JSON, non-object root, or unsupported
 * value types (null, object, array). Numbers and booleans are coerced to
 * their string representation so authors can write `"maxTokens": 4096`
 * without quoting.
 */
export async function readValuesFile(filePath: string): Promise<string[]> {
	let content: string;
	if (filePath === "-") {
		process.stdin.setEncoding("utf-8");
		const chunks: string[] = [];
		for await (const chunk of process.stdin) {
			chunks.push(chunk);
		}
		content = chunks.join("");
	} else {
		const resolved = resolvePath(filePath);
		if (!existsSync(resolved)) {
			throw new Error(`Values file not found: ${filePath}`);
		}
		content = readFileSync(resolved, "utf-8");
	}

	const label = filePath === "-" ? "stdin" : filePath;

	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (err) {
		throw new Error(
			`--values-file: invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	if (!isRecord(parsed)) {
		throw new Error(
			`--values-file: expected a JSON object mapping names to values in ${label}`,
		);
	}

	const setArgs: string[] = [];
	for (const [key, value] of Object.entries(parsed)) {
		// A key containing "=" would be split at the wrong place by
		// parseSetArg and target a different property; an empty key has no
		// property at all. Reject both rather than guess.
		if (key.length === 0 || key.includes("=")) {
			throw new Error(
				`--values-file: invalid property name ${JSON.stringify(key)} in ${label}; names must be non-empty and must not contain "="`,
			);
		}
		if (typeof value === "string") {
			setArgs.push(`${key}=${value}`);
		} else if (typeof value === "number" || typeof value === "boolean") {
			setArgs.push(`${key}=${String(value)}`);
		} else {
			throw new Error(
				`--values-file: property "${key}" has unsupported value type ${value === null ? "null" : typeof value}; expected string, number, or boolean`,
			);
		}
	}

	return setArgs;
}

/**
 * Parse and remove repeatable `--engine-version` flags from args.
 * Last flag wins. Content after `--` is treated as positional.
 */
export function parseEngineVersionFlag(
	args: string[],
	usage: string,
): ParsedEngineVersionFlag {
	let engineVersion: string | null = null;
	const rest: string[] = [];
	let afterDoubleDash = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (afterDoubleDash) {
			rest.push(arg);
			continue;
		}
		if (arg === "--") {
			afterDoubleDash = true;
			rest.push(arg);
			continue;
		}
		if (arg === "--engine-version" || arg.startsWith("--engine-version=")) {
			const raw =
				arg === "--engine-version"
					? args[++i]
					: arg.slice("--engine-version=".length);
			if (raw === undefined || raw === "") {
				throw new Error(
					`--engine-version requires a value (e.g. 8.8.0). ${usage}`,
				);
			}
			engineVersion = validateEngineVersion(raw, usage);
			continue;
		}
		rest.push(arg);
	}

	return { engineVersion, rest };
}

function validateEngineVersion(value: string, usage: string): string {
	if (!ENGINE_VERSION_PATTERN.test(value)) {
		throw new Error(
			`--engine-version must be a concrete Camunda version (e.g. 8.8.0 or 8.8), not a range: "${value}". ${usage}`,
		);
	}
	const coerced = semver.coerce(value);
	const normalized = coerced ? semver.valid(coerced) : null;
	if (!normalized) {
		throw new Error(
			`--engine-version must be a valid version (e.g. 8.8.0 or 8.8); got "${value}". ${usage}`,
		);
	}
	return normalized;
}

/**
 * Parse JSON template content with explicit error wrapping. Surfaces
 * "expected an object" instead of letting `unknown.properties` blow up
 * downstream.
 */
function isTemplate(value: unknown): value is Template {
	return isRecord(value) && Array.isArray(value.properties);
}

export function parseTemplateJson(content: string): Template {
	const parsed: unknown = JSON.parse(content);
	if (!isRecord(parsed)) {
		throw new Error("Element template must be a JSON object");
	}
	if (!Array.isArray(parsed.properties)) {
		throw new Error("Element template is missing a properties array");
	}
	if (!isTemplate(parsed)) {
		throw new Error("Element template did not match the expected shape");
	}
	// We trust the rest of the shape because the source is either a
	// connectors release bundle (schema-validated upstream) or a
	// file/URL the user owns. Read-time strict validation would block
	// 90% of the workflow without catching meaningful bugs.
	return parsed;
}
