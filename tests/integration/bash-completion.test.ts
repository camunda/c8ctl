/**
 * Integration tests for bash completion
 * Tests that the generated bash completion script works correctly in a real bash shell
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { asyncSpawn } from "../utils/spawn.ts";

describe("Bash Completion Integration Tests", () => {
	test("bash completion script is generated without errors", async () => {
		const result = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		assert.strictEqual(
			result.status,
			0,
			"completion bash command should succeed",
		);
		assert.ok(
			result.stdout.includes("_c8ctl_completions"),
			"Should contain completion function",
		);
		assert.ok(
			result.stdout.includes("complete -F _c8ctl_completions c8ctl"),
			"Should register completion",
		);
	});

	test("bash completion script loads without errors in bash", async () => {
		// Generate completion script
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const completionScript = completionResult.stdout;

		// Create a test script that sources the completion and verifies it loads
		const testScript = `
set -e
${completionScript}

# Verify function exists
type _c8ctl_completions > /dev/null || exit 1

# Verify completion is registered
complete -p c8ctl | grep -q "_c8ctl_completions" || exit 2

echo "SUCCESS"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Bash script should succeed");
		assert.ok(
			result.stdout.includes("SUCCESS"),
			"Completion should load successfully",
		);
	});

	test('bash completion completes verbs starting with "l"', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const testScript = `
set -e
${completionResult.stdout}

# Simulate completion for "c8ctl l"
COMP_WORDS=(c8ctl l)
COMP_CWORD=1
_c8ctl_completions

# Check results
echo "\${COMPREPLY[@]}"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(result.stdout.includes("list"), 'Should complete to "list"');
		assert.ok(result.stdout.includes("load"), 'Should complete to "load"');
	});

	test('bash completion completes resources for "list" command', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const testScript = `
set -e
${completionResult.stdout}

# Simulate completion for "c8ctl list p"
COMP_WORDS=(c8ctl list p)
COMP_CWORD=2
_c8ctl_completions

# Check results
echo "\${COMPREPLY[@]}"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(
			result.stdout.includes("process-instances"),
			'Should include "process-instances"',
		);
		assert.ok(result.stdout.includes("profiles"), 'Should include "profiles"');
		assert.ok(result.stdout.includes("plugins"), 'Should include "plugins"');
	});

	test('bash completion completes shell types for "completion" command', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const testScript = `
set -e
${completionResult.stdout}

# Simulate completion for "c8ctl completion "
COMP_WORDS=(c8ctl completion "")
COMP_CWORD=2
_c8ctl_completions

# Check results
echo "\${COMPREPLY[@]}"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(result.stdout.includes("bash"), 'Should include "bash"');
		assert.ok(result.stdout.includes("zsh"), 'Should include "zsh"');
		assert.ok(result.stdout.includes("fish"), 'Should include "fish"');
	});

	test('bash completion completes resources for "get" command', async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const testScript = `
set -e
${completionResult.stdout}

# Simulate completion for "c8ctl get "
COMP_WORDS=(c8ctl get "")
COMP_CWORD=2
_c8ctl_completions

# Check results
echo "\${COMPREPLY[@]}"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(
			result.stdout.includes("process-instance"),
			'Should include "process-instance"',
		);
		assert.ok(result.stdout.includes("topology"), 'Should include "topology"');
	});

	test("bash completion handles flags correctly", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const testScript = `
set -e
${completionResult.stdout}

# Simulate completion for flags starting with "--"
COMP_WORDS=(c8ctl list process-instances --h)
COMP_CWORD=3
_c8ctl_completions

# Check results
echo "\${COMPREPLY[@]}"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(result.stdout.includes("--help"), 'Should include "--help" flag');
	});

	test("bash completion completes aliases (pi for process-instance)", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		const testScript = `
set -e
${completionResult.stdout}

# Simulate completion for "c8ctl list pi"
COMP_WORDS=(c8ctl list pi)
COMP_CWORD=2
_c8ctl_completions

# Check that pi is in the completions
echo "\${COMPREPLY[@]}"
`;

		const result = await asyncSpawn("bash", [
			"--norc",
			"--noprofile",
			"-c",
			testScript,
		]);

		assert.strictEqual(result.status, 0, "Completion test should succeed");
		assert.ok(result.stdout.includes("pi"), 'Should include "pi" alias');
	});

	test("bash completion does not use external dependencies", async () => {
		const completionResult = await asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{
				cwd: process.cwd(),
			},
		);

		// Verify the script doesn't rely on _init_completion from bash-completion package
		assert.ok(
			!completionResult.stdout.includes("_init_completion ||"),
			"Should not use _init_completion from bash-completion package",
		);

		// Verify it initializes variables manually
		assert.ok(
			completionResult.stdout.includes(`cur="\${COMP_WORDS[COMP_CWORD]}"`),
			"Should initialize cur variable",
		);
		assert.ok(
			completionResult.stdout.includes(`prev="\${COMP_WORDS[COMP_CWORD-1]}"`),
			"Should initialize prev variable",
		);
	});
});

// ─── help-context completion in the generated script ─────────────────

describe("Bash completion: help context", () => {
	let scriptPromise: ReturnType<typeof asyncSpawn> | undefined;
	/** What the sourced script offers for `c8ctl <words> <TAB>`. */
	async function bashComplete(
		words: string[],
		current = "",
		line?: string,
		point?: number,
	): Promise<string[]> {
		// Generate the script once: its generation is not what is under test,
		// and a timed test must measure only the completion itself.
		scriptPromise ??= asyncSpawn(
			"node",
			["--experimental-strip-types", "src/index.ts", "completion", "bash"],
			{ cwd: process.cwd() },
		);
		const script = await scriptPromise;
		const quoted = words.map((w) => `'${w}'`).join(" ");
		// The script goes through a file, not `bash -c`: a large word (e.g. a
		// 20 KB --body) pushes one argv string past Linux's per-argument limit
		// (MAX_ARG_STRLEN, 128 KB) and spawn fails with E2BIG.
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-bash-complete-"));
		const file = join(dir, "complete.sh");
		writeFileSync(
			file,
			`${script.stdout}
${line === undefined ? "" : `COMP_LINE='${line}'\n`}${point === undefined ? "" : `COMP_POINT=${point}\n`}COMP_WORDS=(c8ctl ${quoted} '${current}')
COMP_CWORD=${words.length + 1}
_c8ctl_completions
printf '%s\\n' "\${COMPREPLY[@]}"`,
		);
		let result: Awaited<ReturnType<typeof asyncSpawn>>;
		try {
			result = await asyncSpawn("bash", ["--norc", "--noprofile", file]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		assert.strictEqual(result.status, 0, result.stderr);
		return result.stdout.split("\n").filter(Boolean).sort();
	}

	/** What `c8ctl complete --line` offers, without flags. */
	async function queryComplete(line: string): Promise<string[]> {
		const result = await asyncSpawn(
			"node",
			[
				"--experimental-strip-types",
				"src/index.ts",
				"complete",
				"--json",
				"--line",
				line,
			],
			{ cwd: process.cwd() },
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const parsed: { candidates: { value: string; kind: string }[] } =
			JSON.parse(result.stdout);
		return parsed.candidates
			.filter((c) => c.kind !== "flag")
			.map((c) => c.value)
			.sort();
	}

	for (const words of [
		["help", "list"],
		["help", "pi"],
		["help", "process-instance"],
		["help", "rm"],
		["help", "cluster"],
		["--profile", "demo", "help", "list"],
		["help", "--json", "list"],
		["help", "list", "--json"],
		["help", "--output", "text", "list"],
		["help", "--version", "3", "list"],
		["help", "-v", "3", "list"],
		["help", "--output", "text"],
	]) {
		test(`c8ctl ${words.join(" ")} <TAB> matches the completion query`, async () => {
			const expected = await queryComplete(`c8ctl ${words.join(" ")} `);
			assert.ok(expected.length > 0, "the query offers candidates");
			assert.deepStrictEqual(await bashComplete(words), expected);
		});
	}

	// `--version` / `-v` takes a value after the verb (a definition
	// version) but none before it (#1576).
	for (const words of [
		// After the verb `--version` / `-v` takes a value (#1576).
		["get", "--version", "3"],
		["get", "-v", "3"],
		["search", "--version", "3"],
		// Every verb's string flags take a value, `search` included.
		["search", "--state", "ACTIVE"],
		// `menu` is an alias of `help`.
		["menu", "--json"],
		// Before the verb `--version` / `-v` takes no value (#1576).
		["--version", "get"],
		["-v", "list"],
	]) {
		test(`c8ctl ${words.join(" ")} <TAB> matches the completion query (--version / -v)`, async () => {
			const expected = await queryComplete(`c8ctl ${words.join(" ")} `);
			assert.deepStrictEqual(await bashComplete(words), expected);
		});
	}

	// The verb slot offers verb aliases (`rm`, `w`) the query leaves out,
	// so compare it with the plain `c8ctl <TAB>` instead.
	for (const option of ["--version", "-v"]) {
		test(`c8ctl ${option} <TAB> offers the verbs, like c8ctl <TAB>`, async () => {
			assert.deepStrictEqual(
				await queryComplete(`c8ctl ${option} `),
				await queryComplete("c8ctl "),
			);
			assert.deepStrictEqual(
				await bashComplete([option]),
				await bashComplete([]),
			);
		});
	}

	for (const words of [
		["get", "--version"],
		["get", "-v"],
		["help", "--output"],
		["help", "list", "--profile"],
	]) {
		test(`c8ctl ${words.join(" ")} <TAB> offers no topic or resource for the unfinished value`, async () => {
			assert.deepStrictEqual(
				await queryComplete(`c8ctl ${words.join(" ")} `),
				[],
			);
			const offered = await bashComplete(words);
			for (const word of ["list", "process-instance", "pi"])
				assert.ok(!offered.includes(word), `offers ${word}`);
		});
	}

	test("c8ctl help --output=text list <TAB> handles bash's split assignment", async () => {
		const expected = await queryComplete("c8ctl help --output=text list ");
		assert.ok(expected.length > 0, "the query offers candidates");
		assert.deepStrictEqual(
			await bashComplete(["help", "--output", "=", "text", "list"]),
			expected,
		);
	});

	test("c8ctl --profile=demo help list <TAB> handles a leading split assignment", async () => {
		const expected = await queryComplete("c8ctl --profile=demo help list ");
		assert.ok(expected.length > 0, "the query offers candidates");
		assert.deepStrictEqual(
			await bashComplete(["--profile", "=", "demo", "help", "list"]),
			expected,
		);
	});

	// Bash's default COMP_WORDBREAKS split at both `=` and `:`.
	for (const [line, words] of [
		[
			"c8ctl --profile=modeler:demo help list ",
			["--profile", "=", "modeler", ":", "demo", "help", "list"],
		],
		[
			"c8ctl help list --profile=modeler:demo ",
			["help", "list", "--profile", "=", "modeler", ":", "demo"],
		],
		[
			"c8ctl help --profile=modeler:demo list ",
			["help", "--profile", "=", "modeler", ":", "demo", "list"],
		],
	] as const) {
		test(`${line}<TAB> rejoins a Modeler profile split at = and :`, async () => {
			const expected = await queryComplete(line);
			assert.ok(expected.length > 0, "the query offers candidates");
			assert.deepStrictEqual(
				await bashComplete([...words], "", line),
				expected,
			);
		});
	}

	// An assignment value ending in `=` or `:` followed by a space must
	// not swallow the next word.
	for (const [line, words] of [
		["c8ctl --profile= help ", ["--profile", "=", "help"]],
		[
			"c8ctl --profile=modeler: help ",
			["--profile", "=", "modeler", ":", "help"],
		],
	] as const) {
		test(`${line}<TAB> offers help topics`, async () => {
			const offered = await bashComplete([...words], "", line);
			assert.ok(offered.includes("list"), "offers list");
			assert.ok(offered.includes("cluster"), "offers cluster");
		});
	}

	test("echo foo; c8ctl --profile=demo help list <TAB> tolerates a preceding command in COMP_LINE", async () => {
		const expected = await queryComplete("c8ctl --profile=demo help list ");
		assert.ok(expected.length > 0, "the query offers candidates");
		assert.deepStrictEqual(
			await bashComplete(
				["--profile", "=", "demo", "help", "list"],
				"",
				"echo foo; c8ctl --profile=demo help list ",
			),
			expected,
		);
	});

	// A preceding command in COMP_LINE must not make an empty or
	// trailing-colon assignment swallow the next word.
	for (const [line, words] of [
		["echo foo; c8ctl --profile= help ", ["--profile", "=", "help"]],
		[
			"echo foo; c8ctl --profile=modeler: help ",
			["--profile", "=", "modeler", ":", "help"],
		],
	] as const) {
		test(`${line}<TAB> offers help topics`, async () => {
			const offered = await bashComplete([...words], "", line);
			assert.ok(offered.includes("list"), "offers list");
			assert.ok(offered.includes("cluster"), "offers cluster");
		});
	}

	// A following command in COMP_LINE (cursor before it) must not make
	// an empty or trailing-colon assignment swallow the next word.
	for (const [prefix, words] of [
		["c8ctl --profile= help li", ["--profile", "=", "help"]],
		[
			"c8ctl --profile=modeler: help li",
			["--profile", "=", "modeler", ":", "help"],
		],
	] as const) {
		test(`${prefix}<TAB>; echo done offers help topics`, async () => {
			const offered = await bashComplete(
				[...words],
				"li",
				`${prefix}; echo done`,
				prefix.length,
			);
			assert.ok(offered.includes("list"), "offers list");
		});
	}

	test("a 20 KB inline --body value does not stall completion", async () => {
		const body = `{"a":"${"x".repeat(20000)}"}`;
		const started = Date.now();
		const offered = await bashComplete(
			["--profile=demo", "help", "--body", body],
			"",
			`c8ctl --profile=demo help --body ${body} `,
		);
		assert.ok(Date.now() - started < 3000, "completes quickly");
		assert.ok(Array.isArray(offered));
	});

	test("c8ctl cluster-api process-instance --body <TAB> offers no operation name", async () => {
		const operations = await bashComplete(["cluster-api", "process-instance"]);
		assert.ok(operations.length > 0, "operations are offered without --body");
		assert.deepStrictEqual(
			await queryComplete("c8ctl cluster-api process-instance --body "),
			[],
		);
		const offered = await bashComplete([
			"cluster-api",
			"process-instance",
			"--body",
		]);
		for (const op of operations)
			assert.ok(!offered.includes(op), `offers ${op}`);
	});

	test("c8ctl help list --profile=<TAB> offers no resource for the unfinished value", async () => {
		const offered = await bashComplete(["help", "list", "--profile", "="]);
		for (const word of ["process-instance", "pi"])
			assert.ok(!offered.includes(word), `offers ${word}`);
	});

	for (const option of ["--profile", "--output"]) {
		for (const current of ["", "li"]) {
			test(`c8ctl help ${option}=${current}<TAB> offers no topic for the option value`, async () => {
				const offered = await bashComplete(["help", option, "="], current);
				assert.ok(!offered.includes("list"), "offers list");
			});
		}
	}

	test("c8ctl help list <TAB> offers list's resources", async () => {
		const offered = await bashComplete(["help", "list"]);
		assert.ok(offered.includes("process-instance"));
		assert.ok(offered.includes("pi"));
	});

	test("c8ctl help pi <TAB> offers the verbs that take it", async () => {
		const offered = await bashComplete(["help", "pi"]);
		assert.ok(offered.includes("search"));
		assert.ok(offered.includes("cancel"));
	});
});
