/**
 * c8ctl-plugin-feel
 *
 * Evaluate FEEL expressions against a Camunda cluster (default) or
 * locally via feelin (--engine local).
 *
 * Usage:
 *   c8ctl feel evaluate '<expression>' [--vars '{...}'] [--tenant <id>] [--engine cluster|local]
 */

import { styleText } from "node:util";
import {
	type EvalContext,
	type EvaluationResult,
	evaluate as feelinEvaluate,
} from "feelin";
import { C8ctlError, isC8ctlError } from "../../src/core/c8ctl-error.ts";
import type { Logger } from "../../src/core/logger.ts";
import { displayRequestUrl } from "../../src/core/redact.ts";
import type {} from "../../src/core/runtime.ts";
import { previewRequest } from "../../src/framework/command-framework.ts";
import {
	loginTargetForProfile,
	showLoginTarget,
} from "../../src/framework/login-target.ts";
import type {
	PluginCommands,
	PluginCtx,
	PluginMetadata,
} from "../../src/framework/plugins/plugin-loader.ts";
import {
	evaluateExpression,
	evaluateExpressionRequest,
	normalizeExpression,
} from "../../src/services/expressions.ts";
import { parseJsonObjectFlag } from "../../src/utils/shared/variables-input.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;

// ---------------------------------------------------------------------------
// Local types
// ---------------------------------------------------------------------------

type Engine = "cluster" | "local";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

// `--variables` is the name the core commands use for the same input.
const JSON_VARIABLES_FLAGS = ["vars", "variables"] as const;

// `flag` is the name the user typed, so errors can repeat it.
type JsonVariables = {
	flag: (typeof JSON_VARIABLES_FLAGS)[number];
	raw: string;
};

type ParsedArgs = {
	engine: Engine;
	vars: JsonVariables | undefined;
	varArgs: string[];
	tenant: string | undefined;
	positionals: string[];
	error: string | null;
};

type ParsedVar = { path: string; value: unknown };

// Warning shape:
// - `message` is always present (cluster + local).
// - `type` and `position` are only emitted by the local feelin engine —
//   the cluster API's ExpressionEvaluationWarningItem only carries a
//   message. JSON consumers must handle absence.
type EvaluationWarning = {
	message: string;
	type?: string;
	position?: { from: number; to: number };
};

type EvaluationOutput = {
	expression: string;
	result: unknown;
	warnings: EvaluationWarning[];
};

type ClusterErrorClassification = {
	title: string;
	hint: string | null;
};

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

function parseArgs(args: string[]): ParsedArgs {
	const result: ParsedArgs = {
		engine: "cluster",
		vars: undefined,
		varArgs: [],
		tenant: undefined,
		positionals: [],
		error: null,
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--") {
			result.positionals.push(...args.slice(i + 1));
			break;
		}

		if (arg === "--engine" || arg.startsWith("--engine=")) {
			const value = arg.includes("=")
				? arg.slice("--engine=".length)
				: args[++i];
			if (value !== "cluster" && value !== "local") {
				result.error = `Invalid --engine value '${value}'. Expected 'cluster' or 'local'.`;
				return result;
			}
			result.engine = value;
			continue;
		}

		const jsonFlag = JSON_VARIABLES_FLAGS.find(
			(name) => arg === `--${name}` || arg.startsWith(`--${name}=`),
		);
		if (jsonFlag) {
			if (result.vars && result.vars.flag !== jsonFlag) {
				result.error = "Use either --variables or --vars, not both";
				return result;
			}
			if (arg === `--${jsonFlag}`) {
				const next = args[i + 1];
				if (next === undefined || next.startsWith("-")) {
					result.error = `--${jsonFlag} requires a JSON object value (e.g. --${jsonFlag} '{"a":1}')`;
					return result;
				}
				result.vars = { flag: jsonFlag, raw: args[++i] };
			} else {
				result.vars = {
					flag: jsonFlag,
					raw: arg.slice(`--${jsonFlag}=`.length),
				};
			}
			continue;
		}

		if (arg === "--var") {
			const next = args[i + 1];
			if (next === undefined || next.startsWith("-")) {
				result.error = "--var requires a value (e.g. --var x=42)";
				return result;
			}
			result.varArgs.push(next);
			i++;
			continue;
		}
		if (arg.startsWith("--var=")) {
			result.varArgs.push(arg.slice("--var=".length));
			continue;
		}

		if (arg === "--tenant" || arg.startsWith("--tenant=")) {
			if (arg === "--tenant") {
				const next = args[i + 1];
				if (next === undefined || next.startsWith("-")) {
					result.error = "--tenant requires a value";
					return result;
				}
				result.tenant = args[++i];
			} else {
				const value = arg.slice("--tenant=".length);
				if (!value) {
					result.error = "--tenant requires a value";
					return result;
				}
				result.tenant = value;
			}
			continue;
		}

		if (arg.startsWith("-")) {
			// Double-dash unknown flags are always errors.
			// Single-dash tokens before the expression are accepted as the
			// expression itself: FEEL expressions can start with `-` (e.g. `-1`,
			// `-a`). Once the expression is captured, a lone `-x` is an error.
			if (arg.startsWith("--") || result.positionals.length > 0) {
				result.error = `Unknown flag: ${arg}`;
				return result;
			}
			result.positionals.push(arg);
			continue;
		}

		result.positionals.push(arg);
	}

	return result;
}

