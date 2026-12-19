/**
 * Plugin host context contract tests (#377).
 *
 * Pins three contracts:
 *
 *   A. Flag-aware plugin handlers receive a third `ctx` argument
 *      exposing the resolved host globals (`dryRun`, `verbose`,
 *      `outputMode`, `fields`, `profile`, `logger`, lazy `client`).
 *      Every member of `GLOBAL_FLAGS` is either reflected in `ctx`
 *      or has an explicit, named host-only reason.
 *
 *   B. A plugin can opt into `ctx.dryRun` and have it work end-to-end.
 *
 *   C. Plugin-authored `--help` and `--version`:
 *      - `c8ctl <plugin-verb> --help` renders the plugin's declarative
 *        help (description, helpDescription, flags, examples) instead
 *        of dispatching the handler.
 *      - `c8ctl <plugin-verb> --version` prints the plugin's
 *        `package.json#version`, not the c8ctl version.
 *
 *   D. Backward compatibility: a plugin whose handler is declared
 *      with the legacy `(args, flags)` signature must keep working
 *      when the host passes a third arg.
 *
 * Fixture: tests/fixtures/plugins/plugin-with-host-context/. Installed
 * per-test into a temp `C8CTL_DATA_DIR` so other tests can't see it.
 */

import assert from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { isRecord } from "../../src/core/logger.ts";
import { GLOBAL_FLAGS } from "../../src/framework/command-registry.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { asyncSpawn, type SpawnResult } from "../utils/spawn.ts";

const FIXTURE_DIR = join(
	process.cwd(),
	"tests",
	"fixtures",
	"plugins",
	"plugin-with-host-context",
);
const PLUGIN_PKG_NAME = "c8ctl-plugin-host-context";
const PLUGIN_VERSION = "9.9.9"; // matches fixture package.json
// The loader uses `package.json#name` as the canonical plugin name
// (not `metadata.name`), so --version output identifies the plugin
// by its package name.
const PLUGIN_NAME = PLUGIN_PKG_NAME;

let testDataDir: string;

beforeEach(() => {
	testDataDir = mkdtempSync(join(tmpdir(), "c8ctl-plugin-ctx-"));
	writeFileSync(
		join(testDataDir, "session.json"),
		JSON.stringify({ outputMode: "json" }),
	);
	const installDir = join(
		testDataDir,
		"plugins",
		"node_modules",
		PLUGIN_PKG_NAME,
	);
	mkdirSync(installDir, { recursive: true });
	cpSync(FIXTURE_DIR, installDir, { recursive: true });
});

afterEach(() => {
	rmSync(testDataDir, { recursive: true, force: true });
});

async function c8Plugin(
	...argsAndEnv: Array<string | Record<string, string>>
): Promise<SpawnResult> {
	const args = argsAndEnv.filter((a): a is string => typeof a === "string");
	const extraEnv = argsAndEnv.find(
		(a): a is Record<string, string> => typeof a !== "string",
	);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...extraEnv,
		CAMUNDA_BASE_URL: "http://test-cluster/v2",
		HOME: "/tmp/c8ctl-test-nonexistent-home",
		C8CTL_DATA_DIR: testDataDir,
	};
	delete env.DEBUG;
	delete env.C8CTL_DEBUG;
	delete env.NODE_DEBUG;
	delete env.NODE_OPTIONS;
	return asyncSpawn(
		"node",
		["--experimental-strip-types", "src/index.ts", ...args],
		{
			env,
			timeout: DEFAULT_CLI_TIMEOUT,
		},
	);
}

/**
 * Walk stdout from end and return the last line that parses to a record.
 * The CLI may emit a warning JSON before the handler payload.
 */
function lastJsonRecord(stdout: string): Record<string, unknown> {
	const lines = stdout
		.trim()
		.split("\n")
		.filter((l) => l.length > 0);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line === undefined) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			if (isRecord(parsed)) return parsed;
		} catch {
			// keep walking
		}
	}
	throw new Error(`No JSON object found in stdout:\n${stdout}`);
}

// ─── A. Plugin ctx third arg ─────────────────────────────────────────────────

