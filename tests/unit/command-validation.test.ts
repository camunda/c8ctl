/**
 * Unit tests for src/command-validation.ts
 *
 * Tests the validation utilities directly to catch regressions in
 * the shared boundary-validation layer that all commands depend on.
 */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	detectUnknownFlags,
	rejectUnsupportedDateFilter,
	requireCsvEnum,
	requireEnum,
	requireOption,
	validateFlags,
} from "../../src/framework/command-validation.ts";
import {
	requireOneOf,
	requirePositional,
} from "../../src/utils/shared/validation.ts";
import { mockProcessExit } from "../utils/mocks.ts";

// A minimal enum-like object matching the SDK pattern
const ColorEnum = { RED: "RED", GREEN: "GREEN", BLUE: "BLUE" } as const;

let errorSpy: string[];
let originalError: typeof console.error;
let restoreExit: () => void;

function setup() {
	errorSpy = [];
	originalError = console.error;
	console.error = (...args: unknown[]) => errorSpy.push(args.join(" "));
	restoreExit = mockProcessExit((code) => {
		throw new Error(`process.exit(${code})`);
	});
}

function teardown() {
	console.error = originalError;
	restoreExit();
}

// ─── requireOption ───────────────────────────────────────────────────────────

describe("requireOption", () => {
	beforeEach(setup);
	afterEach(teardown);

	test("returns the value when present", () => {
		assert.strictEqual(requireOption("hello", "name"), "hello");
	});

	test("exits when value is undefined", () => {
		assert.throws(() => requireOption(undefined, "name"), /process\.exit\(1\)/);
		assert.ok(errorSpy.some((l) => l.includes("--name is required")));
	});

	test("exits when value is empty string", () => {
		assert.throws(() => requireOption("", "name"), /process\.exit\(1\)/);
		assert.ok(errorSpy.some((l) => l.includes("--name is required")));
	});
});

// ─── requireEnum ─────────────────────────────────────────────────────────────

describe("requireEnum", () => {
	beforeEach(setup);
	afterEach(teardown);

	test("returns the matched value for a valid enum member", () => {
		const result = requireEnum("RED", ColorEnum, "color");
		assert.strictEqual(result, "RED");
	});

	test("returns correctly typed value for each member", () => {
		assert.strictEqual(requireEnum("GREEN", ColorEnum, "color"), "GREEN");
		assert.strictEqual(requireEnum("BLUE", ColorEnum, "color"), "BLUE");
	});

	test("exits on invalid value with error listing valid values", () => {
		assert.throws(
			() => requireEnum("PURPLE", ColorEnum, "color"),
			/process\.exit\(1\)/,
		);
		assert.ok(errorSpy.some((l) => l.includes('Invalid --color "PURPLE"')));
		assert.ok(errorSpy.some((l) => l.includes("RED")));
		assert.ok(errorSpy.some((l) => l.includes("GREEN")));
		assert.ok(errorSpy.some((l) => l.includes("BLUE")));
	});

	test("is case-sensitive", () => {
		assert.throws(
			() => requireEnum("red", ColorEnum, "color"),
			/process\.exit\(1\)/,
		);
	});
});

// ─── requireCsvEnum ──────────────────────────────────────────────────────────

describe("requireCsvEnum", () => {
	beforeEach(setup);
	afterEach(teardown);

	test("returns array of matched values for valid CSV", () => {
		const result = requireCsvEnum("RED,GREEN", ColorEnum, "colors");
		assert.deepStrictEqual(result, ["RED", "GREEN"]);
	});

	test("handles single value (no commas)", () => {
		const result = requireCsvEnum("BLUE", ColorEnum, "colors");
		assert.deepStrictEqual(result, ["BLUE"]);
	});

	test("trims whitespace around values", () => {
		const result = requireCsvEnum("RED , GREEN , BLUE", ColorEnum, "colors");
		assert.deepStrictEqual(result, ["RED", "GREEN", "BLUE"]);
	});

	test("filters empty strings from trailing commas", () => {
		const result = requireCsvEnum("RED,GREEN,", ColorEnum, "colors");
		assert.deepStrictEqual(result, ["RED", "GREEN"]);
	});

	test("filters empty strings from leading commas", () => {
		const result = requireCsvEnum(",RED,GREEN", ColorEnum, "colors");
		assert.deepStrictEqual(result, ["RED", "GREEN"]);
	});

	test("filters whitespace-only items", () => {
		const result = requireCsvEnum("RED, ,GREEN", ColorEnum, "colors");
		assert.deepStrictEqual(result, ["RED", "GREEN"]);
	});

	test("exits when input is only commas and whitespace", () => {
		assert.throws(
			() => requireCsvEnum(" , , ", ColorEnum, "colors"),
			/process\.exit\(1\)/,
		);
		assert.ok(errorSpy.some((l) => l.includes("--colors is required")));
	});

	test("exits on invalid value listing all invalid items", () => {
		assert.throws(
			() => requireCsvEnum("RED,PURPLE,YELLOW", ColorEnum, "colors"),
			/process\.exit\(1\)/,
		);
		assert.ok(
			errorSpy.some((l) => l.includes("Invalid --colors: PURPLE, YELLOW")),
		);
		assert.ok(errorSpy.some((l) => l.includes("Valid values:")));
	});

	test("exits when all values are invalid", () => {
		assert.throws(
			() => requireCsvEnum("PURPLE,YELLOW", ColorEnum, "colors"),
			/process\.exit\(1\)/,
		);
		assert.ok(errorSpy.some((l) => l.includes("PURPLE")));
		assert.ok(errorSpy.some((l) => l.includes("YELLOW")));
	});
});