/**
 * Parse a `--var key=value` arg.
 * The value is parsed as JSON; if that fails (e.g. unquoted strings,
 * shell-friendly inputs), the raw text is used as a string literal.
 *
 *   --var x=42              → { path: 'x', value: 42 }
 *   --var x=hello           → { path: 'x', value: 'hello' }
 *   --var x=true            → { path: 'x', value: true }
 *   --var x=null            → { path: 'x', value: null }
 *   --var x=[1,2,3]         → { path: 'x', value: [1,2,3] }
 *   --var person.name=Alice → { path: 'person.name', value: 'Alice' }
 */
function parseVarArg(arg: string): ParsedVar {
	const eqIdx = arg.indexOf("=");
	if (eqIdx === -1) {
		throw new Error(
			`Invalid --var format: "${arg}". Expected key=value (e.g. --var x=42)`,
		);
	}
	const path = arg.slice(0, eqIdx);
	const rawValue = arg.slice(eqIdx + 1);

	if (path.length === 0) {
		throw new Error(`Invalid --var format: "${arg}". Path is empty.`);
	}
	if (path.split(".").some((segment) => segment.length === 0)) {
		throw new Error(
			`Invalid --var path "${path}": empty path segment (consecutive dots or leading/trailing dot).`,
		);
	}

	let value: unknown;
	try {
		value = JSON.parse(rawValue);
	} catch {
		value = rawValue;
	}

	return { path, value };
}

function describeType(value: unknown): string {
	if (value === null) {
		return "null";
	}
	if (Array.isArray(value)) {
		return "array";
	}
	return typeof value;
}

/**
 * Walk a dot path on `target` and assign `value` at the leaf.
 * Throws when an intermediate path segment is already a non-object
 * (you can't nest a property under a scalar/array/null).
 *
 * Replacing an object with a scalar at the leaf is allowed (last
 * write wins) — only nesting into a non-object fails.
 */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeKey(key: string, path: string): void {
	if (FORBIDDEN_KEYS.has(key)) {
		throw new Error(
			`Cannot set --var ${path}: '${key}' is a reserved property name.`,
		);
	}
}

