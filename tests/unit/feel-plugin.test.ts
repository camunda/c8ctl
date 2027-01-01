/**
 * Behavioural tests for the feel default plugin (default-plugins/feel/).
 *
 * Local-engine tests run feelin in-process (no cluster needed).
 * Cluster-engine tests stand up a lightweight http.Server that returns a
 * fixed HTTP status code to exercise the error-classification path without
 * a live Camunda cluster.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { asyncSpawn, asyncSpawnWithStdin } from "../utils/spawn.ts";

const CLI = "src/index.ts";

/**
 * Strip CAMUNDA_* from the parent env so a developer or CI runner with
 * CAMUNDA_CLIENT_ID/SECRET/CLUSTER_ID/AUTH_URL set doesn't push the
 * client onto an OAuth/basic-auth path before it reaches our mock.
 * The test then sets the CAMUNDA_* vars it actually wants.
 */
function envWithoutCamundaAuth(): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("CAMUNDA_")) {
			continue;
		}
		out[key] = value;
	}
	return out;
}

async function feelText(...args: string[]) {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-feel-test-"));
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({ outputMode: "text" }),
	);
	try {
		return await asyncSpawn(
			"node",
			["--experimental-strip-types", CLI, "feel", ...args],
			{
				env: {
					...envWithoutCamundaAuth(),
					CAMUNDA_BASE_URL: "http://test-cluster/v2",
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
				},
			},
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

async function feelJson(...args: string[]) {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-feel-test-"));
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({ outputMode: "json" }),
	);
	try {
		return await asyncSpawn(
			"node",
			["--experimental-strip-types", CLI, "feel", ...args],
			{
				env: {
					...envWithoutCamundaAuth(),
					CAMUNDA_BASE_URL: "http://test-cluster/v2",
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
				},
			},
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// feel evaluate — local engine (text mode)
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate (local engine)", () => {
	test("simple expression, leading = is optional", async () => {
		const a = await feelText("evaluate", "1 + 2", "--engine", "local");
		assert.strictEqual(a.status, 0, `stderr: ${a.stderr}`);
		assert.match(a.stdout, /^3\s*$/);

		const b = await feelText("evaluate", "=1 + 2", "--engine", "local");
		assert.strictEqual(b.status, 0);
		assert.match(b.stdout, /^3\s*$/);
	});

	test("evaluates with --var (number values, JSON-parsed)", async () => {
		const result = await feelText(
			"evaluate",
			"a + b",
			"--var",
			"a=10",
			"--var",
			"b=5",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(result.stdout, /^15\s*$/);
	});

	test("treats non-JSON --var values as string literals", async () => {
		const result = await feelText(
			"evaluate",
			"name",
			"--var",
			"name=Alice",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0);
		assert.match(result.stdout, /^Alice\s*$/);
	});

	test("dot-path --var nests under the path", async () => {
		const result = await feelText(
			"evaluate",
			"person.name",
			"--var",
			"person.name=Alice",
			"--var",
			"person.age=30",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(result.stdout, /^Alice\s*$/);
	});

	test("--vars provides a base, --var overrides", async () => {
		const result = await feelText(
			"evaluate",
			"a + b",
			"--vars",
			'{"a":1,"b":2}',
			"--var",
			"b=99",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0);
		assert.match(result.stdout, /^100\s*$/);
	});

	test("rejects --var that nests under a non-object", async () => {
		const result = await feelText(
			"evaluate",
			"foo.bar",
			"--var",
			"foo=hello",
			"--var",
			"foo.bar=nested",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 1);
		const output = result.stdout + result.stderr;
		assert.ok(
			output.includes("is of type string"),
			`Should report conflict. Got: ${output}`,
		);
		assert.ok(output.includes("foo.bar"));
	});

	test("rejects --var with empty path", async () => {
		const result = await feelText(
			"evaluate",
			"1",
			"--var",
			"=hello",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 1);
		assert.ok((result.stdout + result.stderr).includes("Path is empty"));
	});

	test("rejects --var without =", async () => {
		const result = await feelText(
			"evaluate",
			"1",
			"--var",
			"foo",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 1);
		assert.ok((result.stdout + result.stderr).includes("Expected key=value"));
	});

	for (const flag of ["--variables", "--vars"]) {
		test(`${flag} takes inline JSON, @file and the = form`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "c8ctl-feel-json-"));
			const file = join(dir, "vars.json");
			writeFileSync(file, '{"a":1,"b":2}');
			try {
				for (const variables of [
					[flag, '{"a":1,"b":2}'],
					[`${flag}={"a":1,"b":2}`],
					[flag, `@${file}`],
				]) {
					const result = await feelText(
						"evaluate",
						"a + b",
						...variables,
						"--engine",
						"local",
					);
					const call = variables.join(" ");
					assert.strictEqual(result.status, 0, `${call}: ${result.stderr}`);
					assert.match(result.stdout, /^3\s*$/, call);
					assert.strictEqual(result.stderr, "", call);
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test(`${flag} @- reads JSON from stdin`, async () => {
			const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-feel-stdin-"));
			try {
				const result = await asyncSpawnWithStdin(
					"node",
					[
						"--experimental-strip-types",
						CLI,
						"feel",
						"evaluate",
						"a + b",
						flag,
						"@-",
						"--engine",
						"local",
					],
					(stdin) => {
						stdin.write('{"a":1,"b":2}');
					},
					{
						env: {
							...envWithoutCamundaAuth(),
							HOME: "/tmp/c8ctl-test-nonexistent-home",
							C8CTL_DATA_DIR: dataDir,
						},
					},
				);
				assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
				assert.match(result.stdout, /^3\s*$/);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});

		test(`${flag} is the base that --var overrides`, async () => {
			const result = await feelText(
				"evaluate",
				"a + b",
				"--var",
				"b=99",
				flag,
				'{"a":1,"b":2}',
				"--engine",
				"local",
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.match(result.stdout, /^100\s*$/);
		});

		test(`errors name ${flag} when that is the flag used`, async () => {
			for (const [value, message] of [
				[[flag, "not-json"], `Invalid JSON for ${flag}: `],
				[[`${flag}=`], `Invalid JSON for ${flag}: `],
				[[flag, "[1]"], `${flag} must be a JSON object`],
				[[flag], `${flag} requires a JSON object value`],
			] as const) {
				const result = await feelText(
					"evaluate",
					"a",
					...value,
					"--engine",
					"local",
				);
				assert.strictEqual(result.status, 1, value.join(" "));
				assert.ok(
					result.stderr.includes(message),
					`Expected "${message}". Got: ${result.stderr}`,
				);
			}
		});
	}

	test("--variables together with --vars is rejected, not silently dropped", async () => {
		const result = await feelText(
			"evaluate",
			"a + b",
			"--vars",
			'{"a":1}',
			"--variables",
			'{"b":2}',
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /Use either --variables or --vars, not both/);
	});

	test("help lists --variables and --vars", async () => {
		const result = await feelText("--help");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(result.stdout, /--variables <variables>/);
		assert.match(result.stdout, /--vars <vars>/);
	});

	test("parse error exits 1 with cleaned message", async () => {
		const result = await feelText("evaluate", "1 +", "--engine", "local");
		assert.strictEqual(result.status, 1);
		const output = result.stdout + result.stderr;
		assert.ok(output.includes("Failed to parse expression"), `Got: ${output}`);
	});

	test("missing expression exits 1", async () => {
		const result = await feelText("evaluate", "--engine", "local");
		assert.strictEqual(result.status, 1);
		assert.ok((result.stdout + result.stderr).includes("Missing expression"));
	});

	test("whitespace-only expression is rejected with the same error as empty", async () => {
		// Without the trim, '' produced "Missing expression" but '   ' fell
		// through to the feelin parser and surfaced a different message.
		// Pin them to the same CLI error so users see one consistent failure
		// regardless of incidental whitespace.
		const result = await feelText("evaluate", "   ", "--engine", "local");
		assert.strictEqual(result.status, 1);
		const output = result.stdout + result.stderr;
		assert.ok(
			output.includes("Missing expression"),
			`whitespace expression should hit the same CLI error as empty. Got: ${output}`,
		);
		assert.ok(
			!output.includes("Failed to parse expression"),
			"whitespace should never reach the feelin parser",
		);
	});

	test("rejects invalid --engine value", async () => {
		const result = await feelText("evaluate", "1", "--engine", "invalid");
		assert.strictEqual(result.status, 1);
		assert.ok(
			(result.stdout + result.stderr).includes("Invalid --engine value"),
		);
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — null sentinel rendering (text vs JSON disambiguation)
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate null sentinel", () => {
	test("actual null renders as <null> in text mode", async () => {
		// The FEEL keyword `null` evaluates to JS null.
		const result = await feelText("evaluate", "null", "--engine", "local");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(
			result.stdout,
			/^<null>\s*$/,
			`actual null should render as <null>. Got: ${result.stdout}`,
		);
	});

	test('the FEEL string "null" renders as plain null in text mode', async () => {
		// Strings stay unquoted so users can pipe them; this collides with
		// the actual-null case unless we use a sentinel for the latter.
		const result = await feelText("evaluate", '"null"', "--engine", "local");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(
			result.stdout,
			/^null\s*$/,
			`string "null" should render unquoted. Got: ${result.stdout}`,
		);
	});

	test("JSON mode disambiguates without a sentinel", async () => {
		const nullResult = await feelJson("evaluate", "null", "--engine", "local");
		assert.strictEqual(nullResult.status, 0);
		assert.strictEqual(JSON.parse(nullResult.stdout).result, null);

		const stringResult = await feelJson(
			"evaluate",
			'"null"',
			"--engine",
			"local",
		);
		assert.strictEqual(stringResult.status, 0);
		assert.strictEqual(JSON.parse(stringResult.stdout).result, "null");
	});

	test("runtime warning falls back to <null> in text mode", async () => {
		// Pair with the existing warning-rendering tests: when the result is
		// null because of an unresolved variable, the text output must use
		// the sentinel rather than the ambiguous bare 'null'.
		const result = await feelText(
			"evaluate",
			"unknownVar",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0);
		assert.ok(
			result.stdout.startsWith("<null>"),
			`unknownVar should render as <null>. Got: ${result.stdout}`,
		);
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — JSON output shape (engine-agnostic)
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate JSON output shape", () => {
	test("local engine emits { expression, result, warnings: [] }", async () => {
		const result = await feelJson(
			"evaluate",
			"a + b",
			"--var",
			"a=10",
			"--var",
			"b=5",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = JSON.parse(result.stdout);
		assert.deepStrictEqual(Object.keys(parsed).sort(), [
			"expression",
			"result",
			"warnings",
		]);
		assert.strictEqual(parsed.result, 15);
		assert.deepStrictEqual(parsed.warnings, []);
	});

	test("--vars base + --var overlay also works in JSON mode", async () => {
		// The text-mode equivalent is pinned in the local-engine block above.
		// Cover the JSON path explicitly so the overlay contract is visible
		// in both rendering modes.
		const result = await feelJson(
			"evaluate",
			"a + b",
			"--vars",
			'{"a":1,"b":2}',
			"--var",
			"b=99",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = JSON.parse(result.stdout);
		assert.strictEqual(parsed.result, 100);
		assert.deepStrictEqual(parsed.warnings, []);
	});

	test("local engine surfaces runtime warning for unknown var with result null", async () => {
		const result = await feelJson(
			"evaluate",
			"unknownVar",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0);
		const parsed = JSON.parse(result.stdout);
		assert.strictEqual(parsed.result, null);
		assert.ok(Array.isArray(parsed.warnings) && parsed.warnings.length >= 1);

		const w = parsed.warnings[0];
		assert.ok(typeof w.message === "string");
		// Local engine forwards feelin's WarningType + position; cluster
		// only carries `message`. The presence of these fields is the
		// signal to consumers that the diagnostic is engine-rich.
		assert.strictEqual(
			w.type,
			"NO_VARIABLE_FOUND",
			"local engine should forward feelin's WarningType",
		);
		assert.ok(
			w.position &&
				typeof w.position.from === "number" &&
				typeof w.position.to === "number",
			"local engine should forward feelin's position offsets",
		);
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — text mode warning rendering
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate text warnings", () => {
	test("zero warnings: no trailing warning block, no blank line", async () => {
		const result = await feelText("evaluate", "1 + 2", "--engine", "local");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(result.stdout, /^3\s*$/);
		assert.ok(
			!result.stdout.includes("warning"),
			"clean evaluation should not mention warnings",
		);
	});

	test("one warning: prefixed header with count + indented message", async () => {
		const result = await feelText(
			"evaluate",
			"unknownVar",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			/⚠\s+1 warning:/.test(result.stdout),
			`expected '⚠ 1 warning:' header. Got: ${result.stdout}`,
		);
		assert.ok(
			/unknownVar/.test(result.stdout),
			"warning message should reference the unknown variable",
		);
	});

	test("warning type appears as a trailing parenthetical (local engine)", async () => {
		// Trailing `(NO_VARIABLE_FOUND)` mirrors bpmn lint's rule-name
		// column and gives users a stable string handle they can grep
		// for without parsing the message body.
		const result = await feelText(
			"evaluate",
			"unknownVar",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0);
		assert.ok(
			/\(NO_VARIABLE_FOUND\)/.test(result.stdout),
			`expected trailing '(NO_VARIABLE_FOUND)'. Got: ${result.stdout}`,
		);
	});

	test("multiple warnings: count is plural", async () => {
		// `a + b` with both unknown trips three warnings: two missing
		// variables plus the "can't add null to null" follow-on. Asserting
		// the plural form rather than the exact number keeps the test
		// resilient to feelin tweaking diagnostic granularity.
		const result = await feelText("evaluate", "a + b", "--engine", "local");
		assert.strictEqual(result.status, 0);
		assert.ok(
			/⚠\s+\d+ warnings:/.test(result.stdout),
			`expected pluralised '⚠ N warnings:' header. Got: ${result.stdout}`,
		);
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — --tenant + --engine local warning
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate --tenant + --engine local", () => {
	test("warns that --tenant is ignored with --engine local but still succeeds", async () => {
		// Tenant scoping only applies to cluster-side variable resolution.
		// feelin doesn't know about tenants, so passing --tenant alongside
		// --engine local is almost certainly a user mistake — surface it
		// without failing the run.
		const result = await feelText(
			"evaluate",
			"1 + 2",
			"--tenant",
			"acme",
			"--engine",
			"local",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const output = result.stdout + result.stderr;
		assert.ok(
			output.includes("--tenant has no effect with --engine local"),
			`expected tenant-ignored warning. Got: ${output}`,
		);
		// Evaluation must still proceed.
		assert.match(result.stdout, /\b3\b/);
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — --dry-run payload format (cluster + local)
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate --dry-run", () => {
	test("cluster dry-run prints endpoint + payload in text mode, skips request", async () => {
		const result = await feelText(
			"evaluate",
			"1 + 2",
			"--var",
			"a=1",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("Dry run — no cluster request sent."),
			`expected cluster dry-run header. Got: ${result.stdout}`,
		);
		assert.ok(
			result.stdout.includes(
				"POST http://test-cluster/v2/expression/evaluation",
			),
			`expected endpoint line. Got: ${result.stdout}`,
		);
		assert.ok(
			result.stdout.includes('"expression": "= 1 + 2"'),
			`expected normalised expression in payload. Got: ${result.stdout}`,
		);
		assert.ok(
			result.stdout.includes('"a": 1'),
			`expected variables in payload. Got: ${result.stdout}`,
		);
		// No evaluation ran, so the cluster's "3" result must not appear.
		assert.ok(!/^3\s*$/m.test(result.stdout), "no result line on dry-run");
	});

	test("cluster dry-run JSON envelope pins the documented shape", async () => {
		const result = await feelJson("evaluate", "1 + 2", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = JSON.parse(result.stdout);
		assert.strictEqual(parsed.dryRun, true);
		assert.strictEqual(parsed.command, "feel evaluate");
		assert.strictEqual(
			parsed.endpoint,
			"POST http://test-cluster/v2/expression/evaluation",
		);
		assert.ok(parsed.payload, "payload must be present");
		assert.strictEqual(parsed.payload.expression, "= 1 + 2");
	});

	test("cluster dry-run in exact base-URL mode shows the URL sent, without /v2", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-feel-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "json" }),
		);
		try {
			const result = await asyncSpawn(
				"node",
				[
					"--experimental-strip-types",
					CLI,
					"feel",
					"evaluate",
					"1 + 2",
					"--dry-run",
				],
				{
					env: {
						...envWithoutCamundaAuth(),
						CAMUNDA_BASE_URL: "http://test-cluster/api",
						CAMUNDA_REST_ADDRESS_EXACT: "true",
						HOME: "/tmp/c8ctl-test-nonexistent-home",
						C8CTL_DATA_DIR: dataDir,
					},
				},
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const parsed = JSON.parse(result.stdout);
			assert.strictEqual(
				parsed.endpoint,
				"POST http://test-cluster/api/expression/evaluation",
			);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test("local dry-run prints engine label + expression + variables in text mode", async () => {
		const result = await feelText(
			"evaluate",
			"1 + 2",
			"--var",
			"a=1",
			"--engine",
			"local",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("Dry run — no expression evaluated."),
			`expected local dry-run header. Got: ${result.stdout}`,
		);
		assert.ok(
			result.stdout.includes("Engine: local (feelin)"),
			`expected engine label. Got: ${result.stdout}`,
		);
		assert.ok(
			result.stdout.includes("Expression: = 1 + 2"),
			`expected normalised expression. Got: ${result.stdout}`,
		);
		assert.ok(
			/"a": 1/.test(result.stdout),
			`expected variables block. Got: ${result.stdout}`,
		);
		// Crucial: feelin must not run; "3" would be the result otherwise.
		assert.ok(!/^3\s*$/m.test(result.stdout), "no result line on dry-run");
	});

	test("local dry-run with no --vars shows 'Variables: none'", async () => {
		const result = await feelText(
			"evaluate",
			"1 + 2",
			"--engine",
			"local",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("Variables: none"),
			`expected 'Variables: none' when no vars supplied. Got: ${result.stdout}`,
		);
	});

	test("local dry-run JSON envelope carries engine + expression + variables", async () => {
		const result = await feelJson(
			"evaluate",
			"1 + 2",
			"--var",
			"a=1",
			"--engine",
			"local",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = JSON.parse(result.stdout);
		assert.strictEqual(parsed.dryRun, true);
		assert.strictEqual(parsed.command, "feel evaluate");
		assert.strictEqual(parsed.engine, "local");
		assert.strictEqual(parsed.expression, "= 1 + 2");
		assert.deepStrictEqual(parsed.variables, { a: 1 });
		// Local dry-run intentionally has no `endpoint` or `payload` keys —
		// only cluster mode hits an endpoint.
		assert.ok(!("endpoint" in parsed));
		assert.ok(!("payload" in parsed));
	});

	test("local dry-run JSON omits variables when none supplied", async () => {
		const result = await feelJson(
			"evaluate",
			"1 + 2",
			"--engine",
			"local",
			"--dry-run",
		);
		assert.strictEqual(result.status, 0);
		const parsed = JSON.parse(result.stdout);
		assert.ok(!("variables" in parsed), "variables key should be absent");
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — cluster engine error classification
// ---------------------------------------------------------------------------

describe("CLI behavioural: feel evaluate cluster errors", () => {
	test("unreachable cluster surfaces 'service unavailable' with local-engine hint", async () => {
		// Use a mock HTTP server responding with 503 to simulate an unreachable
		// cluster without relying on TCP RST behaviour (socket.destroy()), which
		// differs across platforms.  A 503 is not among the specifically handled
		// status codes (400/401/403/404) in classifyClusterError, so it falls
		// through to the generic "Cannot connect" path — the same branch as a
		// real connection failure.  The Problem Details body is returned for
		// completeness; only the status code drives the classification branch.
		const { port, close } = await startMockClusterServer(503, {
			type: "about:blank",
			title: "SERVICE_UNAVAILABLE",
			status: 503,
			detail: "Cluster is temporarily unavailable",
			instance: "/v2/expression/evaluation",
		});

		const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-feel-test-"));
		writeFileSync(
			join(dataDir, "session.json"),
			JSON.stringify({ outputMode: "text" }),
		);
		try {
			const result = await asyncSpawn(
				"node",
				["--experimental-strip-types", CLI, "feel", "evaluate", "1 + 2"],
				{
					env: {
						...envWithoutCamundaAuth(),
						CAMUNDA_BASE_URL: `http://127.0.0.1:${port}`,
						HOME: "/tmp/c8ctl-test-nonexistent-home",
						C8CTL_DATA_DIR: dataDir,
					},
				},
			);
			assert.strictEqual(result.status, 1);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes("Cannot connect") ||
					output.includes("refused") ||
					output.includes("reset") ||
					output.includes("unavailable"),
				`Should classify cluster failure. Got: ${output.slice(0, 300)}`,
			);
			assert.ok(
				output.includes("--engine local"),
				"Should hint to use --engine local",
			);
			assert.ok(
				output.includes("may differ"),
				"Hint should note feelin behaviour may differ from the cluster engine",
			);
		} finally {
			await close();
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// feel evaluate — cluster engine error classification matrix
// ---------------------------------------------------------------------------

/**
 * Spin up a tiny http.Server that returns a fixed `status` + ProblemDetail
 * JSON body on every request. Used to drive each branch of
 * `classifyClusterError` without needing a real Camunda cluster.
 */
async function startMockClusterServer(
	status: number,
	problemDetail: Record<string, unknown>,
): Promise<{ port: number; close: () => Promise<void> }> {
	const server = http.createServer((_req, res) => {
		res.writeHead(status, { "content-type": "application/problem+json" });
		res.end(JSON.stringify(problemDetail));
	});
	const port = await new Promise<number>((resolve, reject) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			const p = typeof addr === "object" && addr !== null ? addr.port : null;
			if (p !== null) {
				resolve(p);
			} else {
				reject(new Error("Could not determine ephemeral port"));
			}
		});
		server.on("error", reject);
	});
	return {
		port,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

async function feelTextAgainstPort(port: number, ...args: string[]) {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-feel-test-"));
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({ outputMode: "text" }),
	);
	try {
		return await asyncSpawn(
			"node",
			["--experimental-strip-types", CLI, "feel", ...args],
			{
				env: {
					...envWithoutCamundaAuth(),
					CAMUNDA_BASE_URL: `http://127.0.0.1:${port}`,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
				},
			},
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

describe("CLI behavioural: feel evaluate cluster error matrix", () => {
	test("400: surfaces the cleaned parse-error detail without the Zeebe prefix and without the local-engine hint", async () => {
		const { port, close } = await startMockClusterServer(400, {
			type: "about:blank",
			title: "INVALID_ARGUMENT",
			status: 400,
			detail:
				"Command 'EVALUATE' rejected with code 'INVALID_ARGUMENT': Failed to parse expression '= 1 +': Incomplete <ArithmeticExpression>",
			instance: "/v2/expression/evaluation",
		});
		try {
			const result = await feelTextAgainstPort(port, "evaluate", "1 +");
			assert.strictEqual(result.status, 1);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes("Failed to parse expression"),
				`expected cleaned parse detail. Got: ${output.slice(0, 400)}`,
			);
			assert.ok(
				!output.includes("Command 'EVALUATE' rejected"),
				`Zeebe prefix should have been stripped. Got: ${output.slice(0, 400)}`,
			);
			// Parse errors are the user's fault — don't suggest the local
			// engine as a workaround.
			assert.ok(
				!output.includes("--engine local"),
				`400 should not hint at --engine local. Got: ${output.slice(0, 400)}`,
			);
		} finally {
			await close();
		}
	});

	test("401: surfaces 'Authentication failed' with the local-engine hint", async () => {
		const { port, close } = await startMockClusterServer(401, {
			type: "about:blank",
			title: "UNAUTHENTICATED",
			status: 401,
			detail: "Missing or invalid credentials",
			instance: "/v2/expression/evaluation",
		});
		try {
			const result = await feelTextAgainstPort(port, "evaluate", "1 + 2");
			assert.strictEqual(result.status, 1);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes("Authentication failed (401)"),
				`expected auth-failed title. Got: ${output.slice(0, 400)}`,
			);
			assert.ok(
				output.includes("--engine local"),
				`401 should hint at --engine local. Got: ${output.slice(0, 400)}`,
			);
		} finally {
			await close();
		}
	});

	test("403: surfaces 'Authorization failed' with the local-engine hint", async () => {
		const { port, close } = await startMockClusterServer(403, {
			type: "about:blank",
			title: "PERMISSION_DENIED",
			status: 403,
			detail: "User lacks evaluate-expression permission",
			instance: "/v2/expression/evaluation",
		});
		try {
			const result = await feelTextAgainstPort(port, "evaluate", "1 + 2");
			assert.strictEqual(result.status, 1);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes("Authorization failed (403)"),
				`expected authz-failed title. Got: ${output.slice(0, 400)}`,
			);
			assert.ok(
				output.includes("not permitted to evaluate expressions"),
				`expected authz detail. Got: ${output.slice(0, 400)}`,
			);
			assert.ok(
				output.includes("--engine local"),
				`403 should hint at --engine local. Got: ${output.slice(0, 400)}`,
			);
		} finally {
			await close();
		}
	});

	test("404: notes the 8.9+ requirement and points at the local engine", async () => {
		const { port, close } = await startMockClusterServer(404, {
			type: "about:blank",
			title: "NOT_FOUND",
			status: 404,
			detail: "No handler for /v2/expression/evaluation",
			instance: "/v2/expression/evaluation",
		});
		try {
			const result = await feelTextAgainstPort(port, "evaluate", "1 + 2");
			assert.strictEqual(result.status, 1);
			const output = result.stdout + result.stderr;
			assert.ok(
				output.includes("does not support FEEL evaluation"),
				`expected 8.9+ message. Got: ${output.slice(0, 400)}`,
			);
			assert.ok(
				output.includes("Camunda 8.9+"),
				`expected 8.9+ message. Got: ${output.slice(0, 400)}`,
			);
			assert.ok(
				output.includes("--engine local"),
				`404 should hint at --engine local. Got: ${output.slice(0, 400)}`,
			);
		} finally {
			await close();
		}
	});
});
