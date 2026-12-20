/**
 * CLI behavioural tests for shell completion commands.
 *
 * These tests exercise the full dispatch path by spawning the CLI
 * as a subprocess. They verify that completion scripts are emitted
 * for each supported shell and that invalid inputs are rejected.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8 } from "../utils/cli.ts";

// ─── bash completion ─────────────────────────────────────────────────────────

describe("CLI behavioural: completion bash", () => {
	test("exits 0 and emits a bash completion script", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("_c8ctl_completions"),
			"Expected bash completion function",
		);
		assert.ok(
			result.stdout.includes("complete -F"),
			"Expected complete -F registration",
		);
	});

	test("script registers both c8ctl and c8 aliases", async () => {
		const result = await c8("completion", "bash");
		assert.ok(result.stdout.includes("c8ctl"), "Expected c8ctl alias");
		assert.ok(result.stdout.includes(" c8"), "Expected c8 alias");
	});
});

// ─── zsh completion ──────────────────────────────────────────────────────────

describe("CLI behavioural: completion zsh", () => {
	test("exits 0 and emits a zsh completion script", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("#compdef"),
			"Expected zsh #compdef directive",
		);
		assert.ok(
			result.stdout.includes("_c8ctl"),
			"Expected zsh completion function",
		);
	});
});

// ─── fish completion ─────────────────────────────────────────────────────────

describe("CLI behavioural: completion fish", () => {
	test("exits 0 and emits a fish completion script", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("complete -c c8ctl"),
			"Expected fish complete command",
		);
	});
});

// ─── error cases ─────────────────────────────────────────────────────────────

describe("CLI behavioural: completion errors", () => {
	test("exits 1 when no shell type is provided", async () => {
		const result = await c8("completion");
		assert.strictEqual(result.status, 1);
	});

	test("exits 1 for unknown shell type", async () => {
		const result = await c8("completion", "powershell");
		assert.strictEqual(result.status, 1);
	});
});

// ─── cluster plugin completions ──────────────────────────────────────────────

/** Every `cluster` subcommand and alias the plugin declares. */
const CLUSTER_SUBCOMMANDS = [
	"start",
	"stop",
	"status",
	"logs",
	"log",
	"list",
	"list-remote",
	"install",
	"delete",
	"purge",
	"secrets",
	"physical-tenants",
];

function bashClusterSubcommands(script: string): string[] {
	const match = script.match(/local cluster_resources="([^"]*)"/);
	assert.ok(match, "Expected cluster_resources in bash completions");
	return match[1].split(/\s+/).filter(Boolean);
}

function zshClusterSubcommands(script: string): string[] {
	const match = script.match(/'cluster'\)\n\s*resources=\(\n([\s\S]*?)\n\s*\)/);
	assert.ok(match, "Expected cluster resources block in zsh completions");
	return match[1]
		.split("\n")
		.map((line) => line.trim().match(/^'([^:']+):/)?.[1])
		.filter((name): name is string => name !== undefined);
}

function fishClusterSubcommands(script: string): string[] {
	return [
		...script.matchAll(
			/^complete -c c8ctl -n '__fish_seen_subcommand_from cluster(?:; and test \(count \(__c8ctl_positionals\)\) -eq 1)?' -a '([^']+)'/gm,
		),
	].map((m) => m[1]);
}

describe("CLI behavioural: cluster plugin completions", () => {
	test("bash completion includes cluster verb", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("cluster"),
			"Expected cluster verb in bash completions",
		);
	});

	test("bash completion includes cluster subcommands", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		// Exact set: a substring check would pass with "logs" alone.
		assert.deepStrictEqual(
			bashClusterSubcommands(result.stdout).sort(),
			[...CLUSTER_SUBCOMMANDS].sort(),
		);
	});

	test("zsh completion includes cluster verb with description", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("cluster"),
			"Expected cluster verb in zsh completions",
		);
	});

	test("zsh completion includes cluster subcommands", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		// Exact set: a substring check would pass with "logs" alone.
		assert.deepStrictEqual(
			zshClusterSubcommands(result.stdout).sort(),
			[...CLUSTER_SUBCOMMANDS].sort(),
		);
	});

	test("fish completion includes cluster verb", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("cluster"),
			"Expected cluster verb in fish completions",
		);
	});

	test("fish completion includes cluster subcommands", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		// Exact set: a substring check would pass with "logs" alone.
		assert.deepStrictEqual(
			fishClusterSubcommands(result.stdout).sort(),
			[...CLUSTER_SUBCOMMANDS].sort(),
		);
	});
});

