/**
 * Guards for the scoped help levels (#1194):
 *
 * - every command is reachable from the root by following `next`;
 * - each level stays within a size budget, for text and JSON;
 * - `--help --json` answers in JSON for one invocation and leaves the
 *   session's output mode unchanged;
 * - `c8ctl catalog --json` and `c8ctl complete --json --line` answer.
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { c8ctl } from "../../src/core/runtime.ts";
import { COMMAND_REGISTRY } from "../../src/framework/command-registry.ts";
import { buildCatalog } from "../../src/framework/ui/catalog.ts";
import {
	completeLine,
	completeTokens,
} from "../../src/framework/ui/completion.ts";
import { showCommandHelp, showHelp } from "../../src/framework/ui/help.ts";
import { buildBuiltinHelp } from "../../src/framework/ui/help-levels.ts";
import { c8WithEnv } from "../utils/cli.ts";

interface Level {
	level: string;
	command: string;
	next: string[];
	children?: { name: string; aliases: string[]; help: string }[];
}

function isLevel(value: unknown): value is Level {
	return (
		typeof value === "object" &&
		value !== null &&
		"level" in value &&
		"command" in value &&
		"next" in value &&
		Array.isArray(value.next)
	);
}

/** Words of a `c8ctl … --help --json` pointer. */
function wordsOf(pointer: string): string[] {
	const words = pointer.split(" ");
	assert.strictEqual(words[0], "c8ctl", pointer);
	assert.deepStrictEqual(words.slice(-2), ["--help", "--json"], pointer);
	return words.slice(1, -2);
}