function setNestedValue(
	target: Record<string, unknown>,
	path: string,
	value: unknown,
): void {
	const keys = path.split(".");
	let cursor: Record<string, unknown> = target;

	for (let i = 0; i < keys.length - 1; i++) {
		const key = keys[i];
		assertSafeKey(key, path);
		const hasOwn = Object.hasOwn(cursor, key);
		const existing = cursor[key];
		if (!hasOwn || existing === undefined) {
			const next: Record<string, unknown> = Object.create(null);
			Object.defineProperty(cursor, key, {
				value: next,
				writable: true,
				enumerable: true,
				configurable: true,
			});
			cursor = next;
		} else if (isRecord(existing)) {
			cursor = existing;
		} else {
			const sofar = keys.slice(0, i + 1).join(".");
			throw new Error(
				`Cannot set --var ${path}: '${sofar}' is of type ${describeType(existing)}; cannot nest a property under it.`,
			);
		}
	}

	const leafKey = keys[keys.length - 1];
	assertSafeKey(leafKey, path);
	Object.defineProperty(cursor, leafKey, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

/**
 * Build the final variables context: start from the JSON variables, then
 * apply each `--var` in order. Conflicts (nesting into a scalar)
 * throw immediately with the offending path.
 */
function buildVariables(
	vars: JsonVariables | undefined,
	varArgs: string[],
): Record<string, unknown> | undefined {
	const fromJson = vars
		? parseJsonObjectFlag({
				raw: vars.raw,
				flag: { name: vars.flag, exampleFile: "vars.json" },
			})
		: undefined;
	if (varArgs.length === 0) {
		return fromJson;
	}

	const merged: Record<string, unknown> = fromJson
		? structuredClone(fromJson)
		: {};
	for (const arg of varArgs) {
		const { path, value } = parseVarArg(arg);
		setNestedValue(merged, path, value);
	}
	return merged;
}

// ---------------------------------------------------------------------------
// Cluster engine
// ---------------------------------------------------------------------------

const LOCAL_HINT =
	"use `--engine local` to evaluate via feelin (note: feelin doesn't support all Camunda FEEL extensions; result may differ from cluster)";

const PARSE_ERROR_PREFIX_RE =
	/^Command 'EVALUATE' rejected with code '[A-Z_]+': /;

/**
 * Strip the verbose Zeebe prefix from parse-error details.
 *   "Command 'EVALUATE' rejected with code 'INVALID_ARGUMENT': Failed to parse ..."
 * → "Failed to parse ..."
 */
function cleanParseDetail(detail: string): string {
	return detail.replace(PARSE_ERROR_PREFIX_RE, "");
}

/**
 * Translate an SDK / fetch error into a `{ title, hint }` pair we can render.
 *
 * We special-case the cluster responses where the user's action differs:
 *
 *   - 400: surface the cleaned parse-error detail so the user can fix the
 *     expression they typed.
 *   - 401 / 403: auth failed — the cluster is reachable, the user needs to
 *     re-authenticate or check permissions.
 *   - 404: tell the user the cluster doesn't support FEEL evaluation yet
 *     (requires Camunda 8.9+) and point at the local engine.
 *
 * Everything else — 5xx and any kind of network / transport failure —
 * collapses to a single generic "cannot connect" message plus the
 * local-engine hint. Trying to map specific Node/undici error codes is
 * fragile across platforms (Linux fetch failures don't always preserve the
 * underlying code on the cause chain) and the precise variant doesn't change
 * what the user can do about it.
 */
function classifyClusterError(error: unknown): ClusterErrorClassification {
	// SDK errors expose the HTTP status as either `status` or `statusCode`
	// depending on which layer raised them (see src/commands/forms.ts).
	const status = isRecord(error)
		? typeof error.status === "number"
			? error.status
			: typeof error.statusCode === "number"
				? error.statusCode
				: undefined
		: undefined;
	if (isRecord(error) && status !== undefined) {
		const title = typeof error.title === "string" ? error.title : undefined;
		const detail = typeof error.detail === "string" ? error.detail : undefined;

		if (status === 400) {
			const cleaned = detail
				? cleanParseDetail(detail)
				: title || "Invalid expression";
			return { title: cleaned, hint: null };
		}
		if (status === 401 || title === "UNAUTHENTICATED") {
			return {
				title: `Authentication failed (${status}). Run \`c8ctl auth login\` to refresh.`,
				hint: LOCAL_HINT,
			};
		}
		if (status === 403 || title === "PERMISSION_DENIED") {
			return {
				title: `Authorization failed (${status}): not permitted to evaluate expressions.`,
				hint: LOCAL_HINT,
			};
		}
		if (status === 404 || title === "NOT_FOUND") {
			return {
				title:
					"Cluster does not support FEEL evaluation (404). Requires Camunda 8.9+.",
				hint: LOCAL_HINT,
			};
		}
	}

	return {
		title:
			"Cannot connect to Camunda cluster. Verify the endpoint URL, credentials, and that the cluster is reachable.",
		hint: LOCAL_HINT,
	};
}

/** An error with this message that keeps the code and problem of `error`. */
function withMessage(error: unknown, message: string): Error {
	if (!isC8ctlError(error)) return new Error(message, { cause: error });
	const { code, field, problem, details } = error;
	return new C8ctlError(code, message, {
		field,
		problem,
		details,
		cause: error,
	});
}

async function evaluateCluster({
	expression,
	variables,
	tenantId,
	profile,
}: {
	expression: string;
	variables: Record<string, unknown> | undefined;
	tenantId: string | undefined;
	profile: string | undefined;
}): Promise<EvaluationOutput> {
	let client: ReturnType<typeof c8ctl.createClient>;
	try {
		client = c8ctl.createClient(profile);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw withMessage(
			error,
			`No cluster configured: ${message}\n${LOCAL_HINT}.`,
		);
	}

	try {
		const response = await evaluateExpression({
			target: { client },
			tenantId,
			expression,
			variables,
		});
		return {
			expression,
			result: response.result ?? null,
			warnings: response.warnings.map(({ message }) => ({ message })),
		};
	} catch (error) {
		// The user login gave no token: the message says what to do.
		if (isC8ctlError(error) && error.details?.userLogin === true) {
			throw withMessage(error, `${error.message}\n  Hint: ${LOCAL_HINT}`);
		}
		// The cluster's answer (status, title, detail) is the error's problem;
		// without one, the cluster was not reached.
		const classified = classifyClusterError(
			isC8ctlError(error) ? (error.problem ?? {}) : error,
		);
		const lines = [classified.title];
		if (classified.hint) lines.push(`  Hint: ${classified.hint}`);
		throw withMessage(error, lines.join("\n"));
	}
}

// ---------------------------------------------------------------------------
// Local engine (feelin)
// ---------------------------------------------------------------------------

function evaluateLocal({
	expression,
	variables,
}: {
	expression: string;
	variables: Record<string, unknown> | undefined;
}): EvaluationOutput {
	// feelin's `evaluate` expects the expression without the leading `=`.
	// Normalize first so we accept both forms identically across engines.
	const normalized = normalizeExpression(expression);
	const stripped = normalized.slice(1).trimStart();

	const context: EvalContext = variables ?? {};

	let raw: EvaluationResult<unknown>;
	try {
		raw = feelinEvaluate(stripped, context);
	} catch (error) {
		// Parse errors throw in feelin; surface as our standard shape.
		const message = error instanceof Error ? error.message : String(error);
		const wrapped = new Error(`Failed to parse expression: ${message}`);
		wrapped.cause = error;
		throw wrapped;
	}

	return {
		expression,
		result: raw.value === undefined ? null : raw.value,
		warnings: raw.warnings.map((w) => ({
			message: w.message,
			type: w.type,
			position: { from: w.position.from, to: w.position.to },
		})),
	};
}

// ---------------------------------------------------------------------------
// Output rendering
// ---------------------------------------------------------------------------

/**
 * Text-mode rendering. Strings stay unquoted (the README sells
 * `--var name=Alice` → `Alice` as the common case), so we need a
 * sentinel for actual null/undefined that won't collide with the FEEL
 * string `"null"`. `<null>` matches how other CLIs surface "no value".
 * The literal FEEL string `"<null>"` would still render identically,
 * but that's a contrived edge case; JSON mode is the unambiguous path.
 */
function formatResultForText(result: unknown): string {
	if (typeof result === "string") {
		return result;
	}
	if (result === null || result === undefined) {
		return "<null>";
	}
	return JSON.stringify(result, null, 2);
}

function renderText(logger: Logger, normalized: EvaluationOutput): void {
	logger.output(formatResultForText(normalized.result));
	if (normalized.warnings.length === 0) {
		return;
	}

	const count = normalized.warnings.length;
	const noun = count === 1 ? "warning" : "warnings";
	logger.output("");
	logger.output(styleText(["bold", "yellow"], `⚠ ${count} ${noun}:`));
	for (const w of normalized.warnings) {
		// Engine-conditional: feelin's local engine carries a WarningType
		// (NO_VARIABLE_FOUND, INVALID_TYPE, …) we surface as a trailing
		// dim parenthetical — same visual rhythm as bpmn lint's rule
		// column. Cluster has no type, so the row stays a plain message.
		const typeSuffix = w.type ? ` ${styleText("dim", `(${w.type})`)}` : "";
		logger.output(`  ${w.message}${typeSuffix}`);
	}
}

function renderJson(logger: Logger, normalized: EvaluationOutput): void {
	logger.json(normalized);
}

// ---------------------------------------------------------------------------
// Subcommand: evaluate
// ---------------------------------------------------------------------------

async function evaluateSubcommand(
	args: string[],
	profile: string | undefined,
): Promise<void> {
	const logger = c8ctl.getLogger();
	const parsed = parseArgs(args);

	if (parsed.error) {
		throw new Error(parsed.error);
	}

	const expression = parsed.positionals[0];
	if (!expression?.trim()) {
		throw new Error(
			"Missing expression. Usage: c8ctl feel evaluate '<expression>' [...]",
		);
	}
	if (parsed.positionals.length > 1) {
		throw new Error(
			`Unexpected positional argument: ${parsed.positionals[1]}. Wrap multi-word expressions in quotes.`,
		);
	}

	const variables = buildVariables(parsed.vars, parsed.varArgs);

	// Resolve the effective tenant: explicit --tenant wins; otherwise fall back
	// to the profile/session default via resolveTenantId (same path all other
	// cluster commands use, so CAMUNDA_DEFAULT_TENANT_ID / profile settings
	// are honoured without a redundant --tenant flag).
	const effectiveTenantId =
		parsed.engine === "cluster"
			? (parsed.tenant ?? c8ctl.resolveTenantId(profile))
			: parsed.tenant;

	if (parsed.engine === "local" && parsed.tenant) {
		logger.warn("--tenant has no effect with --engine local; ignored");
	}

	// Honour --dry-run for both engines: cluster prints the would-be
	// request payload; local prints the normalised expression + variables
	// that would be handed to feelin. Either way we return before doing
	// any actual evaluation.
	if (c8ctl.dryRun) {
		const normalizedExpression = normalizeExpression(expression);
		if (parsed.engine === "cluster") {
			const request = evaluateExpressionRequest(
				{ expression, variables },
				effectiveTenantId,
			);
			const payload = request.input;
			// Method and URL come from the SDK operation the evaluation calls,
			// resolved with the profile's base URL rules (the `/v2` suffix and
			// `exactBaseUrl`), like every core command's preview.
			const { method, url } = previewRequest(request, profile);
			// Display only: scheme, host and path (no user info or query).
			const endpoint = `${method} ${displayRequestUrl(url)}`;
			await showLoginTarget(logger, loginTargetForProfile(profile));
			if (c8ctl.outputMode === "json") {
				logger.json({
					dryRun: true,
					command: "feel evaluate",
					endpoint,
					payload,
				});
			} else {
				logger.output("Dry run — no cluster request sent.");
				logger.output(`  ${endpoint}`);
				logger.output(
					`  ${JSON.stringify(payload, null, 2).split("\n").join("\n  ")}`,
				);
			}
		} else {
			if (c8ctl.outputMode === "json") {
				logger.json({
					dryRun: true,
					command: "feel evaluate",
					engine: "local",
					expression: normalizedExpression,
					...(variables !== undefined ? { variables } : {}),
				});
			} else {
				logger.output("Dry run — no expression evaluated.");
				logger.output("  Engine: local (feelin)");
				logger.output(`  Expression: ${normalizedExpression}`);
				if (variables !== undefined) {
					logger.output(
						`  Variables: ${JSON.stringify(variables, null, 2).split("\n").join("\n  ")}`,
					);
				} else {
					logger.output("  Variables: none");
				}
			}
		}
		return;
	}

	const normalized =
		parsed.engine === "cluster"
			? await evaluateCluster({
					expression,
					variables,
					tenantId: effectiveTenantId,
					profile,
				})
			: evaluateLocal({ expression, variables });

	if (c8ctl.outputMode === "json") {
		renderJson(logger, normalized);
	} else {
		renderText(logger, normalized);
	}
}

/**
 * Reinject flags pre-parsed by the host (#366/#367) back into the args
 * array as `--name value` / `--name` tokens, so the plugin's hand-rolled
 * `parseArgs` still sees them. Repeated string flags arrive as arrays
 * (e.g. multiple `--var x=1 --var y=2`).
 */
function injectFlagsIntoArgs(
	args: readonly string[],
	flags: Record<string, unknown> | undefined,
): string[] {
	const out = [...args];
	if (!flags) {
		return out;
	}
	for (const [name, value] of Object.entries(flags)) {
		if (value === undefined || value === null) {
			continue;
		}
		if (typeof value === "boolean") {
			if (value) {
				out.push(`--${name}`);
			}
		} else if (Array.isArray(value)) {
			for (const item of value) {
				if (item !== undefined && item !== null) {
					out.push(`--${name}`, String(item));
				}
			}
		} else {
			out.push(`--${name}`, String(value));
		}
	}
	return out;
}

async function feelHandler(
	args: string[] | undefined,
	flags?: Record<string, unknown>,
	ctx?: PluginCtx,
): Promise<void> {
	const reinjected = injectFlagsIntoArgs(args ?? [], flags);
	const subcommand = reinjected[0];
	const subArgs = reinjected.slice(1);

	const validSubcommands: string[] = metadata.commands.feel.subcommands.map(
		(s) => s.name,
	);
	if (!subcommand || !validSubcommands.includes(subcommand)) {
		const logger = c8ctl.getLogger();
		const lead = subcommand
			? `Unknown subcommand '${subcommand}'.`
			: "c8ctl feel requires a subcommand.";
		logger.info(`${lead} Available: ${validSubcommands.join(", ")}`, {
			essential: true,
			stream: "stderr",
		});
		logger.info("Run 'c8ctl feel --help' for full usage.", {
			essential: true,
			stream: "stderr",
		});
		process.exitCode = 1;
		return;
	}

	try {
		if (subcommand === "evaluate")
			await evaluateSubcommand(subArgs, ctx?.profile);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const logger = c8ctl.getLogger();
		// JSON output carries the stable code; text output has the message once.
		logger.error(
			`Failed to feel ${subcommand}: ${message}`,
			logger.mode === "json" && isC8ctlError(error) ? error : undefined,
		);
		process.exitCode = 1;
	}
}

// ---------------------------------------------------------------------------
// Plugin API
// ---------------------------------------------------------------------------

export const metadata = {
	name: "feel",
	description: "Evaluate FEEL expressions",
	commands: {
		feel: {
			description: "Evaluate FEEL expressions against a cluster or locally",
			helpDescription:
				"Evaluate FEEL expressions and return the result. By default uses the connected " +
				"Camunda cluster's engine (POST /v2/expression/evaluation, requires 8.9+). Use " +
				"--engine local to evaluate offline via feelin (note: feelin does not support " +
				"all Camunda FEEL extensions; result may differ from cluster).",
			subcommands: [
				{
					name: "evaluate",
					positionals: "'<expression>'",
					description: "Evaluate a FEEL expression",
				},
			],
			examples: [
				{
					command: "c8ctl feel evaluate '1 + 2'",
					description: "Evaluate a simple expression",
				},
				{
					command: "c8ctl feel evaluate '=1 + 2'",
					description: "Same — leading '=' is optional",
				},
				{
					command: "c8ctl feel evaluate 'a + b' --var a=1 --var b=2",
					description: "Set individual variables",
				},
				{
					command: "c8ctl feel evaluate 'person.name' --var person.name=Alice",
					description: "Dot-path nesting",
				},
				{
					command: "c8ctl feel evaluate 'sum(items)' --var 'items=[1,2,3]'",
					description: "JSON values (arrays, numbers, booleans, null)",
				},
				{
					command: "c8ctl feel evaluate 'a + b' --vars '{\"a\": 1, \"b\": 2}'",
					description: "Bulk variables as JSON",
				},
				{
					command: "c8ctl feel evaluate '1 + 2' --engine local",
					description: "Evaluate offline via feelin",
				},
			],
		},
	},
} as const satisfies PluginMetadata;

export const commands = {
	feel: {
		flags: {
			engine: {
				type: "string",
				description: "Engine: 'cluster' (default) or 'local' (feelin)",
			},
			vars: {
				type: "string",
				description:
					"JSON object of variables, or @file.json / @- to read from file/stdin (use --var for individual values)",
			},
			variables: {
				type: "string",
				description: "Alias for --vars",
			},
			var: {
				type: "string",
				multiple: true,
				description:
					"Set a single variable (repeatable). Dot paths nest; values parsed as JSON, falling back to string. e.g. --var x=42 --var person.name=Alice --var items=[1,2,3]",
			},
			tenant: {
				type: "string",
				description:
					"Tenant ID (cluster engine only, for tenant-scoped cluster variables)",
			},
		},
		handler: feelHandler,
	},
} satisfies PluginCommands;