// ─── requirePositional ──────────────────────────────────────────────────────

describe("requirePositional", () => {
	beforeEach(setup);
	afterEach(teardown);

	test("returns the value when present", () => {
		assert.strictEqual(requirePositional("operate", "Application"), "operate");
	});

	test("exits when value is undefined", () => {
		assert.throws(
			() => requirePositional(undefined, "Application"),
			/process\.exit\(1\)/,
		);
		assert.ok(errorSpy.some((l) => l.includes("Application is required")));
	});

	test("exits when value is empty string", () => {
		assert.throws(
			() => requirePositional("", "Application"),
			/process\.exit\(1\)/,
		);
		assert.ok(errorSpy.some((l) => l.includes("Application is required")));
	});

	test("prints hint to stderr when provided", () => {
		const logSpy: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => {
			logSpy.push(args.join(" "));
		};
		try {
			requirePositional(undefined, "Application", "Usage: c8 open <app>");
		} catch {
			/* expected */
		}
		console.log = origLog;
		assert.ok(errorSpy.some((l) => l.includes("Usage: c8 open <app>")));
		assert.ok(!logSpy.some((l) => l.includes("Usage: c8 open <app>")));
	});
});

// ─── requireOneOf ────────────────────────────────────────────────────────────

const FRUITS = ["apple", "banana", "cherry"] as const;

describe("requireOneOf", () => {
	beforeEach(setup);
	afterEach(teardown);

	test("returns matched value for a valid item", () => {
		assert.strictEqual(requireOneOf("apple", FRUITS, "fruit"), "apple");
		assert.strictEqual(requireOneOf("banana", FRUITS, "fruit"), "banana");
		assert.strictEqual(requireOneOf("cherry", FRUITS, "fruit"), "cherry");
	});

	test("exits on invalid value listing valid options", () => {
		assert.throws(
			() => requireOneOf("mango", FRUITS, "fruit"),
			/process\.exit\(1\)/,
		);
		assert.ok(errorSpy.some((l) => l.includes("Unknown fruit 'mango'")));
		assert.ok(errorSpy.some((l) => l.includes("apple")));
		assert.ok(errorSpy.some((l) => l.includes("banana")));
		assert.ok(errorSpy.some((l) => l.includes("cherry")));
	});

	test("is case-sensitive", () => {
		assert.throws(
			() => requireOneOf("Apple", FRUITS, "fruit"),
			/process\.exit\(1\)/,
		);
	});

	test("prints hint to stderr when provided", () => {
		const logSpy: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => {
			logSpy.push(args.join(" "));
		};
		try {
			requireOneOf("mango", FRUITS, "fruit", "Usage: pick a fruit");
		} catch {
			/* expected */
		}
		console.log = origLog;
		assert.ok(errorSpy.some((l) => l.includes("Usage: pick a fruit")));
		assert.ok(!logSpy.some((l) => l.includes("Usage: pick a fruit")));
	});
});

// ─── validateFlags ───────────────────────────────────────────────────────────

import type {
	CommandDef,
	FlagDef,
} from "../../src/framework/command-registry.ts";
import {
	COMMAND_REGISTRY,
	GLOBAL_FLAGS,
	resolveAlias,
} from "../../src/framework/command-registry.ts";

/** Widened read-only view of COMMAND_REGISTRY for iterating with index signatures. */
const REGISTRY: Readonly<Record<string, CommandDef>> = COMMAND_REGISTRY;