describe("help levels (#1194)", () => {
	let captured: string[];
	let originalLog: typeof console.log;
	let originalMode: typeof c8ctl.outputMode;

	beforeEach(() => {
		captured = [];
		originalLog = console.log;
		originalMode = c8ctl.outputMode;
		console.log = (...args: unknown[]) => {
			captured.push(args.join(" "));
		};
	});
	afterEach(() => {
		console.log = originalLog;
		c8ctl.outputMode = originalMode;
	});

	/** Render the help of `words` (`[]` = root) in a mode and return it. */
	async function render(
		words: readonly string[],
		mode: "json" | "text",
	): Promise<string> {
		captured = [];
		c8ctl.outputMode = mode;
		if (words.length === 0) showHelp();
		else await showCommandHelp(words[0], words.slice(1));
		return captured.join("\n");
	}

	async function level(words: readonly string[]): Promise<Level> {
		const parsed: unknown = JSON.parse(await render(words, "json"));
		assert.ok(isLevel(parsed), `help of '${words.join(" ")}' is a level`);
		return parsed;
	}

	/** Walk every level from the root by following `next`. */
	async function walk(): Promise<Map<string, Level>> {
		const seen = new Map<string, Level>();
		const queue: string[][] = [[]];
		while (queue.length > 0) {
			const words = queue.shift() ?? [];
			const key = words.join(" ");
			if (seen.has(key)) continue;
			const current = await level(words);
			seen.set(key, current);
			for (const pointer of current.next) queue.push(wordsOf(pointer));
		}
		return seen;
	}

	test("every built-in verb and verb + resource is reachable from the root", async () => {
		const seen = await walk();
		for (const [verb, def] of Object.entries(COMMAND_REGISTRY)) {
			// The help verb's own level is `help help` (`help --help` is root).
			const key = verb === "help" ? "help help" : verb;
			assert.ok(seen.has(key), `'${verb}' reachable from the root`);
			const verbLevel = seen.get(key);
			for (const resource of def.resources) {
				const names = (verbLevel?.children ?? []).flatMap((c) => [
					c.name,
					...c.aliases,
				]);
				if (verb === "cluster-api" || verb === "hub" || verb === "console")
					continue;
				assert.ok(
					names.includes(resource),
					`'${verb} ${resource}' listed under '${verb}'`,
				);
			}
			for (const child of verbLevel?.children ?? []) {
				if (verb === "cluster-api" || verb === "hub" || verb === "console")
					break;
				assert.ok(
					seen.has(`${verb} ${child.name}`),
					`'${verb} ${child.name}' reachable`,
				);
			}
		}
		// Generated API operations are reachable too (#1192 levels).
		const operations = [...seen.values()].filter(
			(l) => l.level === "operation",
		);
		assert.ok(operations.length > 100, "API operations reachable");
	});

	test("every child's help pointer is also in next", async () => {
		const seen = await walk();
		for (const [key, current] of seen) {
			for (const child of current.children ?? []) {
				assert.ok(
					current.next.includes(child.help),
					`'${key}': child ${child.name} help pointer in next`,
				);
			}
		}
	});

	test("leaves have an empty next", async () => {
		assert.deepStrictEqual((await level(["search", "pi"])).next, []);
		assert.deepStrictEqual((await level(["pi", "search"])).next, []);
	});

	test("both word orders give the same resource level", async () => {
		assert.deepStrictEqual(
			await level(["search", "pi"]),
			await level(["pi", "search"]),
		);
	});

	// Size budgets per level (bytes). The root lists every command in one
	// line each; lower levels are small. Raise a budget deliberately, not to
	// make a failing test pass: the point is that `help <verb>` and
	// `<verb> <resource> --help` stay a fraction of the full catalog.
	const budgets: { words: string[]; text: number; json: number }[] = [
		{ words: [], text: 48_000, json: 32_000 },
		{ words: ["search"], text: 3_000, json: 8_000 },
		{ words: ["list"], text: 4_000, json: 10_000 },
		{ words: ["get"], text: 4_000, json: 10_000 },
		{ words: ["search", "pi"], text: 3_000, json: 6_000 },
		{ words: ["create", "pi"], text: 4_000, json: 8_000 },
	];
	for (const { words, text, json } of budgets) {
		const name = words.length ? words.join(" ") : "<root>";
		test(`help of ${name} stays within its size budget`, async () => {
			const textSize = Buffer.byteLength(await render(words, "text"));
			const jsonSize = Buffer.byteLength(await render(words, "json"));
			assert.ok(textSize <= text, `${name} text: ${textSize} > ${text}`);
			assert.ok(jsonSize <= json, `${name} JSON: ${jsonSize} > ${json}`);
		});
	}

	test("every verb and verb + resource level stays within 12 KB", async () => {
		const seen = await walk();
		for (const [key, current] of seen) {
			// The root has its own budget; the generated API namespaces'
			// top levels list every operation today, and are scoped by #1192.
			if (
				key === "" ||
				key === "cluster-api" ||
				key === "hub" ||
				key === "console"
			)
				continue;
			const size = Buffer.byteLength(JSON.stringify(current));
			assert.ok(size <= 12_000, `'${key}' JSON help is ${size} bytes`);
		}
	});

	test("resource level shows only that resource's flags", async () => {
		const text = await render(["search", "pi"], "text");
		assert.ok(text.includes("--state"));
		assert.ok(!text.includes("--assignee"), "user-task flag not shown");
		assert.ok(text.includes("c8ctl search pi"));
	});

	test("verb level lists resources with a one-line purpose, no flags", async () => {
		const text = await render(["search"], "text");
		assert.ok(text.includes("pi"));
		assert.ok(!text.includes("--assignee"));
	});

	test("catalog lists built-ins, cluster-api and hub", () => {
		const catalog = buildCatalog();
		const names = catalog.namespaces.map((n) => n.name);
		for (const name of ["built-in", "cluster-api", "hub", "console"]) {
			assert.ok(names.includes(name), name);
		}
		const narrowed = buildCatalog({ namespace: "built-in", resource: "pi" });
		assert.ok(
			JSON.stringify(narrowed.namespaces[0].commands).includes(
				'"c8ctl search pi"',
			),
		);
	});

	test("completion query", () => {
		const flags = completeLine("c8ctl search pi --st");
		assert.strictEqual(flags.position, "flag");
		assert.ok(flags.candidates.some((c) => c.value === "--state"));
		const verbs = completeLine("c8ctl sea");
		assert.deepStrictEqual(
			verbs.candidates.map((c) => c.value),
			["search"],
		);
		const resources = completeTokens(["search"], "");
		assert.strictEqual(resources.position, "resource");
		assert.ok(resources.candidates.some((c) => c.value === "pi"));
	});

	test("completion query: --version / -v take a value only after the verb (#1576)", () => {
		for (const option of ["--version", "-v"]) {
			// Before the verb: boolean, so the next word is the verb.
			const verb = completeLine(`c8ctl ${option} `);
			assert.strictEqual(verb.position, "verb");
			const resource = completeLine(`c8ctl ${option} get `);
			assert.strictEqual(resource.position, "resource");
			assert.ok(resource.candidates.some((c) => c.value === "pi"));
			// After the verb: the definition version, then the resource slot.
			assert.strictEqual(
				completeLine(`c8ctl get ${option} `).position,
				"value",
			);
			const after = completeLine(`c8ctl get ${option} 3 `);
			assert.strictEqual(after.position, "resource");
			assert.ok(after.candidates.some((c) => c.value === "pi"));
		}
	});

	test("empty cursor offers flags alongside positionals", () => {
		for (const r of [
			completeLine("c8ctl search pi "),
			completeTokens(["search", "pi"], ""),
		]) {
			const values = r.candidates.map((c) => c.value);
			assert.ok(values.includes("--state"), JSON.stringify(values));
			assert.ok(values.includes("--profile"), JSON.stringify(values));
		}
		assert.ok(
			completeTokens(["search"], "").candidates.some(
				(c) => c.value === "--profile",
			),
		);
		// A pending flag value still offers values only.
		const value = completeLine("c8ctl search pi --state ");
		assert.strictEqual(value.position, "value");
		assert.ok(value.candidates.every((c) => c.kind === "value"));
	});

	test("completion resolves resource flags before the resource and aliases by resource", () => {
		const early = completeLine("c8ctl search --state ACTIVE pi --st");
		assert.ok(early.candidates.some((c) => c.value === "--state"));
		const earlyValue = completeLine("c8ctl search --state ");
		assert.strictEqual(earlyValue.position, "value");
		assert.ok(earlyValue.candidates.some((c) => c.value === "ACTIVE"));
		const rm = completeLine("c8ctl rm plugin --").candidates.map(
			(c) => c.value,
		);
		assert.ok(rm.includes("--force"), JSON.stringify(rm));
		assert.ok(!rm.includes("--none"), JSON.stringify(rm));
		const run = completeLine("c8ctl run ./");
		assert.strictEqual(run.files, true);
	});

	test("root help's help child reaches the help verb level via the CLI", async () => {
		const root = JSON.parse(await render([], "json"));
		const child = root.children.find(
			(c: { name: string }) => c.name === "help",
		);
		assert.strictEqual(child.help, "c8ctl help help --help --json");
		const result = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "" },
			...wordsOf(child.help),
			"--help",
			"--json",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const parsed = JSON.parse(result.stdout);
		assert.strictEqual(parsed.level, "verb");
		assert.ok(
			parsed.flags.some((f: { name: string }) => f.name === "--output"),
		);
	});

	test("scoped help resolves verb aliases by resource", () => {
		assert.strictEqual(
			buildBuiltinHelp(["rm", "plugin"])?.json.command,
			"c8ctl unload plugin",
		);
		assert.strictEqual(
			buildBuiltinHelp(["plugin", "rm"])?.json.command,
			"c8ctl unload plugin",
		);
		assert.strictEqual(
			buildBuiltinHelp(["rm", "profile"])?.json.command,
			"c8ctl remove profile",
		);
	});

	for (const topic of ["plugin", "plugins"]) {
		test(`help ${topic} --json is pure JSON`, async () => {
			const result = await c8WithEnv(
				{ C8CTL_OUTPUT_MODE: "" },
				"help",
				topic,
				"--json",
			);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.doesNotThrow(() => JSON.parse(result.stdout), result.stdout);
		});
	}

	test("resource-first help where the resource is also a verb", () => {
		assert.strictEqual(
			buildBuiltinHelp(["list", "extension"])?.json.command,
			buildBuiltinHelp(["extension", "list"])?.json.command,
		);
		assert.match(
			buildBuiltinHelp(["list", "extension"])?.json.command ?? "",
			/extension/,
		);
	});

	test("flag completion before the resource offers resource flags", () => {
		const values = completeLine("c8ctl search --st").candidates.map(
			(c) => c.value,
		);
		assert.ok(values.includes("--state"), values.join(","));
	});

	test("catalog --resource matches plugin subcommand aliases", async () => {
		for (const word of ["logs", "log"]) {
			const result = await c8WithEnv(
				{ C8CTL_OUTPUT_MODE: "" },
				"catalog",
				"--json",
				"--namespace",
				"plugins",
				"--resource",
				word,
			);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.ok(
				result.stdout.includes('"c8ctl cluster"'),
				`cluster missing for --resource ${word}: ${result.stdout}`,
			);
		}
	});

	test("catalog --resource matches API command aliases", () => {
		const all = buildCatalog({ namespace: "cluster-api" });
		const cmds = JSON.parse(JSON.stringify(all.namespaces[0].commands));
		for (const c of cmds.slice(0, 50)) {
			for (const alias of c.aliases) {
				const word = alias.split(" ")[1];
				const narrowed = buildCatalog({
					namespace: "cluster-api",
					resource: word,
				});
				assert.ok(
					JSON.stringify(narrowed.namespaces[0].commands).includes(
						JSON.stringify(c.command),
					),
					`${c.command} missing for --resource ${word}`,
				);
			}
		}
	});
});

describe("--help --json is per invocation (#1194)", () => {
	for (const args of [
		["--help", "--json"],
		["search", "--help", "--json"],
		["search", "pi", "--help", "--json"],
		["help", "pi", "search", "--json"],
		["catalog", "--json", "--namespace", "built-in"],
		["complete", "--json", "--line", "c8ctl search pi --"],
	]) {
		test(`c8ctl ${args.join(" ")} answers JSON and leaves the session in text mode`, async () => {
			const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-help-levels-"));
			const sessionPath = join(dataDir, "session.json");
			writeFileSync(sessionPath, JSON.stringify({ outputMode: "text" }));
			const before = readFileSync(sessionPath, "utf-8");
			try {
				const result = await c8WithEnv(
					{
						C8CTL_DATA_DIR: dataDir,
						C8CTL_MODELER_DIR: dataDir,
						C8CTL_OUTPUT_MODE: "",
					},
					...args,
				);
				assert.strictEqual(result.status, 0, result.stderr);
				JSON.parse(result.stdout);
				assert.strictEqual(readFileSync(sessionPath, "utf-8"), before);
			} finally {
				rmSync(dataDir, { recursive: true, force: true });
			}
		});
	}
});
