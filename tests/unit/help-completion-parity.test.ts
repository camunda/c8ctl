/**
 * Help and completion resolve equivalent command forms identically.
 *
 * The resource may come before the verb (`pi search`), a verb may be an
 * alias (`w`, resource-aware `rm`), and flags may come before the resource
 * (`search --state ACTIVE pi`). Each row lists forms that name the same
 * command: every help form must render the same help, every completion form
 * must offer the exact same candidates, and those candidates must include
 * every flag the help lists.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { completeTokens } from "../../src/framework/ui/completion.ts";
import { c8, c8WithEnv } from "../utils/cli.ts";

interface ParityRow {
	name: string;
	/** argv forms (without `--json`) that must render the same help. */
	help: string[][];
	/** Completed words before an empty cursor that must complete the same. */
	completion: string[][];
}

const ROWS: ParityRow[] = [
	{
		name: "search pi",
		help: [
			["help", "search", "pi"],
			["help", "pi", "search"],
			["search", "pi", "--help"],
			["pi", "search", "--help"],
			["search", "--state", "ACTIVE", "pi", "--help"],
			["--profile", "x", "search", "pi", "--help"],
		],
		completion: [
			["search", "pi"],
			["pi", "search"],
			["search", "--state", "ACTIVE", "pi"],
			["--profile", "x", "search", "pi"],
			["search", "pi", "--state", "ACTIVE"],
		],
	},
	{
		name: "rm plugin (unload)",
		help: [
			["help", "rm", "plugin"],
			["help", "unload", "plugin"],
			["help", "plugin", "rm"],
			["rm", "plugin", "--help"],
			["unload", "plugin", "--help"],
			["plugin", "unload", "--help"],
			["rm", "--force", "plugin", "--help"],
		],
		completion: [
			["rm", "plugin"],
			["unload", "plugin"],
			["plugin", "rm"],
			["plugin", "unload"],
			["rm", "--force", "plugin"],
		],
	},
	{
		name: "rm profile (remove)",
		help: [
			["help", "rm", "profile"],
			["help", "remove", "profile"],
			["help", "profile", "remove"],
			["rm", "profile", "--help"],
			["profile", "rm", "--help"],
		],
		completion: [
			["rm", "profile"],
			["remove", "profile"],
			["profile", "rm"],
			["profile", "remove"],
		],
	},
	{
		name: "extension list (resource-first built-in verb)",
		help: [
			["help", "extension", "list"],
			["help", "list", "extension"],
		],
		completion: [
			["extension", "list"],
			["list", "extension"],
		],
	},
	{
		name: "w (watch)",
		help: [
			["help", "w"],
			["help", "watch"],
			["w", "--help"],
			["watch", "--help"],
		],
		completion: [["w"], ["watch"]],
	},
];

function candidateSet(tokens: string[], current = ""): string[] {
	return completeTokens(tokens, current)
		.candidates.map((c) => c.value)
		.sort();
}