/**
 * Flag names that are known to map to branded SDK types.
 * Context-dependent: 'username' only maps to the branded Username type
 * in verbs that operate on 'users' resources (not in profile management
 * where it means a basic auth credential).
 */
const BRANDED_FLAG_NAMES = new Set([
	"processDefinitionKey",
	"processInstanceKey",
	"processDefinitionId",
	"parentProcessInstanceKey",
	"tenantId",
	"username",
]);

/** Flags whose branded semantics only apply to certain resource contexts. */
const CONTEXT_DEPENDENT_FLAGS: Record<string, string[]> = {
	username: ["user"],
	tenantId: ["tenant"],
};

function isBrandedInContext(
	flagName: string,
	def: { resources?: string[] },
): boolean {
	const requiredResources = CONTEXT_DEPENDENT_FLAGS[flagName];
	if (!requiredResources) return true; // unconditionally branded
	return requiredResources.some((r) => def.resources?.includes(r));
}

describe("validateFlags structural invariants", () => {
	// Iterate both verb-level `flags` and every `resourceFlags[*]` bucket so
	// these guards remain effective after the #256 refactor moved per-resource
	// flags out of verb-level `flags`. Without iterating `resourceFlags`, the
	// branded-type and validator checks would silently skip flags like
	// `processDefinitionKey` (now in `search.resourceFlags["process-instance"]`)
	// and miss the same defect class they were written to catch.
	function* allFlagEntries(
		def: CommandDef,
	): IterableIterator<[string, string, FlagDef]> {
		for (const [name, flagDef] of Object.entries(def.flags)) {
			yield ["flags", name, flagDef];
		}
		if (def.resourceFlags) {
			for (const [resource, rFlags] of Object.entries(def.resourceFlags)) {
				for (const [name, flagDef] of Object.entries(rFlags)) {
					yield [`resourceFlags.${resource}`, name, flagDef];
				}
			}
		}
	}

	test("every branded-type flag in the registry has a validate function", () => {
		const missing: string[] = [];

		for (const [verb, def] of Object.entries(REGISTRY)) {
			for (const [bucket, flagName, flagDef] of allFlagEntries(def)) {
				if (
					BRANDED_FLAG_NAMES.has(flagName) &&
					isBrandedInContext(flagName, def) &&
					!flagDef.validate
				) {
					missing.push(`${verb}.${bucket}.${flagName}`);
				}
			}
		}

		assert.strictEqual(
			missing.length,
			0,
			`Flags that map to branded SDK types must have a validate function:\n  ${missing.join("\n  ")}`,
		);
	});

	test("validate functions throw on invalid input for key-type flags", () => {
		for (const [verb, def] of Object.entries(REGISTRY)) {
			for (const [bucket, flagName, flagDef] of allFlagEntries(def)) {
				if (!flagDef.validate) continue;

				// Key-type fields (numeric pattern) reject non-numeric strings
				if (flagName.endsWith("Key")) {
					assert.throws(
						() => flagDef.validate?.("not-a-number"),
						`${verb}.${bucket}.${flagName}.validate should throw on invalid input`,
					);
				}
			}
		}
	});

	test("validate functions return the input for valid values", () => {
		for (const [verb, def] of Object.entries(REGISTRY)) {
			for (const [bucket, flagName, flagDef] of allFlagEntries(def)) {
				if (!flagDef.validate) continue;

				// Key-type fields accept numeric strings
				if (flagName.endsWith("Key")) {
					const result = flagDef.validate("12345");
					assert.strictEqual(
						String(result),
						"12345",
						`${verb}.${bucket}.${flagName}.validate("12345") should return "12345"`,
					);
				}

				// ID/name fields accept arbitrary strings
				if (
					["processDefinitionId", "tenantId", "username"].includes(flagName)
				) {
					const result = flagDef.validate("test-value");
					assert.strictEqual(
						String(result),
						"test-value",
						`${verb}.${bucket}.${flagName}.validate("test-value") should return "test-value"`,
					);
				}
			}
		}
	});
});

