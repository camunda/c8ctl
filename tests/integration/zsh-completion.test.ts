/**
 * Integration tests for zsh completion
 * Tests that the generated zsh completion script works correctly in a real zsh shell
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { asyncSpawn } from "../utils/spawn.ts";

// Check if zsh is available (sync check is fine — runs once before tests)
function isZshAvailable(): boolean {
	const result = spawnSync("which", ["zsh"], { encoding: "utf-8" });
	return result.status === 0;
}

describe("Zsh Completion Integration Tests", () => {
	test("zsh completion script is generated without errors", async () => {
		const result = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		assert.strictEqual(
			result.status,
			0,
			"completion zsh command should succeed",
		);
		assert.ok(
			result.stdout.includes("#compdef c8ctl c8"),
			"Should contain compdef directive",
		);
		assert.ok(
			result.stdout.includes("_c8ctl"),
			"Should contain completion function",
		);
	});

	test("zsh completion script loads without errors in zsh", {
		skip: !isZshAvailable() ? "zsh not available" : false,
	}, async () => {
		// Generate completion script
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const completionScript = completionResult.stdout;

		// Create a test script that sources the completion and verifies it loads
		const testScript = `
# Use zdotdir to isolate zsh environment
export ZDOTDIR=$(mktemp -d)
trap "rm -rf $ZDOTDIR" EXIT

# Create minimal zshrc for autoload and compinit
cat > $ZDOTDIR/.zshrc << 'ZSHRC'
autoload -Uz compinit
compinit -u
ZSHRC

# Load our completion
cat > $ZDOTDIR/_c8ctl << 'COMPLETION'
${completionScript}
COMPLETION

# Add to fpath
export fpath=($ZDOTDIR $fpath)

# Test in isolated zsh
zsh -c '
set -e
source $ZDOTDIR/.zshrc
autoload -Uz _c8ctl
type _c8ctl > /dev/null || exit 1
echo "SUCCESS"
'
`;

		const result = await asyncSpawn("sh", ["-c", testScript], {
			env: { ...process.env, PATH: process.env.PATH },
		});

		assert.strictEqual(result.status, 0, "Zsh script should succeed");
		assert.ok(
			result.stdout.includes("SUCCESS"),
			"Completion should load successfully",
		);
	});

	test('zsh completion completes verbs starting with "l"', {
		skip: !isZshAvailable() ? "zsh not available" : false,
	}, async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		// For zsh, we can't easily simulate completion outside of interactive mode
		// but we can verify the script structure contains the expected completions
		const script = completionResult.stdout;

		// Verify that 'list' and 'load' verbs are defined in the verbs array
		assert.ok(
			script.includes("'list:List resources"),
			"Should define list verb",
		);
		assert.ok(
			script.includes("'load:Load a c8ctl plugin'"),
			"Should define load verb",
		);

		// Verify the script can be loaded without syntax errors
		const testScript = `
export ZDOTDIR=$(mktemp -d)
trap "rm -rf $ZDOTDIR" EXIT

cat > $ZDOTDIR/.zshrc << 'ZSHRC'
autoload -Uz compinit
compinit -u
ZSHRC

cat > $ZDOTDIR/_c8ctl << 'COMPLETION'
${completionResult.stdout}
COMPLETION

export fpath=($ZDOTDIR $fpath)

zsh -c '
setopt NO_GLOBAL_RCS
source $ZDOTDIR/.zshrc
autoload -Uz _c8ctl
compdef _c8ctl c8ctl
echo "SUCCESS"
'
`;

		const result = await asyncSpawn("sh", ["-c", testScript], {
			env: { ...process.env, PATH: process.env.PATH },
		});

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(
			result.stdout.includes("SUCCESS"),
			"Completion should load successfully",
		);
	});

	test("zsh completion script structure is valid", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		// Verify key structural elements
		assert.ok(
			script.includes("#compdef c8ctl c8"),
			"Should have compdef directive",
		);
		assert.ok(script.includes("_c8ctl() {"), "Should define _c8ctl function");
		assert.ok(
			script.includes("case $slot in"),
			"Should have case statement for position",
		);
		assert.ok(
			script.includes("_describe"),
			"Should use _describe for completions",
		);
		assert.ok(
			!script.includes('_c8ctl "$@"'),
			"Should NOT call _c8ctl at top level (compdef handles registration)",
		);
	});

	test('zsh completion has resources for "list" command', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		// Check that list command has appropriate resources
		assert.ok(
			script.includes("process-instances"),
			"Should include process-instances",
		);
		assert.ok(script.includes("user-tasks"), "Should include user-tasks");
		assert.ok(script.includes("incidents"), "Should include incidents");
		assert.ok(script.includes("profiles"), "Should include profiles");
		assert.ok(script.includes("plugins"), "Should include plugins");
	});

	test('zsh completion has resources for "get" command', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		// Check that get command resources are in the right context
		const getSection = script.match(/'get'\)\n\s*resources=[\s\S]*?;;/);
		assert.ok(getSection, "Should have get command section");
		assert.ok(
			getSection[0].includes("process-instance"),
			"Should include process-instance",
		);
		assert.ok(getSection[0].includes("topology"), "Should include topology");
	});

	test('zsh completion supports shell types for "completion" command', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		// Check completion command resources
		const completionSection = script.match(
			/'completion'\)\n\s*resources=[\s\S]*?;;/,
		);
		assert.ok(completionSection, "Should have completion command section");
		assert.ok(completionSection[0].includes("bash"), "Should include bash");
		assert.ok(completionSection[0].includes("zsh"), "Should include zsh");
		assert.ok(completionSection[0].includes("fish"), "Should include fish");
	});

	test("zsh completion includes aliases (pi for process-instance)", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		assert.ok(script.includes("'pi:"), "Should include pi alias");
		assert.ok(script.includes("'ut:"), "Should include ut alias");
		assert.ok(script.includes("'inc:"), "Should include inc alias");
		assert.ok(script.includes("'msg:"), "Should include msg alias");
	});

	test("zsh completion includes flags with descriptions", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		assert.ok(
			script.includes("--help[Show help]"),
			"Should include --help flag",
		);
		assert.ok(
			script.includes("--version[Show CLI version"),
			"Should include --version flag",
		);
		assert.ok(
			script.includes("--profile[Use a specific profile]"),
			"Should include --profile flag",
		);
		assert.ok(
			script.includes("--variables[Include variables in output]"),
			"Should include --variables flag",
		);
	});

	test("zsh completion uses _arguments for flag completion", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{
				cwd: process.cwd(),
			},
		);

		const script = completionResult.stdout;

		// Check that _arguments is used for additional positions (flags)
		assert.ok(
			script.includes("_arguments"),
			"Should use _arguments for flag completion",
		);
		assert.ok(
			script.match(/\*\)[\s\S]*?_arguments/),
			"Should use _arguments in default case",
		);
	});
});

// ─── help-context completion in the generated script ─────────────────

describe("Zsh completion: help context", () => {
	test("sourced script completes `help <topic> ` like the completion query", {
		skip: !isZshAvailable() ? "zsh not available" : false,
	}, async () => {
		const script = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "zsh"],
			{ cwd: process.cwd() },
		);
		for (const words of [
			["help", "list"],
			["help", "pi"],
			["help", "cluster"],
			["help", "--json", "list"],
			["help", "list", "--json"],
			["help", "--output", "text", "list"],
			["help", "--version", "3", "list"],
			["help", "-v", "3", "list"],
			["help", "--output", "text"],
			// An unfinished option value: no topic or resource.
			["help", "--output"],
			["help", "list", "--profile"],
			// A verb's own value-taking option: no operation name.
			["cluster-api", "process-instance", "--body"],
			["--profile=modeler:demo", "help", "list"],
			["help", "list", "--profile=modeler:demo"],
			// After the verb `--version` / `-v` takes a value (#1576).
			["get", "--version", "3"],
			["get", "-v", "3"],
			["search", "--version", "3"],
			// Every verb's string flags take a value, `search` included.
			["search", "--state", "ACTIVE"],
			// `menu` is an alias of `help`.
			["menu", "--json"],
			["search", "--state"],
			["get", "process-definition", "--version", "3"],
			["get", "--version"],
			// Before the verb `--version` / `-v` takes no value (#1576).
			["--version", "get"],
			["-v", "list"],
		]) {
			const query = await asyncSpawn(
				"node",
				[
					"--experimental-strip-types",
					"src/index.ts",
					"complete",
					"--json",
					"--line",
					`c8ctl ${words.join(" ")} `,
				],
				{ cwd: process.cwd() },
			);
			const parsed: { candidates: { value: string; kind: string }[] } =
				JSON.parse(query.stdout);
			const expected = parsed.candidates
				.filter((c) => c.kind !== "flag" && c.kind !== "value")
				.map((c) => c.value)
				.sort();
			// Stub the completion builtins so the function runs outside the
			// completion system and prints what it would offer.
			const result = await asyncSpawn("zsh", [
				"-f",
				"-c",
				`${script.stdout}
compadd() { while [[ $1 == -* ]]; do shift; [[ $1 == -- ]] && { shift; break }; done; print -l -- "$@"; }
_describe() { local d; for d in "\${(@P)2}"; do print -r -- "\${d%%:*}"; done; }
_arguments() { :; }
_files() { :; }
words=(c8ctl ${words.map((w) => `'${w}'`).join(" ")} '')
CURRENT=${words.length + 2}
_c8ctl`,
			]);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(
				result.stdout.split("\n").filter(Boolean).sort(),
				expected,
				`c8ctl ${words.join(" ")} <TAB>`,
			);
		}
	});
});
