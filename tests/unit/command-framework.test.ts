/**
 * Unit tests for src/command-framework.ts
 *
 * Tests the command definition framework:
 * - deserializeFlags: runtime deserialization of raw CLI values
 * - deserializePositionals: runtime deserialization of positional args
 * - InferFlags / InferPositionals: type-level inference (compile-time)
 * - ResolvedFlags / ResolvedPositionals: registry-derived type resolution
 * - defineCommand: registry-derived type inference
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	ProcessDefinitionKey,
	ProcessInstanceKey,
} from "@camunda8/orchestration-cluster-api";
import {
	type CommandContext,
	type CommandResult,
	createDryRun,
	defineCommand,
	deserializeFlags,
	type InferFlags,
	type InferPositionals,
	invalidPositionalMessage,
	operationInputOf,
	type ResolvedFlags,
	type ResolvedPositionals,
} from "../../src/framework/command-framework.ts";
import type {
	FlagDef,
	OperationCommandDef,
} from "../../src/framework/command-registry.ts";
import { callOperationRequest } from "../../src/services/operations.ts";
import { makeMockClient, makeMockLogger } from "../utils/mocks.ts";

// ─── Test flag schemas ───────────────────────────────────────────────────────

const STRING_FLAGS = {
	name: { type: "string", description: "A name" },
	email: { type: "string", description: "An email" },
} as const satisfies Record<string, FlagDef>;

const BOOLEAN_FLAGS = {
	verbose: { type: "boolean", description: "Verbose output" },
	force: { type: "boolean", description: "Force action" },
} as const satisfies Record<string, FlagDef>;

const VALIDATED_FLAGS = {
	processDefinitionKey: {
		type: "string",
		description: "PD key",
		validate: ProcessDefinitionKey.assumeExists,
	},
	processInstanceKey: {
		type: "string",
		description: "PI key",
		validate: ProcessInstanceKey.assumeExists,
	},
} as const satisfies Record<string, FlagDef>;

const MIXED_FLAGS = {
	name: { type: "string", description: "Name" },
	verbose: { type: "boolean", description: "Verbose" },
	processDefinitionKey: {
		type: "string",
		description: "PD key",
		validate: ProcessDefinitionKey.assumeExists,
	},
} as const satisfies Record<string, FlagDef>;

const MULTIPLE_FLAGS = {
	header: { type: "string", multiple: true, description: "A header" },
} as const satisfies Record<string, FlagDef>;

const MULTIPLE_VALIDATED_FLAGS = {
	pdKeys: {
		type: "string",
		multiple: true,
		description: "Repeatable, validated PD keys",
		validate: ProcessDefinitionKey.assumeExists,
	},
} as const satisfies Record<string, FlagDef>;

const REQUIRED_MULTIPLE_FLAGS = {
	header: {
		type: "string",
		multiple: true,
		required: true,
		description: "A required, repeatable header",
	},
} as const satisfies Record<string, FlagDef>;

// ═══════════════════════════════════════════════════════════════════════════════
//  deserializeFlags — runtime behaviour
// ═══════════════════════════════════════════════════════════════════════════════

describe("deserializeFlags", () => {
	// ─── String flags ────────────────────────────────────────────────────────

	test("extracts string values", () => {
		const result = deserializeFlags(
			{ name: "Alice", email: "a@b.com" },
			STRING_FLAGS,
		);
		assert.strictEqual(result.name, "Alice");
		assert.strictEqual(result.email, "a@b.com");
	});

	test("undefined for missing string flags", () => {
		const result = deserializeFlags({}, STRING_FLAGS);
		assert.strictEqual(result.name, undefined);
		assert.strictEqual(result.email, undefined);
	});

	test("undefined for non-string values in string flags", () => {
		const result = deserializeFlags({ name: 42, email: true }, STRING_FLAGS);
		assert.strictEqual(result.name, undefined);
		assert.strictEqual(result.email, undefined);
	});

	// ─── Boolean flags ───────────────────────────────────────────────────────

	test("extracts boolean values", () => {
		const result = deserializeFlags(
			{ verbose: true, force: false },
			BOOLEAN_FLAGS,
		);
		assert.strictEqual(result.verbose, true);
		// false is treated as "not set" (same as CLI convention)
		assert.strictEqual(result.force, undefined);
	});

	test("undefined for missing boolean flags", () => {
		const result = deserializeFlags({}, BOOLEAN_FLAGS);
		assert.strictEqual(result.verbose, undefined);
		assert.strictEqual(result.force, undefined);
	});

	// ─── Validated flags ─────────────────────────────────────────────────────

	test("calls validator for string values", () => {
		const result = deserializeFlags(
			{ processDefinitionKey: "12345", processInstanceKey: "67890" },
			VALIDATED_FLAGS,
		);
		assert.strictEqual(result.processDefinitionKey, "12345");
		assert.strictEqual(result.processInstanceKey, "67890");
	});

	test("undefined for missing validated flags", () => {
		const result = deserializeFlags({}, VALIDATED_FLAGS);
		assert.strictEqual(result.processDefinitionKey, undefined);
		assert.strictEqual(result.processInstanceKey, undefined);
	});

	test("skips validator for empty string", () => {
		const result = deserializeFlags(
			{ processDefinitionKey: "" },
			VALIDATED_FLAGS,
		);
		assert.strictEqual(result.processDefinitionKey, undefined);
	});

	test("skips validator for undefined", () => {
		const result = deserializeFlags(
			{ processDefinitionKey: undefined },
			VALIDATED_FLAGS,
		);
		assert.strictEqual(result.processDefinitionKey, undefined);
	});

	// ─── Mixed flags ─────────────────────────────────────────────────────────

	test("handles mixed flag types in one schema", () => {
		const result = deserializeFlags(
			{ name: "Alice", verbose: true, processDefinitionKey: "999" },
			MIXED_FLAGS,
		);
		assert.strictEqual(result.name, "Alice");
		assert.strictEqual(result.verbose, true);
		assert.strictEqual(result.processDefinitionKey, "999");
	});

	test("ignores values not in schema", () => {
		const result = deserializeFlags(
			{ name: "Alice", bogus: "ignored" },
			STRING_FLAGS,
		);
		assert.strictEqual(result.name, "Alice");
		// bogus is not in the result because it's not in the schema
		assert.ok(!Object.hasOwn(result, "bogus"));
	});

	test("only includes keys from schema", () => {
		const result = deserializeFlags(
			{ name: "Alice", extra1: "x", extra2: "y" },
			STRING_FLAGS,
		);
		const keys = Object.keys(result);
		assert.deepStrictEqual(keys.sort(), ["email", "name"]);
	});

	// ─── multiple:true flags ─────────────────────────────────────────────────

	test("collects repeated multiple:true flags into an array", () => {
		const result = deserializeFlags(
			{ header: ["X-A: 1", "X-B: 2"] },
			MULTIPLE_FLAGS,
		);
		assert.deepStrictEqual(result.header, ["X-A: 1", "X-B: 2"]);
	});

	test("wraps a single multiple:true value in a one-element array", () => {
		// node:util parseArgs returns a plain string, not an array, when a
		// multiple:true flag is supplied exactly once.
		const result = deserializeFlags({ header: "X-A: 1" }, MULTIPLE_FLAGS);
		assert.deepStrictEqual(result.header, ["X-A: 1"]);
	});

	test("undefined for missing multiple:true flags", () => {
		const result = deserializeFlags({}, MULTIPLE_FLAGS);
		assert.strictEqual(result.header, undefined);
	});

	test("filters out empty-string entries from multiple:true flags", () => {
		const result = deserializeFlags(
			{ header: ["X-A: 1", "", "X-B: 2"] },
			MULTIPLE_FLAGS,
		);
		assert.deepStrictEqual(result.header, ["X-A: 1", "X-B: 2"]);
	});

	test("undefined when every multiple:true entry is empty", () => {
		const result = deserializeFlags({ header: [""] }, MULTIPLE_FLAGS);
		assert.strictEqual(result.header, undefined);
	});

	// ─── multiple:true combined with validate ───────────────────────────────

	test("applies validate to every element of a multiple:true flag", () => {
		const result = deserializeFlags(
			{ pdKeys: ["111", "222"] },
			MULTIPLE_VALIDATED_FLAGS,
		);
		assert.deepStrictEqual(result.pdKeys, [
			ProcessDefinitionKey.assumeExists("111"),
			ProcessDefinitionKey.assumeExists("222"),
		]);
	});

	test("applies validate to a single multiple:true value wrapped into an array", () => {
		const result = deserializeFlags(
			{ pdKeys: "111" },
			MULTIPLE_VALIDATED_FLAGS,
		);
		assert.deepStrictEqual(result.pdKeys, [
			ProcessDefinitionKey.assumeExists("111"),
		]);
	});

	test("undefined for a missing multiple:true + validate flag", () => {
		const result = deserializeFlags({}, MULTIPLE_VALIDATED_FLAGS);
		assert.strictEqual(result.pdKeys, undefined);
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
//  InferFlags — compile-time type verification
// ═══════════════════════════════════════════════════════════════════════════════

describe("InferFlags — type inference (compile-time)", () => {
	test("string flags infer to string | undefined", () => {
		// This test verifies at compile time that the types are correct.
		// If InferFlags is wrong, this file won't compile.
		type Result = InferFlags<typeof STRING_FLAGS>;
		const _check: Result = { name: "Alice", email: undefined };
		assert.ok(true, "compiles");
	});

	test("boolean flags infer to boolean | undefined", () => {
		type Result = InferFlags<typeof BOOLEAN_FLAGS>;
		const _check: Result = { verbose: true, force: undefined };
		assert.ok(true, "compiles");
	});

	test("validated flags infer to branded type | undefined", () => {
		type Result = InferFlags<typeof VALIDATED_FLAGS>;
		// ProcessDefinitionKey.assumeExists returns ProcessDefinitionKey
		const pdKey = ProcessDefinitionKey.assumeExists("123");
		const piKey = ProcessInstanceKey.assumeExists("456");
		const _check: Result = {
			processDefinitionKey: pdKey,
			processInstanceKey: piKey,
		};
		assert.ok(true, "compiles");
	});

	test("mixed flags preserve distinct types per key", () => {
		type Result = InferFlags<typeof MIXED_FLAGS>;
		const pdKey = ProcessDefinitionKey.assumeExists("999");
		const _check: Result = {
			name: "Alice",
			verbose: true,
			processDefinitionKey: pdKey,
		};
		assert.ok(true, "compiles");
	});

	test("multiple:true flags infer to string[] | undefined", () => {
		type Result = InferFlags<typeof MULTIPLE_FLAGS>;
		const _withValues: Result = { header: ["X-A: 1", "X-B: 2"] };
		const _withoutValues: Result = { header: undefined };
		assert.ok(true, "compiles");
	});

	test("multiple:true + validate infers to the validator's branded array type", () => {
		type Result = InferFlags<typeof MULTIPLE_VALIDATED_FLAGS>;
		const pdKey = ProcessDefinitionKey.assumeExists("111");
		const _withValues: Result = { pdKeys: [pdKey] };
		const _withoutValues: Result = { pdKeys: undefined };
		assert.ok(true, "compiles");
	});

	test("multiple:true + required:true infers to a non-optional array", () => {
		type Result = InferFlags<typeof REQUIRED_MULTIPLE_FLAGS>;
		// No `| undefined` variant — validateFlags's presence check already
		// covers a repeated flag's array, so this must compile without it.
		const _check: Result = { header: ["X-A: 1"] };
		assert.ok(true, "compiles");
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
//  defineCommand — registry-derived type inference
// ═══════════════════════════════════════════════════════════════════════════════

describe("defineCommand", () => {
	test("returns verb and resource", () => {
		const cmd = defineCommand(
			"get",
			"process-definition",
			async () => ({ kind: "get", data: {} }) satisfies CommandResult,
		);
		assert.strictEqual(cmd.verb, "get");
		assert.strictEqual(cmd.resource, "process-definition");
	});

	test("handler receives typed flags from registry (compile-time)", () => {
		// get pd has resourceFlags including xml (boolean)
		defineCommand("get", "process-definition", async (_ctx, flags) => {
			const _xml: boolean | undefined = flags.xml;
			void _xml;
			return { kind: "get", data: {} } satisfies CommandResult;
		});
		assert.ok(true, "compiles — flags.xml is boolean | undefined");
	});

	test("handler receives typed positionals from registry (compile-time)", () => {
		// get pd has resourcePositionals with key (required, ProcessDefinitionKey)
		defineCommand("get", "process-definition", async (_ctx, _flags, args) => {
			const _key: ReturnType<typeof ProcessDefinitionKey.assumeExists> =
				args.key;
			void _key;
			return { kind: "get", data: {} } satisfies CommandResult;
		});
		assert.ok(true, "compiles — args.key is ProcessDefinitionKey");
	});

	test("verb without resourceFlags gets verb-level flags (compile-time)", () => {
		// delete has no resourceFlags — uses verb-level flags (empty object)
		defineCommand("delete", "user", async (_ctx, flags) => {
			// flags should be an empty record — no keys
			void flags;
			return { kind: "get", data: {} } satisfies CommandResult;
		});
		assert.ok(true, "compiles — verb-level flags used as fallback");
	});

	test("verb without resourcePositionals gets empty args (compile-time)", () => {
		// search has no resourcePositionals
		defineCommand("search", "process-instance", async (_ctx, _flags, args) => {
			// args should be Record<string, never> — empty
			void args;
			return { kind: "get", data: {} } satisfies CommandResult;
		});
		assert.ok(true, "compiles — no positionals");
	});

	test("execute deserializes and calls handler", async () => {
		let receivedKey: unknown;
		let receivedXml: unknown;

		const cmd = defineCommand(
			"get",
			"process-definition",
			async (_ctx, flags, args) => {
				receivedXml = flags.xml;
				receivedKey = args.key;
				return { kind: "get", data: {} } satisfies CommandResult;
			},
		);

		// Simulate dispatch. The handler under test does not touch ctx.client,
		// and it does not log directly, but cmd.execute() may still use
		// ctx.logger when rendering a non-undefined CommandResult. The stubs
		// below cross the unavoidable test/SDK boundary via tests/utils/mocks.ts.
		const mockLogger = makeMockLogger();
		const mockClient = makeMockClient();
		const mockCtx: CommandContext = {
			client: mockClient,
			logger: mockLogger,
			tenantId: undefined,
			resource: "process-definition",
			positionals: ["12345"],
			sortOrder: "asc",
			sortBy: undefined,
			limit: undefined,
			all: undefined,
			between: undefined,
			dateField: undefined,
			version: undefined,
			isDryRun: false,
			dryRun: createDryRun(false),
			verbose: false,
			quiet: false,
			profile: undefined,
			yes: false,
		};

		await cmd.execute(mockCtx, { xml: true }, ["12345"]);
		assert.strictEqual(receivedXml, true);
		assert.strictEqual(receivedKey, "12345");
	});

	test("handler receives CommandContext", () => {
		defineCommand("get", "process-definition", async (ctx) => {
			const _logger = ctx.logger;
			const _resource: string = ctx.resource;
			const _positionals: string[] = ctx.positionals;
			void _logger;
			void _resource;
			void _positionals;
			return { kind: "get", data: {} } satisfies CommandResult;
		});
		assert.ok(true, "compiles with CommandContext");
	});
});

// ═══════════════════════════════════════════════════════════════════════════════
//  ResolvedFlags / ResolvedPositionals — compile-time type resolution
// ═══════════════════════════════════════════════════════════════════════════════

describe("ResolvedFlags / ResolvedPositionals (compile-time)", () => {
	test("ResolvedFlags for get pd is resource-scoped", () => {
		type Flags = ResolvedFlags<"get", "process-definition">;
		// Should have xml (from GET_PD_FLAGS), not userTask (from GET_FORM_FLAGS)
		const _check: InferFlags<Flags> = { xml: true };
		assert.ok(true, "compiles — scoped to pd flags");
	});

	test("ResolvedFlags for get form is resource-scoped", () => {
		type Flags = ResolvedFlags<"get", "form">;
		// Should have userTask and processDefinition (plus ut/pd aliases) from GET_FORM_FLAGS
		const _check: InferFlags<Flags> = {
			userTask: true,
			ut: undefined,
			processDefinition: undefined,
			pd: undefined,
		};
		assert.ok(true, "compiles — scoped to form flags");
	});

	test("ResolvedFlags for verb without resourceFlags falls back to verb-level", () => {
		type Flags = ResolvedFlags<"delete", "user">;
		// delete has flags: {} — so InferFlags should be empty record
		const _check: InferFlags<Flags> = {};
		assert.ok(true, "compiles — falls back to verb-level flags");
	});

	test("ResolvedPositionals for get pd has key", () => {
		type Pos = ResolvedPositionals<"get", "process-definition">;
		type Args = InferPositionals<Pos>;
		const pdKey = ProcessDefinitionKey.assumeExists("123");
		const _check: Args = { key: pdKey };
		assert.ok(true, "compiles — key is ProcessDefinitionKey");
	});

	test("ResolvedPositionals for verb without resourcePositionals is empty", () => {
		type Pos = ResolvedPositionals<"search", "process-instance">;
		type Args = InferPositionals<Pos>;
		const _check: Args = {};
		void _check;
		assert.ok(true, "compiles — empty positionals");
	});
});

describe("invalidPositionalMessage", () => {
	test("names the key and says it must be a number for a non-numeric key", () => {
		let error: unknown;
		try {
			ProcessInstanceKey.assumeExists("abc");
		} catch (e) {
			error = e;
		}
		assert.ok(error, "SDK should reject a non-numeric key");
		assert.strictEqual(
			invalidPositionalMessage("key", "process-instance", "abc", error),
			"Invalid process instance key 'abc': it must be a number",
		);
	});

	test("keeps an already descriptive name and strips ANSI codes", () => {
		assert.strictEqual(
			invalidPositionalMessage(
				"processInstanceKey",
				"process-instance",
				"x",
				new Error("\x1b[31mbad value\x1b[0m"),
			),
			"Invalid process instance key 'x': bad value",
		);
	});
});

describe("operationInputOf (registry operation commands)", () => {
	const def = {
		operation: "resolveIncident",
		positionals: { key: "incidentKey" },
		flags: { operationReference: "operationReference" },
	} satisfies OperationCommandDef;

	test("maps a given flag to its operation input field", () => {
		assert.deepStrictEqual(
			operationInputOf(def, { operationReference: 7 }, {}),
			{ operationReference: 7 },
		);
	});

	test("omits flags and positionals that were not given", () => {
		assert.deepStrictEqual(
			operationInputOf(def, { operationReference: undefined }, {}),
			{},
		);
	});

	test("combines positionals and flags; preview carries both", () => {
		const input = operationInputOf(
			def,
			{ operationReference: 7, unrelated: "x" },
			{ key: "2251799813685001" },
		);
		assert.deepStrictEqual(input, {
			incidentKey: "2251799813685001",
			operationReference: 7,
		});
		const preview = callOperationRequest(
			{ operation: def.operation, input },
			undefined,
			{ restAddress: "http://localhost:8080/v2" },
		);
		assert.strictEqual(preview.method, "POST");
		assert.strictEqual(
			preview.url,
			"http://localhost:8080/v2/incidents/2251799813685001/resolution",
		);
		assert.deepStrictEqual(preview.body, { operationReference: 7 });
	});

	const failDef = {
		operation: "failJob",
		positionals: { key: "jobKey" },
		flags: {
			retries: { field: "retries", parse: (v: unknown) => Number(v) },
			errorMessage: {
				field: "errorMessage",
				parse: (v: unknown) => (v ? v : undefined),
			},
		},
		defaults: { retries: 0, errorMessage: "default" },
	} satisfies OperationCommandDef;

	test("applies defaults when no flag sets the field", () => {
		assert.deepStrictEqual(operationInputOf(failDef, {}, { key: "1" }), {
			retries: 0,
			errorMessage: "default",
			jobKey: "1",
		});
	});

	test("a parsed flag overrides its default; undefined keeps it", () => {
		assert.deepStrictEqual(
			operationInputOf(
				failDef,
				{ retries: "3", errorMessage: "" },
				{ key: "1" },
			),
			{ retries: 3, errorMessage: "default", jobKey: "1" },
		);
	});
});