describe("validateFlags behaviour", () => {
	beforeEach(setup);
	afterEach(teardown);

	// processDefinitionKey lives in `search.resourceFlags["process-instance"]`,
	// not at the verb level (#256 — per-resource flags must not be duplicated
	// in the verb-level `flags` bucket).
	const piFlags = COMMAND_REGISTRY.search.resourceFlags?.["process-instance"];
	assert.ok(piFlags, "search.resourceFlags['process-instance'] must exist");

	test("exits on invalid flag value", () => {
		assert.throws(
			() => validateFlags({ processDefinitionKey: "not-a-number" }, piFlags),
			/process\.exit\(1\)/,
		);
	});

	test("passes valid values through", () => {
		const result = validateFlags({ processDefinitionKey: "12345" }, piFlags);
		assert.ok(result.has("processDefinitionKey"));
		assert.strictEqual(String(result.get("processDefinitionKey")), "12345");
	});

	test("skips flags without validators", () => {
		const searchDef = COMMAND_REGISTRY.search;
		const result = validateFlags(
			{ sortBy: "key", state: "ACTIVE" },
			searchDef.flags,
		);
		assert.strictEqual(result.size, 0);
	});

	test("skips flags not present in values", () => {
		const result = validateFlags({}, piFlags);
		assert.strictEqual(result.size, 0);
	});

	test("skips boolean flag values", () => {
		// processDefinitionKey as boolean should be skipped (not validated)
		const result = validateFlags({ processDefinitionKey: true }, piFlags);
		assert.strictEqual(result.size, 0);
	});
});

// ─── validateFlags — required-flag enforcement (#308) ────────────────────────

/**
 * Resolve the effective flag set for a (verb, resource) dispatch, mirroring
 * the resolution used by the command framework:
 *   effective = resourceFlags?.[resource] ?? flags
 */
function effectiveFlags(
	def: CommandDef,
	resource: string | undefined,
): Record<string, import("../../src/framework/command-registry.ts").FlagDef> {
	if (def.resourceFlags && resource && def.resourceFlags[resource]) {
		return def.resourceFlags[resource];
	}
	return def.flags;
}

/**
 * Enumerate every resource bucket we need to test for a verb. The framework's
 * effective-flag lookup keys on the *canonical* resource name (after
 * `resolveAlias`), but `def.resources` may list aliases (e.g. `auth` →
 * `authorization`). To avoid silently skipping `resourceFlags`-only buckets
 * (which is exactly how the post-#308 move of `create authorization` flags
 * went uncovered initially), we union:
 *
 *   - canonical forms of each entry in `def.resources`
 *   - explicit `Object.keys(def.resourceFlags ?? {})`
 *
 * For resourceless verbs we yield a single empty-string bucket.
 */
function effectiveResourceBuckets(def: CommandDef): string[] {
	const set = new Set<string>();
	for (const r of def.resources ?? []) set.add(resolveAlias(r));
	for (const r of Object.keys(def.resourceFlags ?? {})) set.add(r);
	if (set.size === 0) set.add("");
	return [...set];
}

/**
 * Class-scoped regression guard (#308): every flag declared `required: true`
 * in the COMMAND_REGISTRY must be enforced by validateFlags. The framework
 * boundary — not the handler — is the canonical place to reject missing
 * required input. Without this guard, a `required: true` in the registry is
 * pure metadata and handlers have to duplicate the check (or forget to, as
 * `correlate:message`'s `correlationKey` did pre-#308).
 */