describe("plugin host context: ctx is passed as the third handler argument", () => {
	test("sanity: ctx is an object on a flag-aware handler", async () => {
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(
			result.status,
			0,
			`expected exit 0, got ${result.status}. stderr: ${result.stderr}`,
		);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(
			isRecord(parsed.ctx),
			`expected ctx to be an object on the handler payload. got: ${JSON.stringify(parsed)}`,
		);
	});

	test("ctx.dryRun reflects --dry-run", async () => {
		const result = await c8Plugin("echo-ctx", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(
			parsed.ctx.dryRun,
			true,
			`expected ctx.dryRun=true with --dry-run. got: ${JSON.stringify(parsed.ctx)}`,
		);
	});

	test("ctx.dryRun is false when --dry-run is omitted", async () => {
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.dryRun, false);
	});

	test("ctx.verbose reflects --verbose", async () => {
		const result = await c8Plugin("echo-ctx", "--verbose");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.verbose, true);
	});

	test("ctx.quiet reflects --quiet", async () => {
		const result = await c8Plugin("echo-ctx", "--quiet");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.quiet, true);
	});

	test("ctx.quiet is false when --quiet is omitted", async () => {
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.quiet, false);
	});

	// `-lq` is `-l` with the value "q", not `-l` plus `-q`. Only the parse
	// that knows the plugin's flags can tell, so quiet must follow it.
	test("an attached string value that looks like -q does not enable quiet", async () => {
		const result = await c8Plugin("echo-ctx", "-lq");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx) && isRecord(parsed.flags));
		assert.strictEqual(parsed.flags.label, "q");
		assert.strictEqual(parsed.ctx.quiet, false);
	});

	for (const args of [
		["echo-ctx", "-l", "x", "-q"],
		["-q", "echo-ctx", "-lq"],
	]) {
		test(`a real -q still enables quiet: ${args.join(" ")}`, async () => {
			const result = await c8Plugin(...args);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const parsed = lastJsonRecord(result.stdout);
			assert.ok(isRecord(parsed.ctx));
			assert.strictEqual(parsed.ctx.quiet, true);
		});
	}

	test("ctx.profile reflects --profile", async () => {
		const result = await c8Plugin("echo-ctx", "--profile", "myprofile");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.profile, "myprofile");
	});

	test("ctx.profile is undefined when no --profile or session profile is set", async () => {
		// Built-in commands pass `undefined` so resolveClusterConfig() can
		// fall through to CAMUNDA_* env vars. The plugin host must do the
		// same — defaulting to "default" would silently pin every plugin to
		// the local default profile and skip env-var resolution entirely.
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.profile, undefined);
	});

	test("runtime createClient()/resolveTenantId() without an argument follow --profile", async () => {
		writeFileSync(
			join(testDataDir, "profiles.json"),
			JSON.stringify({
				profiles: [
					{
						name: "p1",
						baseUrl: "http://profile-cluster/v2",
						defaultTenantId: "p1-tenant",
					},
				],
			}),
		);
		const result = await c8Plugin("echo-tenant", "--profile", "p1", {
			CAMUNDA_DEFAULT_TENANT_ID: "env-tenant",
		});
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.strictEqual(parsed.ctxTenant, "p1-tenant");
		assert.strictEqual(parsed.runtimeTenant, "p1-tenant");
		assert.strictEqual(parsed.importTimeTenant, "p1-tenant");
		assert.match(String(parsed.runtimeBaseUrl), /profile-cluster/);
	});

	for (const args of [
		["--profile", "p0", "echo-tenant", "--profile", "p1"],
		["echo-tenant", "--profile", "p0", "--profile", "p1"],
		["echo-tenant", "--profile=p0", "--profile=p1"],
	]) {
		test(`the last --profile wins at import time too: ${args.join(" ")}`, async () => {
			writeFileSync(
				join(testDataDir, "profiles.json"),
				JSON.stringify({
					profiles: [
						{
							name: "p0",
							baseUrl: "http://p0-cluster/v2",
							defaultTenantId: "p0-tenant",
						},
						{
							name: "p1",
							baseUrl: "http://p1-cluster/v2",
							defaultTenantId: "p1-tenant",
						},
					],
				}),
			);
			const result = await c8Plugin(...args);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const parsed = lastJsonRecord(result.stdout);
			assert.strictEqual(parsed.ctxTenant, "p1-tenant");
			assert.strictEqual(parsed.runtimeTenant, "p1-tenant");
			assert.strictEqual(parsed.importTimeTenant, "p1-tenant");
		});
	}

	// Import-time profile selection must agree with the final parse.
	for (const { args, tenant, label } of [
		{
			args: ["echo-tenant", "--profile", "-5"],
			tenant: "neg-tenant",
			label: "a profile named -5",
		},
		{
			args: ["--profile", "p0", "echo-tenant", "--profile"],
			tenant: "env-tenant",
			label: "a trailing valueless --profile",
		},
		// A valueless --profile followed by a plugin flag: the
		// final parse knows the plugin's flag, so import time must not
		// take the flag as the profile name.
		{
			args: ["echo-tenant", "--profile", "--label", "p1"],
			tenant: "env-tenant",
			label: "--profile followed by the plugin's --label",
		},
		{
			args: ["echo-tenant", "--profile", "-dev"],
			tenant: "dev-tenant",
			label: "a profile named -dev",
		},
		// Flag-shaped names the plugin does not declare: both passes
		// treat them as a missing value; `=` still selects them.
		{
			args: ["echo-tenant", "--profile", "-x"],
			tenant: "env-tenant",
			label: "an undeclared lone short -x after --profile",
		},
		{
			args: ["echo-tenant", "--profile", "--dev"],
			tenant: "env-tenant",
			label: "an undeclared long --dev after --profile",
		},
		{
			args: ["echo-tenant", "--profile", "--_x"],
			tenant: "env-tenant",
			label: "a long flag with a nonalphabetic name after --profile",
		},
		{
			args: ["echo-tenant", "--profile", "-_"],
			tenant: "env-tenant",
			label: "a lone nonalphabetic short flag after --profile",
		},
		{
			args: ["echo-tenant", "--profile=--dev"],
			tenant: "ddev-tenant",
			label: "a profile named --dev given inline",
		},
		{
			args: ["echo-tenant", "--profile", "-l", "dev"],
			tenant: "env-tenant",
			label: "--profile followed by the plugin's -l",
		},
		{
			args: ["--profile", "p0", "echo-tenant", "--profile", "--label", "x"],
			tenant: "env-tenant",
			label: "a pre-verb profile and a valueless post-verb --profile",
		},
		// A combined short plugin flag whose value contains `v` must
		// not let the global -v swallow the following --profile.
		{
			args: ["echo-tenant", "-ldev", "--profile", "p0"],
			tenant: "p0-tenant",
			label: "-ldev before --profile",
		},
		{
			args: ["echo-tenant", "-lv", "--profile=p0"],
			tenant: "p0-tenant",
			label: "-lv before --profile=p0",
		},
		{
			args: ["echo-tenant", "-lx", "--profile", "p0"],
			tenant: "p0-tenant",
			label: "-lx before --profile",
		},
		// A dash-prefixed value consumed by a string flag is not rescanned.
		{
			args: ["echo-tenant", "--profile", "-5v"],
			tenant: "negv-tenant",
			label: "a profile named -5v",
		},
		{
			args: ["echo-tenant", "--label", "-dev", "--profile", "p0"],
			tenant: "p0-tenant",
			label: "--label -dev before --profile",
		},
		{
			args: ["echo-tenant", "-l", "-dev", "--profile", "p0"],
			tenant: "p0-tenant",
			label: "-l -dev before --profile",
		},
	]) {
		test(`import-time profile matches the final parse for ${label}`, async () => {
			writeFileSync(
				join(testDataDir, "profiles.json"),
				JSON.stringify({
					profiles: [
						{
							name: "p0",
							baseUrl: "http://p0-cluster/v2",
							defaultTenantId: "p0-tenant",
						},
						{
							name: "-5",
							baseUrl: "http://neg-cluster/v2",
							defaultTenantId: "neg-tenant",
						},
						{
							name: "-5v",
							baseUrl: "http://negv-cluster/v2",
							defaultTenantId: "negv-tenant",
						},
						{
							name: "-x",
							baseUrl: "http://x-cluster/v2",
							defaultTenantId: "x-tenant",
						},
						{
							name: "--_x",
							baseUrl: "http://ux-cluster/v2",
							defaultTenantId: "ux-tenant",
						},
						{
							name: "-_",
							baseUrl: "http://us-cluster/v2",
							defaultTenantId: "us-tenant",
						},
						{
							name: "--dev",
							baseUrl: "http://ddev-cluster/v2",
							defaultTenantId: "ddev-tenant",
						},
						{
							name: "-dev",
							baseUrl: "http://dev-cluster/v2",
							defaultTenantId: "dev-tenant",
						},
					],
				}),
			);
			const result = await c8Plugin(...args, {
				CAMUNDA_DEFAULT_TENANT_ID: "env-tenant",
			});
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const parsed = lastJsonRecord(result.stdout);
			assert.strictEqual(parsed.ctxTenant, tenant);
			assert.strictEqual(parsed.runtimeTenant, tenant);
			assert.strictEqual(parsed.importTimeTenant, tenant);
		});
	}

	test("ctx.yes reflects --yes", async () => {
		const result = await c8Plugin("echo-ctx", "--yes");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.yes, true);
	});

	test("ctx.yes is false when --yes is omitted", async () => {
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.yes, false);
	});

	test("ctx.outputMode is 'json' when --json is set", async () => {
		const result = await c8Plugin("echo-ctx", "--json");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(parsed.ctx.outputMode, "json");
	});

	test("ctx.fields reflects --fields (parsed to array)", async () => {
		const result = await c8Plugin("echo-ctx", "--fields", "a,b,c");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.deepStrictEqual(parsed.ctx.fields, ["a", "b", "c"]);
	});

	test("ctx.logger is exposed (object reference)", async () => {
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(
			parsed.ctx.hasLogger,
			true,
			"ctx.logger must be present and non-null",
		);
	});

	test("ctx.client getter is exposed (lazy — not eagerly resolved)", async () => {
		// The contract: `client` is a getter so plugins that never touch
		// it (session/profile commands) don't trigger credential resolution.
		const result = await c8Plugin("echo-ctx");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.ok(isRecord(parsed.ctx));
		assert.strictEqual(
			parsed.ctx.hasClient,
			true,
			"ctx.client property must be present (lazy getter)",
		);
	});

	// Class-scoped guard: every GLOBAL_FLAGS member is reflected in ctx
	// OR appears in the documented host-only exemption set.
	test("class-scoped: every GLOBAL_FLAGS entry is reflected in ctx or documented host-only", () => {
		// `help` and `version` are intercepted by the host BEFORE the
		// plugin handler runs (rendering happens out-of-band). Listing
		// them here makes the exemption explicit and reviewable.
		const HOST_ONLY: ReadonlySet<string> = new Set(["help", "version"]);
		const CTX_REFLECTIONS: ReadonlyMap<string, string> = new Map([
			["profile", "profile"],
			["dry-run", "dryRun"],
			["verbose", "verbose"],
			["quiet", "quiet"],
			["fields", "fields"],
			["json", "outputMode"], // --json toggles outputMode
			["yes", "yes"],
		]);
		const missing: string[] = [];
		for (const name of Object.keys(GLOBAL_FLAGS)) {
			if (HOST_ONLY.has(name)) continue;
			if (!CTX_REFLECTIONS.has(name)) missing.push(name);
		}
		assert.deepStrictEqual(
			missing,
			[],
			`Every GLOBAL_FLAGS entry must be reflected in PluginCtx or appear in HOST_ONLY. Missing: ${missing.join(", ")}`,
		);
	});
});