// ─── bpmn completions ───────────────────────────────────────────────────────

describe("CLI behavioural: bpmn completions", () => {
	test("bash completion includes bpmn verb", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("bpmn"),
			"Expected bpmn verb in bash completions",
		);
	});

	test("bash completion includes bpmn subcommands", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		for (const sub of ["lint"]) {
			assert.ok(
				result.stdout.includes(sub),
				`Expected bpmn subcommand "${sub}" in bash completions`,
			);
		}
	});

	test("zsh completion includes bpmn verb with description", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("bpmn"),
			"Expected bpmn verb in zsh completions",
		);
	});

	test("zsh completion includes bpmn subcommands", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		for (const sub of ["lint"]) {
			assert.ok(
				result.stdout.includes(sub),
				`Expected bpmn subcommand "${sub}" in zsh completions`,
			);
		}
	});

	test("fish completion includes bpmn verb", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("bpmn"),
			"Expected bpmn verb in fish completions",
		);
	});

	test("fish completion includes bpmn subcommands", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		for (const sub of ["lint"]) {
			assert.ok(
				result.stdout.includes(sub),
				`Expected bpmn subcommand "${sub}" in fish completions`,
			);
		}
	});
});

// ─── element-template completions ────────────────────────────────────────────

describe("CLI behavioural: element-template completions", () => {
	test("bash completion includes element-template verb", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("element-template"),
			"Expected element-template verb in bash completions",
		);
	});

	test("bash completion includes element-template resources", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		for (const sub of ["apply", "info", "get-properties"]) {
			assert.ok(
				result.stdout.includes(sub),
				`Expected element-template resource "${sub}" in bash completions`,
			);
		}
	});

	test("zsh completion includes element-template verb", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("element-template"),
			"Expected element-template verb in zsh completions",
		);
	});

	test("fish completion includes element-template verb", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("element-template"),
			"Expected element-template verb in fish completions",
		);
	});
});

// ─── feel completions ─────────────────────────────────────────────────────────

describe("CLI behavioural: feel completions", () => {
	test("bash completion includes feel verb", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("feel"),
			"Expected feel verb in bash completions",
		);
	});

	test("bash completion includes evaluate subcommand", async () => {
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("evaluate"),
			"Expected evaluate subcommand in bash completions",
		);
	});

	test("zsh completion includes feel verb", async () => {
		const result = await c8("completion", "zsh");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("feel"),
			"Expected feel verb in zsh completions",
		);
	});

	test("fish completion includes feel verb", async () => {
		const result = await c8("completion", "fish");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stdout.includes("feel"),
			"Expected feel verb in fish completions",
		);
	});
});

// ─── help-context completion in the generated scripts ────────────────

describe("CLI behavioural: help-context completion in scripts", () => {
	test("bash script completes help <verb> and help <resource>", async () => {
		const { stdout } = await c8("completion", "bash");
		assert.match(
			stdout,
			/'help:list'[|'a-z:]*\)\n\s+COMPREPLY=\( \$\(compgen -W "[^"]*\bprocess-instance\b/,
		);
		assert.match(
			stdout,
			/'help:pi'[|'a-z:]*\)\n\s+COMPREPLY=\( \$\(compgen -W "[^"]*\bsearch\b/,
		);
	});

	test("zsh script completes help <verb> and help <resource>", async () => {
		const { stdout } = await c8("completion", "zsh");
		assert.match(
			stdout,
			/'help:list'[|'a-z:]*\) compadd -- [^;]*\bprocess-instance\b/,
		);
		assert.match(stdout, /'help:pi'[|'a-z:]*\) compadd -- [^;]*\bsearch\b/);
	});

	test("fish script completes help <verb> and help <resource>", async () => {
		const { stdout } = await c8("completion", "fish");
		assert.match(
			stdout,
			/contains -- \$p\[1\] help menu; and test \$p\[2\] = list' -a '[^']*\bprocess-instance\b/,
		);
		assert.match(
			stdout,
			/contains -- \$p\[1\] help menu; and test \$p\[2\] = pi' -a '[^']*\bsearch\b/,
		);
		// Help topics are offered only right after `help`, not after a topic.
		assert.match(
			stdout,
			/__fish_seen_subcommand_from help menu; and test \(count \(__c8ctl_positionals\)\) -eq 1' -a 'list'/,
		);
	});
});