describe("validateFlags enforces FlagDef.required (#308)", () => {
	beforeEach(setup);
	afterEach(teardown);

	/**
	 * Enumerate every (verb, resource, requiredFlagName) triple in the
	 * registry's effective flag sets.
	 */
	function collectRequiredFlags(): Array<{
		verb: string;
		resource: string;
		flagName: string;
	}> {
		const triples: Array<{
			verb: string;
			resource: string;
			flagName: string;
		}> = [];
		for (const [verb, def] of Object.entries(REGISTRY)) {
			for (const resource of effectiveResourceBuckets(def)) {
				const flags = effectiveFlags(def, resource);
				for (const [flagName, fd] of Object.entries(flags)) {
					if (fd.required === true) {
						triples.push({ verb, resource, flagName });
					}
				}
			}
		}
		return triples;
	}

	test("registry has at least one required flag (sanity — detector is non-vacuous)", () => {
		assert.ok(
			collectRequiredFlags().length > 0,
			"expected at least one required flag in COMMAND_REGISTRY",
		);
	});

	test("every required flag is rejected by validateFlags when missing", () => {
		const failures: string[] = [];

		for (const { verb, resource, flagName } of collectRequiredFlags()) {
			const def = REGISTRY[verb];
			if (!def) continue;
			const flags = effectiveFlags(def, resource);

			// Build values with every OTHER required flag in the effective set
			// populated with a dummy, so the only missing required flag is `flagName`.
			const values: Record<string, string> = {};
			for (const [otherName, otherDef] of Object.entries(flags)) {
				if (otherName === flagName) continue;
				if (otherDef.required === true) {
					values[otherName] = "dummy";
				}
			}

			let threw = false;
			try {
				validateFlags(values, flags);
			} catch {
				threw = true;
			}

			if (!threw) {
				failures.push(
					`${verb}${resource ? ` ${resource}` : ""}: missing --${flagName} was silently accepted`,
				);
			}
		}

		assert.strictEqual(
			failures.length,
			0,
			`required flags not enforced by validateFlags:\n  ${failures.join("\n  ")}`,
		);
	});

	test("error message cites the specific missing flag", () => {
		const triples = collectRequiredFlags();
		assert.ok(triples.length > 0);

		// Pick a deterministic representative.
		const sample = triples[0];
		if (!sample) return;
		const def = REGISTRY[sample.verb];
		if (!def) return;
		const flags = effectiveFlags(def, sample.resource);

		errorSpy = [];
		try {
			validateFlags({}, flags);
		} catch {
			/* expected process.exit */
		}

		const combined = errorSpy.join("\n");
		assert.ok(
			combined.includes(`--${sample.flagName} is required`),
			`expected '--${sample.flagName} is required' in stderr; got:\n${combined}`,
		);
	});

	test("validateFlags passes when all required flags are present", () => {
		for (const [verb, def] of Object.entries(REGISTRY)) {
			for (const resource of effectiveResourceBuckets(def)) {
				const flags = effectiveFlags(def, resource);
				const values: Record<string, string> = {};
				for (const [flagName, fd] of Object.entries(flags)) {
					if (fd.required === true) values[flagName] = "dummy";
				}
				// Should not throw — all required present, no validators invoked for "dummy"
				// values on non-validated flags.
				assert.doesNotThrow(
					() => validateFlags(values, flags),
					`${verb} ${resource}: validateFlags threw with all required flags populated`,
				);
			}
		}
	});
});

// ─── validateFlags — repeated flag (array) handling ──────────────────────────

/**
 * Regression guard for the array-value defect class. node:util `parseArgs`
 * with `strict: false` returns `string[]` (or `(string|boolean)[]`) when the
 * same flag is supplied more than once on the command line, e.g.
 *
 *   c8ctl create authorization --ownerId a --ownerId b
 *
 * Pre-fix, validateFlags treated any non-string value as "missing" for the
 * required-flag check and silently skipped it for the validator pass. That
 * meant a supplied flag could be:
 *   1. incorrectly reported as missing, or
 *   2. silently bypass its validator (an invalid second occurrence would
 *      not be rejected).
 *
 * Both branches now use last-write-wins semantics on the array.
 */
describe("validateFlags handles repeated-flag arrays", () => {
	beforeEach(setup);
	afterEach(teardown);

	const requiredFlag: Record<
		string,
		import("../../src/framework/command-registry.ts").FlagDef
	> = {
		owner: { type: "string", description: "Owner", required: true },
	};

	test("required flag supplied as a non-empty string array is accepted", () => {
		assert.doesNotThrow(() =>
			validateFlags({ owner: ["alice", "bob"] }, requiredFlag),
		);
	});

	test("required flag supplied as an empty array is rejected", () => {
		assert.throws(() => validateFlags({ owner: [] }, requiredFlag));
		const combined = errorSpy.join("\n");
		assert.ok(combined.includes("--owner is required"), combined);
	});

	const validatedFlag: Record<
		string,
		import("../../src/framework/command-registry.ts").FlagDef
	> = {
		num: {
			type: "string",
			description: "Number",
			validate: (v: string) => {
				if (!/^[0-9]+$/.test(v)) throw new Error("must be numeric");
				return v;
			},
		},
	};

	test("validator is applied to the last string in a repeated-flag array", () => {
		// Last value is invalid — must be rejected, not silently skipped.
		assert.throws(() => validateFlags({ num: ["123", "abc"] }, validatedFlag));
		const combined = errorSpy.join("\n");
		assert.ok(combined.includes("Invalid --num"), combined);
	});

	test("validator accepts the last string in a repeated-flag array when valid", () => {
		const result = validateFlags({ num: ["abc", "456"] }, validatedFlag);
		// Wait — first value would throw before second is reached if we ran
		// the validator on every element. Last-write-wins means we only run
		// on "456" which is valid.
		assert.strictEqual(result.get("num"), "456");
	});
});

// ─── validateFlags — multiple:true + validate ────────────────────────────────