async function helpJson(args: string[]): Promise<{
	text: string;
	flags: string[];
}> {
	const result = await c8WithEnv({ C8CTL_OUTPUT_MODE: "" }, ...args, "--json");
	assert.strictEqual(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
	const parsed: unknown = JSON.parse(result.stdout);
	assert.ok(parsed && typeof parsed === "object");
	const flags =
		"flags" in parsed && Array.isArray(parsed.flags)
			? parsed.flags.map((f: { name: string }) => f.name)
			: [];
	return { text: result.stdout, flags };
}

describe("help and completion parity across equivalent forms", () => {
	for (const row of ROWS) {
		test(`${row.name}: every help form renders the same help`, async () => {
			// Sequential, not Promise.all: the forms share one fresh data dir, and
			// concurrent first runs race on seeding profiles.json (on Windows a
			// reader can hit the file mid-rename and fail).
			const helps: Awaited<ReturnType<typeof helpJson>>[] = [];
			for (const args of row.help) helps.push(await helpJson(args));
			for (const [i, h] of helps.entries()) {
				assert.strictEqual(
					h.text,
					helps[0].text,
					`c8ctl ${row.help[i].join(" ")} differs from c8ctl ${row.help[0].join(" ")}`,
				);
			}
		});

		test(`${row.name}: every completion form offers the same candidates`, () => {
			const expected = candidateSet(row.completion[0]);
			assert.ok(expected.length > 0);
			for (const tokens of row.completion) {
				assert.deepStrictEqual(
					candidateSet(tokens),
					expected,
					`c8ctl ${tokens.join(" ")} <TAB>`,
				);
				assert.deepStrictEqual(
					candidateSet(tokens, "--"),
					expected.filter((v) => v.startsWith("--")),
					`c8ctl ${tokens.join(" ")} --<TAB>`,
				);
			}
		});

		test(`${row.name}: completion offers every flag the help lists`, async () => {
			const { flags } = await helpJson(row.help[0]);
			const offered = new Set(candidateSet(row.completion[0], "--"));
			for (const flag of flags) {
				assert.ok(offered.has(flag), `${flag} missing from completion`);
			}
		});
	}

	test("a multi-target alias offers the resources of every verb it names", () => {
		const expected = ["plugin", "plugins", "profile", "profiles"];
		for (const tokens of [["rm"], ["help", "rm"]]) {
			assert.deepStrictEqual(
				completeTokens(tokens, "")
					.candidates.filter((c) => c.kind === "resource")
					.map((c) => c.value)
					.sort(),
				expected,
				tokens.join(" "),
			);
		}
	});

	test("help <plugin namespace> offers its subcommands", async () => {
		// Through the CLI, so the default plugins are loaded.
		const result = await c8(
			"complete",
			"--json",
			"--line",
			"c8ctl help cluster ",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const parsed: { candidates: { value: string }[] } = JSON.parse(
			result.stdout,
		);
		const offered = parsed.candidates.map((c) => c.value);
		for (const sub of ["start", "logs", "log"]) {
			assert.ok(offered.includes(sub), `${sub} missing from help cluster`);
		}
	});

	test("a plugin namespace keeps subcommands named like built-in verbs", async () => {
		// `cluster list` is the cluster plugin's, not `list cluster`.
		const result = await c8(
			"complete",
			"--json",
			"--line",
			"c8ctl cluster list --",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const parsed: { candidates: { value: string }[] } = JSON.parse(
			result.stdout,
		);
		const offered = parsed.candidates.map((c) => c.value);
		for (const flag of ["--all", "--limit"]) {
			assert.ok(!offered.includes(flag), `${flag} offered for cluster list`);
		}
	});

	test("help <plugin namespace> offers no reversed built-in verbs", async () => {
		const result = await c8(
			"complete",
			"--json",
			"--line",
			"c8ctl help cluster ",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const parsed: { candidates: { value: string; kind: string }[] } =
			JSON.parse(result.stdout);
		const verbs = parsed.candidates.filter((c) => c.kind === "verb");
		assert.deepStrictEqual(verbs, []);
	});

	for (const shell of ["bash", "zsh"]) {
		test(`${shell}: a multi-target alias gets its own branch with every target's resources`, async () => {
			const result = await c8("completion", shell);
			assert.strictEqual(result.status, 0, result.stderr);
			const script = result.stdout;
			const rmBranch = script.indexOf("        'rm')");
			assert.ok(rmBranch >= 0, "expected a dedicated rm branch");
			for (const verb of ["remove", "unload"]) {
				const verbBranch = script.search(new RegExp(`\\n {8}'${verb}'\\|`));
				assert.ok(verbBranch > rmBranch, `rm branch must precede ${verb}`);
			}
		});
	}

	test("bash: c8ctl rm p<TAB> offers plugin and profile forms", async (t) => {
		if (spawnSync("bash", ["-c", "true"]).status !== 0) {
			t.skip("bash not available");
			return;
		}
		const result = await c8("completion", "bash");
		assert.strictEqual(result.status, 0, result.stderr);
		const run = spawnSync(
			"bash",
			[
				"-c",
				'eval "$SCRIPT"; COMP_WORDS=(c8ctl rm p); COMP_CWORD=2; _c8ctl_completions; printf "%s\\n" "$' +
					'{COMPREPLY[@]}"',
			],
			{ env: { ...process.env, SCRIPT: result.stdout }, encoding: "utf8" },
		);
		assert.strictEqual(run.status, 0, run.stderr);
		assert.deepStrictEqual(run.stdout.split("\n").filter(Boolean).sort(), [
			"plugin",
			"plugins",
			"profile",
			"profiles",
		]);
	});

	test("help <resource> offers the verbs that take it", () => {
		const verbs = completeTokens(["help", "plugin"], "")
			.candidates.filter((c) => c.kind === "verb")
			.map((c) => c.value)
			.sort();
		assert.deepStrictEqual(verbs, [
			"doctor",
			"downgrade",
			"init",
			"list",
			"load",
			"sync",
			"unload",
			"upgrade",
		]);
	});
});