// ─── B. End-to-end honouring of ctx.dryRun ───────────────────────────────────

describe("plugin host context: a plugin can honour --dry-run via ctx", () => {
	test("plugin emits a dry-run summary when --dry-run is set", async () => {
		const result = await c8Plugin("dry-run-echo", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.strictEqual(parsed.kind, "dry-run");
		assert.strictEqual(parsed.message, "would do X");
	});

	test("plugin executes normally when --dry-run is omitted", async () => {
		const result = await c8Plugin("dry-run-echo");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		assert.strictEqual(parsed.kind, "executed");
	});
});

// ─── C. Plugin-authored --help and --version ─────────────────────────────────

describe("plugin host context: plugin-authored --help", () => {
	test("--help on a plugin verb renders plugin metadata, not the handler", async () => {
		// In JSON mode (set by the session fixture), help renders as JSON.
		// The plugin handler must NOT be invoked — if it were, we'd see
		// the echo-ctx payload shape `{args, flags, ctx}` instead.
		const result = await c8Plugin("echo-ctx", "--help");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const parsed = lastJsonRecord(result.stdout);
		// Help renderer payload shape — not the handler's `{args, flags, ctx}`.
		assert.ok(
			!("ctx" in parsed),
			`expected help renderer output, not handler echo. got: ${JSON.stringify(parsed).slice(0, 200)}`,
		);
		// The plugin's verb name must appear somewhere identifying.
		const stringifiedJson = JSON.stringify(parsed);
		assert.ok(
			stringifiedJson.includes("echo-ctx"),
			`expected help payload to identify the verb. got: ${stringifiedJson.slice(0, 200)}`,
		);
	});

	test("--help payload includes the plugin's declared flags", async () => {
		const result = await c8Plugin("echo-ctx", "--help");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const stringifiedJson = JSON.stringify(lastJsonRecord(result.stdout));
		assert.ok(
			stringifiedJson.includes("flag1"),
			`expected plugin's declared --flag1 to appear in help. got: ${stringifiedJson.slice(0, 400)}`,
		);
	});

	test("--help payload includes the plugin's examples", async () => {
		const result = await c8Plugin("echo-ctx", "--help");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const stringifiedJson = JSON.stringify(lastJsonRecord(result.stdout));
		// The fixture declares an example with this exact string.
		assert.ok(
			stringifiedJson.includes("Echo with a plugin flag"),
			`expected plugin example to appear in help. got: ${stringifiedJson.slice(0, 400)}`,
		);
	});
});

describe("plugin host context: plugin-authored --version", () => {
	test("--version on a plugin verb prints the plugin's version (not c8ctl's)", async () => {
		const result = await c8Plugin("echo-ctx", "--version");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const combined = `${result.stdout}\n${result.stderr}`;
		assert.ok(
			combined.includes(PLUGIN_VERSION),
			`expected plugin version "${PLUGIN_VERSION}" in output. got stdout: ${result.stdout} stderr: ${result.stderr}`,
		);
	});

	test("--version on a plugin verb identifies the plugin by name", async () => {
		const result = await c8Plugin("echo-ctx", "--version");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const combined = `${result.stdout}\n${result.stderr}`;
		assert.ok(
			combined.includes(PLUGIN_NAME),
			`expected plugin name "${PLUGIN_NAME}" in --version output. got: ${combined}`,
		);
	});
});

// ─── D. Backward compatibility ───────────────────────────────────────────────

describe("plugin host context: backward compatibility for 2-arg handlers", () => {
	test("a legacy (args, flags) handler still runs when host passes 3 args", async () => {
		const result = await c8Plugin("legacy-two-arg", "pos1");
		assert.strictEqual(
			result.status,
			0,
			`legacy 2-arg plugin handler must keep working. stderr: ${result.stderr}`,
		);
		const parsed = lastJsonRecord(result.stdout);
		assert.deepStrictEqual(parsed.args, ["pos1"]);
		assert.strictEqual(parsed.sawCtx, false);
	});
});

describe("plugin host context: a string global cannot swallow a plugin flag", () => {
	test("`echo-ctx --profile --flag1 x` keeps --flag1 as the plugin flag and leaves profile unset", async () => {
		const result = await c8Plugin("echo-ctx", "--profile", "--flag1", "x");
		assert.strictEqual(result.status, 0, result.stderr);
		const out = lastJsonRecord(result.stdout);
		assert.ok(
			isRecord(out.flags) && out.flags.flag1 === "x",
			JSON.stringify(out),
		);
		assert.ok(isRecord(out.ctx));
		assert.notStrictEqual(out.ctx.profile, "--flag1");
		assert.ok(
			out.ctx.profile === undefined || out.ctx.profile === null,
			`profile must not be taken from the plugin flag: ${JSON.stringify(out.ctx)}`,
		);
	});

	test("`echo-ctx --fields --flag1 x` does not turn --flag1 into the fields list", async () => {
		const result = await c8Plugin("echo-ctx", "--fields", "--flag1", "x");
		assert.strictEqual(result.status, 0, result.stderr);
		const out = lastJsonRecord(result.stdout);
		assert.ok(isRecord(out.ctx));
		assert.ok(
			!(Array.isArray(out.ctx.fields) && out.ctx.fields.includes("--flag1")),
		);
		assert.ok(isRecord(out.flags) && out.flags.flag1 === "x");
	});

	test("a string global given a real value still reaches ctx", async () => {
		const result = await c8Plugin(
			"echo-ctx",
			"--profile",
			"dev",
			"--flag1",
			"x",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const out = lastJsonRecord(result.stdout);
		assert.ok(isRecord(out.ctx) && out.ctx.profile === "dev");
	});
});