/**
 * `deserializeFlags` validates every element of a `multiple: true` flag
 * (not just the last), so `validateFlags` — the pre-dispatch chokepoint —
 * must do the same. Otherwise an earlier invalid element would pass this
 * check (which only looked at the last element) and then throw uncaught
 * inside `deserializeFlags` during dispatch, surfacing as an "Unexpected
 * error" instead of a clean `Invalid --<flag>` message.
 */
describe("validateFlags handles multiple:true + validate", () => {
	beforeEach(setup);
	afterEach(teardown);

	const multipleValidatedFlag: Record<
		string,
		import("../../src/framework/command-registry.ts").FlagDef
	> = {
		num: {
			type: "string",
			multiple: true,
			description: "Repeatable number",
			validate: (v: string) => {
				if (!/^[0-9]+$/.test(v)) throw new Error("must be numeric");
				return v;
			},
		},
	};

	test("validates every element, not just the last", () => {
		// The FIRST value is invalid here — a last-only check would miss it.
		assert.throws(
			() => validateFlags({ num: ["abc", "123"] }, multipleValidatedFlag),
			/process\.exit\(1\)/,
		);
		const combined = errorSpy.join("\n");
		assert.ok(combined.includes("Invalid --num"), combined);
	});

	test("accepts every element when all are valid", () => {
		const result = validateFlags(
			{ num: ["123", "456"] },
			multipleValidatedFlag,
		);
		assert.deepStrictEqual(result.get("num"), ["123", "456"]);
	});

	test("validates a single occurrence supplied as a plain string", () => {
		const result = validateFlags({ num: "123" }, multipleValidatedFlag);
		assert.deepStrictEqual(result.get("num"), ["123"]);
	});

	test("skips a multiple:true + validate flag that was never supplied", () => {
		const result = validateFlags({}, multipleValidatedFlag);
		assert.strictEqual(result.size, 0);
	});
});

// ─── validateFlags — multiple:true + required:true ───────────────────────────

/**
 * A `multiple: true` flag has no last-write-wins semantics — every element
 * is independently meaningful — so the required-flag presence check must
 * not look only at the last element the way it does for a non-repeatable
 * flag.
 */
describe("validateFlags handles multiple:true + required:true", () => {
	beforeEach(setup);
	afterEach(teardown);

	const requiredMultipleFlag: Record<
		string,
		import("../../src/framework/command-registry.ts").FlagDef
	> = {
		header: {
			type: "string",
			multiple: true,
			required: true,
			description: "A required, repeatable header",
		},
	};

	test("is not rejected as missing when a non-empty value precedes an empty one", () => {
		// The LAST occurrence is empty; an earlier one is not. A last-only
		// presence check would incorrectly report this as missing.
		assert.doesNotThrow(() =>
			validateFlags({ header: ["X: 1", ""] }, requiredMultipleFlag),
		);
	});

	test("is rejected as missing when every occurrence is empty", () => {
		assert.throws(
			() => validateFlags({ header: ["", ""] }, requiredMultipleFlag),
			/process\.exit\(1\)/,
		);
		const combined = errorSpy.join("\n");
		assert.ok(combined.includes("--header is required"), combined);
	});

	test("is rejected as missing when never supplied", () => {
		assert.throws(
			() => validateFlags({}, requiredMultipleFlag),
			/process\.exit\(1\)/,
		);
	});

	test("is accepted when supplied once as a plain string", () => {
		assert.doesNotThrow(() =>
			validateFlags({ header: "X: 1" }, requiredMultipleFlag),
		);
	});
});

// ─── validateFlags — rejectEmpty ─────────────────────────────────────────────

/**
 * By default an empty occurrence of a flag means "not supplied" and is
 * dropped before the handler runs. A flag that opts in with
 * `rejectEmpty: true` must instead fail, so an empty value (e.g. from an
 * unset shell variable) cannot silently remove part of a request.
 */
describe("validateFlags enforces FlagDef.rejectEmpty", () => {
	beforeEach(setup);
	afterEach(teardown);

	const flags: Record<
		string,
		import("../../src/framework/command-registry.ts").FlagDef
	> = {
		activate: {
			type: "string",
			multiple: true,
			rejectEmpty: true,
			description: "A repeatable flag that rejects empty values",
		},
		single: {
			type: "string",
			rejectEmpty: true,
			description: "A single-value flag that rejects empty values",
		},
		header: {
			type: "string",
			multiple: true,
			description: "A repeatable flag with the default empty handling",
		},
	};

	const rejected: Array<
		[string, Record<string, string | boolean | (string | boolean)[]>, string]
	> = [
		["a single empty occurrence", { activate: "" }, "activate"],
		[
			"an empty occurrence after a valid one",
			{ activate: ["A", ""] },
			"activate",
		],
		[
			"an empty occurrence before a valid one",
			{ activate: ["", "A"] },
			"activate",
		],
		// The argv parser reports a string flag given without a value as `true`.
		["an occurrence without a value", { activate: true }, "activate"],
		[
			"a value-less occurrence among valid ones",
			{ activate: ["A", true] },
			"activate",
		],
		["an empty single-value flag", { single: "" }, "single"],
	];
	for (const [name, values, flag] of rejected) {
		test(`rejects ${name}`, () => {
			assert.throws(() => validateFlags(values, flags), /process\.exit\(1\)/);
			const combined = errorSpy.join("\n");
			assert.ok(
				combined.includes(`Invalid --${flag}: value must not be empty`),
				combined,
			);
		});
	}

	test("accepts non-empty values", () => {
		assert.doesNotThrow(() =>
			validateFlags({ activate: ["A", "B"], single: "x" }, flags),
		);
	});

	test("accepts a flag that was never supplied", () => {
		assert.doesNotThrow(() => validateFlags({}, flags));
	});

	test("keeps dropping empty values of flags that do not opt in", () => {
		assert.doesNotThrow(() => validateFlags({ header: ["X: 1", ""] }, flags));
	});
});

// ─── detectUnknownFlags ─────────────────────────────────────────────────────

describe("detectUnknownFlags — non-search verbs", () => {
	test("get: valid flags are not flagged", () => {
		const unknown = detectUnknownFlags("get", "process-definition", {
			xml: true,
			profile: "dev",
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("get: unknown flag is detected", () => {
		const unknown = detectUnknownFlags("get", "process-definition", {
			bogus: "yes",
		});
		assert.deepStrictEqual(unknown, ["bogus"]);
	});

	test("create: valid flags are not flagged", () => {
		const unknown = detectUnknownFlags("create", "process-instance", {
			processDefinitionId: "my-proc",
			businessId: "order-123",
			variables: "{}",
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("create: unknown flag is detected", () => {
		const unknown = detectUnknownFlags("create", "pi", { assignee: "john" });
		assert.deepStrictEqual(unknown, ["assignee"]);
	});

	test("delete: has no verb-specific flags, only global flags are valid", () => {
		const unknown = detectUnknownFlags("delete", "user", { name: "test" });
		assert.deepStrictEqual(unknown, ["name"]);
	});

	test("delete: global flags are accepted", () => {
		const unknown = detectUnknownFlags("delete", "user", { profile: "dev" });
		assert.deepStrictEqual(unknown, []);
	});

	test("cancel: unknown flag detected", () => {
		const unknown = detectUnknownFlags("cancel", "pi", { reason: "test" });
		assert.deepStrictEqual(unknown, ["reason"]);
	});

	test("cancel: global flags accepted", () => {
		const unknown = detectUnknownFlags("cancel", "pi", { profile: "prod" });
		assert.deepStrictEqual(unknown, []);
	});

	test("complete: valid flag variables accepted", () => {
		const unknown = detectUnknownFlags("complete", "ut", { variables: "{}" });
		assert.deepStrictEqual(unknown, []);
	});

	test("complete: unknown flag detected", () => {
		const unknown = detectUnknownFlags("complete", "ut", { assignee: "john" });
		assert.deepStrictEqual(unknown, ["assignee"]);
	});

	test("fail: valid flags accepted", () => {
		const unknown = detectUnknownFlags("fail", "job", {
			retries: "3",
			errorMessage: "boom",
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("fail: unknown flag detected", () => {
		const unknown = detectUnknownFlags("fail", "job", { timeout: "5000" });
		assert.deepStrictEqual(unknown, ["timeout"]);
	});

	test("publish: valid flags accepted", () => {
		const unknown = detectUnknownFlags("publish", "msg", {
			correlationKey: "k1",
			variables: "{}",
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("publish: unknown flag detected", () => {
		const unknown = detectUnknownFlags("publish", "msg", {
			processDefinitionId: "pd",
		});
		assert.deepStrictEqual(unknown, ["processDefinitionId"]);
	});

	test("activate: valid flags accepted", () => {
		const unknown = detectUnknownFlags("activate", "jobs", {
			maxJobsToActivate: "10",
			worker: "w1",
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("resolve: no verb-specific flags, only global accepted", () => {
		const unknown = detectUnknownFlags("resolve", "inc", {
			errorMessage: "test",
		});
		assert.deepStrictEqual(unknown, ["errorMessage"]);
	});

	test("ignores undefined and false values", () => {
		const unknown = detectUnknownFlags("get", "process-definition", {
			bogus: undefined,
			fake: false,
			xml: true,
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("unknown verb returns empty (no false positives for unregistered verbs)", () => {
		const unknown = detectUnknownFlags("nonexistent-verb", "any", {
			profile: "dev",
		});
		assert.deepStrictEqual(unknown, []);
	});

	test("unknown verb returns empty even with non-global flags", () => {
		const unknown = detectUnknownFlags("nonexistent-verb", "any", {
			weirdFlag: "xyz",
		});
		assert.deepStrictEqual(unknown, []);
	});
});

// ─── Structural invariant: every registry verb gets detection coverage ───────

describe("detectUnknownFlags — structural coverage", () => {
	test("every verb in COMMAND_REGISTRY gets unknown-flag detection that rejects invented flags", () => {
		for (const verb of Object.keys(REGISTRY)) {
			const def = REGISTRY[verb];
			const resource = def.resources?.[0] ?? "any";
			const unknown = detectUnknownFlags(verb, resource, {
				zzz_invented_flag: "value",
			});
			assert.ok(
				unknown.includes("zzz_invented_flag"),
				`detectUnknownFlags('${verb}', '${resource}', ...) failed to detect invented flag`,
			);
		}
	});

	test("every verb accepts all global flags without flagging them", () => {
		for (const verb of Object.keys(REGISTRY)) {
			const def = REGISTRY[verb];
			const resource = def.resources?.[0] ?? "any";
			const globalValues = Object.fromEntries(
				Object.keys(GLOBAL_FLAGS).map((k) => [k, "test-value"]),
			);
			const unknown = detectUnknownFlags(verb, resource, globalValues);
			assert.deepStrictEqual(
				unknown,
				[],
				`detectUnknownFlags('${verb}', '${resource}', ...) incorrectly flagged global flags: ${unknown.join(", ")}`,
			);
		}
	});

	test("every verb accepts its own registered flags without flagging them", () => {
		// Verbs with resourceFlags scope flags per-resource — test each resource separately.
		// Verbs without resourceFlags use the full verb-level flag set.
		for (const verb of Object.keys(REGISTRY)) {
			const def = REGISTRY[verb];
			if (def.resourceFlags) {
				// Test each resource entry in resourceFlags
				for (const [resource, resFlags] of Object.entries(def.resourceFlags)) {
					const verbValues = Object.fromEntries(
						Object.keys(resFlags).map((k) => [k, "test-value"]),
					);
					const unknown = detectUnknownFlags(verb, resource, verbValues);
					assert.deepStrictEqual(
						unknown,
						[],
						`detectUnknownFlags('${verb}', '${resource}', ...) incorrectly flagged resource flags: ${unknown.join(", ")}`,
					);
				}
			} else {
				const resource = def.resources?.[0] ?? "any";
				const verbValues = Object.fromEntries(
					Object.keys(def.flags).map((k) => [k, "test-value"]),
				);
				const unknown = detectUnknownFlags(verb, resource, verbValues);
				assert.deepStrictEqual(
					unknown,
					[],
					`detectUnknownFlags('${verb}', '${resource}', ...) incorrectly flagged verb flags: ${unknown.join(", ")}`,
				);
			}
		}
	});
});

// ─── free-text search (`search <text>`) ─────────────────────────────────────

describe("detectUnknownFlags — free-text search bucket", () => {
	test("accepts --text with no resource", () => {
		assert.deepStrictEqual(detectUnknownFlags("search", "", { text: "x" }), []);
	});

	test("rejects an unknown flag with no resource", () => {
		const unknown = detectUnknownFlags("search", "", { bogusFlag: "x" });
		assert.ok(unknown.includes("bogusFlag"), `got ${unknown.join(", ")}`);
	});
});

describe("rejectUnsupportedDateFilter — free-text search", () => {
	beforeEach(setup);
	afterEach(teardown);

	for (const flag of ["between", "dateField"]) {
		test(`rejects --${flag} for search <text>`, () => {
			assert.throws(
				() =>
					rejectUnsupportedDateFilter("search", "order-123", { [flag]: "x" }),
				/process\.exit\(1\)/,
			);
			assert.ok(
				errorSpy
					.join("\n")
					.includes(`--${flag} is not supported for 'search <text>'`),
				errorSpy.join("\n"),
			);
		});
	}

	test("passes search <text> without date flags", () => {
		rejectUnsupportedDateFilter("search", "order-123", { between: false });
	});
});
