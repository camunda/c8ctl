/**
 * Tests for scripts/sync-readme-commands.ts
 *
 * Verifies that the README command reference generator correctly
 * derives documentation from COMMAND_REGISTRY.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	DOCS_FRONTMATTER,
	DOCS_PREAMBLE,
	docsCommand,
	END_MARKER,
	filterVerbSpecificFlags,
	formatFlag,
	generate,
	generateCommandContent,
	generateDocs,
	generateVerbResourceList,
	renderFlagsTable,
	renderPositionals,
	resourceDisplay,
	START_MARKER,
	uniqueAliases,
	VRL_END_MARKER,
	VRL_START_MARKER,
} from "../../scripts/sync-readme-commands.ts";
import type { CommandDef } from "../../src/framework/command-registry.ts";
import {
	COMMAND_REGISTRY,
	GLOBAL_FLAGS,
	SEARCH_FLAGS,
} from "../../src/framework/command-registry.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, "../..");
const README_PATH = resolve(ROOT, "README.md");

/** Extract the generated output section for a specific verb heading */
function verbSection(output: string, verb: string): string {
	const heading = `#### \`${verb}\``;
	const start = output.indexOf(heading);
	if (start === -1) return "";
	const nextHeading = output.indexOf("\n#### ", start + heading.length);
	return nextHeading === -1
		? output.slice(start)
		: output.slice(start, nextHeading);
}

/** Widened registry for iteration */
const REGISTRY: Readonly<Record<string, CommandDef>> = COMMAND_REGISTRY;

// ─── generate() README pointer tests ─────────────────────────────────────────

describe("generate() README pointer", () => {
	const output = generate();

	test("starts with Command Reference heading", () => {
		assert.ok(output.startsWith("## Command Reference"));
	});

	test("contains auto-generated pointer notice as HTML comment", () => {
		assert.ok(output.includes("<!-- Auto-generated pointer"));
		assert.ok(output.includes("-->"));
	});

	test("links to the in-repo command reference", () => {
		assert.ok(output.includes("docs/command-reference.md"));
	});

	test("links to the command reference on docs.camunda.io", () => {
		// Use a regex match rather than String.includes on a URL literal to avoid
		// CodeQL's js/incomplete-url-substring-sanitization false positive — this is
		// a docs-link presence assertion, not URL validation.
		assert.match(
			output,
			/docs\.camunda\.io\/docs\/next\/apis-tools\/c8ctl\/command-reference/,
		);
	});

	test("references the Command Structure section", () => {
		assert.ok(output.includes("#command-structure"));
	});

	test("does not embed the full per-command reference", () => {
		assert.ok(!output.includes("### Global Flags"));
		assert.ok(!output.includes("### Commands"));
	});
});

// ─── Full command content (README-level, headingBase=3) structure ────────────

describe("generateCommandContent(3) output structure", () => {
	const output = generateCommandContent(3).join("\n");

	test("contains Global Flags section", () => {
		assert.ok(output.includes("### Global Flags"));
	});

	test("contains Resource Aliases section", () => {
		assert.ok(output.includes("### Resource Aliases"));
	});

	test("contains Search Flags section", () => {
		assert.ok(output.includes("### Search Flags"));
	});

	test("contains Commands section", () => {
		assert.ok(output.includes("### Commands"));
	});

	test("renders Resources for verbs that support optional resources", () => {
		const optionalResourceVerb = Object.entries(REGISTRY).find(
			([, def]) => def.requiresResource === false && def.resources.length > 0,
		);

		assert.ok(
			optionalResourceVerb,
			"Expected at least one verb with optional resources in COMMAND_REGISTRY",
		);

		const [verb, def] = optionalResourceVerb;
		const expectedResources = def.resources.map(resourceDisplay).join(", ");

		assert.ok(
			output.includes(`#### \`${verb}\``),
			`Missing heading for verb "${verb}"`,
		);
		assert.ok(
			output.includes(`**Resources:** ${expectedResources}`),
			`Missing Resources line for optional-resource verb "${verb}"`,
		);
	});
});

// ─── Every verb in the registry appears in generated output ──────────────────

describe("generateCommandContent(3) includes all registry verbs", () => {
	const output = generateCommandContent(3).join("\n");

	for (const verb of Object.keys(REGISTRY)) {
		test(`verb "${verb}" appears as a heading`, () => {
			assert.ok(
				output.includes(`#### \`${verb}\``),
				`Missing heading for verb "${verb}"`,
			);
		});
	}
});

// ─── Every verb description appears ─────────────────────────────────────────

describe("generateCommandContent(3) includes verb descriptions", () => {
	const output = generateCommandContent(3).join("\n");

	for (const [verb, def] of Object.entries(REGISTRY)) {
		test(`verb "${verb}" shows its description`, () => {
			const raw = def.helpDescription ?? def.description;
			assert.ok(
				output.includes(raw) ||
					// If the raw description has bare <, it will be escaped
					(raw.includes("<") && output.includes(raw.replaceAll("<", "\\<"))),
				`Missing description for "${verb}": expected "${raw}"`,
			);
		});
	}
});

// ─── MDX angle bracket escaping ──────────────────────────────────────────────

describe("verbDescription escapes bare angle brackets for MDX", () => {
	const output = generateCommandContent(3).join("\n");

	test("help verb description escapes bare <command> to \\<command>", () => {
		assert.ok(
			output.includes("\\<command>"),
			"Expected escaped \\<command> in help description",
		);
		// The unescaped form (without preceding backslash) should NOT appear
		// outside backtick spans
		const helpSection = verbSection(output, "help");
		const withoutCodeSpans = helpSection.replace(/`[^`]*`/g, "");
		const hasBareAngleBracket = /(?<!\\)<command>/.test(withoutCodeSpans);
		assert.ok(
			!hasBareAngleBracket,
			"Bare <command> should not appear outside backtick spans",
		);
	});

	test("angle brackets inside backtick spans are not escaped", () => {
		// Usage lines like `c8 delete <resource> <key>` should keep < unescaped
		assert.ok(
			output.includes("`c8 delete <resource> <key>`"),
			"Expected unescaped <resource> <key> inside backtick usage span",
		);
		// The escaped form should NOT appear inside backtick spans
		assert.ok(
			!output.includes("`c8 delete \\<resource>"),
			"Escaped \\<resource> should not appear inside backtick spans",
		);
	});
});

// ─── Global flags all appear ─────────────────────────────────────────────────

describe("generateCommandContent(3) includes all global flags", () => {
	const output = generateCommandContent(3).join("\n");

	for (const flagName of Object.keys(GLOBAL_FLAGS)) {
		test(`global flag "--${flagName}" appears`, () => {
			assert.ok(
				output.includes(`\`--${flagName}\``),
				`Missing global flag "--${flagName}"`,
			);
		});
	}
});

// ─── Search flags all appear ─────────────────────────────────────────────────

describe("generateCommandContent(3) includes all search flags", () => {
	const output = generateCommandContent(3).join("\n");

	for (const flagName of Object.keys(SEARCH_FLAGS)) {
		test(`search flag "--${flagName}" appears`, () => {
			assert.ok(
				output.includes(`\`--${flagName}\``),
				`Missing search flag "--${flagName}"`,
			);
		});
	}
});

// ─── Resource aliases appear ─────────────────────────────────────────────────

describe("generateCommandContent(3) includes resource aliases", () => {
	const output = generateCommandContent(3).join("\n");
	const aliases = uniqueAliases();

	for (const { alias, canonical } of aliases) {
		test(`alias "${alias}" → "${canonical}" appears`, () => {
			assert.ok(
				output.includes(`\`${alias}\``) && output.includes(`\`${canonical}\``),
				`Missing alias mapping "${alias}" → "${canonical}"`,
			);
		});
	}
});

// ─── Verbs with aliases show them ────────────────────────────────────────────

describe("generateCommandContent(3) shows verb aliases", () => {
	const output = generateCommandContent(3).join("\n");

	for (const [verb, def] of Object.entries(REGISTRY)) {
		if (def.aliases && def.aliases.length > 0) {
			test(`verb "${verb}" lists aliases: ${def.aliases.join(", ")}`, () => {
				for (const alias of def.aliases ?? []) {
					assert.ok(
						output.includes(`\`${alias}\``),
						`Missing alias "${alias}" for verb "${verb}"`,
					);
				}
			});
		}
	}
});

// ─── Verbs with examples show them ───────────────────────────────────────────

describe("generateCommandContent(3) includes help examples", () => {
	const output = generateCommandContent(3).join("\n");

	for (const [verb, def] of Object.entries(REGISTRY)) {
		if (def.helpExamples && def.helpExamples.length > 0) {
			test(`verb "${verb}" includes example commands`, () => {
				for (const ex of def.helpExamples ?? []) {
					assert.ok(
						output.includes(docsCommand(ex.command)),
						`Missing example command "${docsCommand(ex.command)}" for verb "${verb}"`,
					);
				}
			});
		}
	}
});

// ─── Verbs with positionals show them ────────────────────────────────────────

describe("generateCommandContent(3) includes positional arguments", () => {
	const output = generateCommandContent(3).join("\n");

	for (const [verb, def] of Object.entries(REGISTRY)) {
		if (!def.resourcePositionals) continue;
		for (const resource of Object.keys(def.resourcePositionals)) {
			const pos = def.resourcePositionals[resource];
			const expectedLine = `- **${resource}:** ${renderPositionals(pos)}`;
			test(`verb "${verb}" resource "${resource}" shows its positional arguments line`, () => {
				const section = verbSection(output, verb);
				assert.ok(
					section.includes(expectedLine),
					`Missing positional arguments line "${expectedLine}" for ${verb}/${resource}`,
				);
			});
		}
	}
});

// ─── Verbs with resource-specific flags show them ────────────────────────────

describe("generateCommandContent(3) includes resource-specific flags", () => {
	const output = generateCommandContent(3).join("\n");

	for (const [verb, def] of Object.entries(REGISTRY)) {
		if (!def.resourceFlags) continue;
		for (const resource of Object.keys(def.resourceFlags)) {
			const flags = def.resourceFlags[resource];
			if (Object.keys(flags).length === 0) continue;
			test(`verb "${verb}" shows resource "${resource}" flags section`, () => {
				const section = verbSection(output, verb);
				assert.ok(
					section.includes(`<code>${resource}</code>`),
					`Missing resource flag section for "${resource}" in verb "${verb}"`,
				);
			});
		}
	}
});

// ─── Resource alias display in resource-specific flag summaries ──────────────

describe("resource-specific flag summaries include aliases", () => {
	const output = generateCommandContent(3).join("\n");

	test('process-instance summary shows alias "pi"', () => {
		assert.ok(
			output.includes("<code>process-instance</code> (<code>pi</code>)"),
			'Expected process-instance summary to include alias "pi"',
		);
	});

	test('variable summary shows aliases "var" and "vars"', () => {
		assert.ok(
			output.includes(
				"<code>variable</code> (<code>var</code>, <code>vars</code>)",
			),
			'Expected variable summary to include aliases "var" and "vars"',
		);
	});

	test("resources with no short aliases have no parenthetical", () => {
		// "jobs" is a canonical resource with no short aliases
		const jobsSummary = output.includes("<code>jobs</code> (");
		assert.ok(
			!jobsSummary,
			'"jobs" should have no alias parenthetical in its summary',
		);
		// But the resource itself should still appear
		assert.ok(
			output.includes("<code>jobs</code>"),
			'"jobs" should still appear as a resource',
		);
	});
});

// ─── filterVerbSpecificFlags ─────────────────────────────────────────────────

describe("filterVerbSpecificFlags()", () => {
	test("excludes global flags", () => {
		const mockDef = {
			description: "test",
			mutating: false,
			requiresResource: false,
			resources: [],
			flags: {
				help: { type: "boolean" as const, description: "Show help" },
				customFlag: {
					type: "string" as const,
					description: "Custom",
				},
			},
		} satisfies CommandDef;

		const result = filterVerbSpecificFlags(mockDef);
		assert.ok(!("help" in result), "help should be excluded (global flag)");
		assert.ok("customFlag" in result, "customFlag should be included");
	});

	test("excludes search flags", () => {
		const mockDef = {
			description: "test",
			mutating: false,
			requiresResource: false,
			resources: [],
			flags: {
				sortBy: {
					type: "string" as const,
					description: "Sort results",
				},
				myFlag: { type: "string" as const, description: "Mine" },
			},
		} satisfies CommandDef;

		const result = filterVerbSpecificFlags(mockDef);
		assert.ok(!("sortBy" in result), "sortBy should be excluded (search flag)");
		assert.ok("myFlag" in result, "myFlag should be included");
	});

	test("excludes flags already shown in resourceFlags", () => {
		const mockDef = {
			description: "test",
			mutating: false,
			requiresResource: true,
			resources: ["thing"],
			flags: {
				sharedFlag: {
					type: "string" as const,
					description: "Shared",
				},
				verbOnly: {
					type: "string" as const,
					description: "Verb only",
				},
			},
			resourceFlags: {
				thing: {
					sharedFlag: {
						type: "string" as const,
						description: "Shared",
					},
				},
			},
		} satisfies CommandDef;

		const result = filterVerbSpecificFlags(mockDef);
		assert.ok(
			!("sharedFlag" in result),
			"sharedFlag should be excluded (shown per-resource)",
		);
		assert.ok("verbOnly" in result, "verbOnly should be included");
	});
});

// ─── formatFlag() ────────────────────────────────────────────────────────────

describe("formatFlag()", () => {
	test("renders flag without short alias", () => {
		const result = formatFlag("verbose", {
			type: "boolean",
			description: "Verbose output",
		});
		assert.strictEqual(result, "`--verbose`");
	});

	test("renders flag with short alias", () => {
		const result = formatFlag("help", {
			type: "boolean",
			description: "Show help",
			short: "h",
		});
		assert.strictEqual(result, "`--help` / `-h`");
	});
});

// ─── renderFlagsTable() ─────────────────────────────────────────────────────

describe("renderFlagsTable()", () => {
	test("returns empty array for empty flags", () => {
		const result = renderFlagsTable({});
		assert.deepStrictEqual(result, []);
	});

	test("renders table header and rows", () => {
		const result = renderFlagsTable({
			name: {
				type: "string",
				description: "The name",
				required: true,
			},
			verbose: { type: "boolean", description: "Verbose mode" },
		});
		assert.strictEqual(result[0], "| Flag | Type | Required | Description |");
		assert.strictEqual(result[1], "|------|------|----------|-------------|");
		assert.ok(result[2]?.includes("Yes"));
		assert.ok(result[2]?.includes("The name"));
		assert.ok(result[3]?.includes("Verbose mode"));
		assert.ok(!result[3]?.includes("Yes"));
	});

	test("escapes bare angle brackets in descriptions for MDX", () => {
		const [, , row] = renderFlagsTable({
			body: {
				type: "string",
				description: "JSON, or @<file> to read it (see `@<file>`)",
			},
		});
		assert.ok(row?.includes("or @\\<file> to read it (see `@<file>`)"));
	});
});

// ─── renderPositionals() ────────────────────────────────────────────────────

describe("renderPositionals()", () => {
	test("renders required positional", () => {
		const result = renderPositionals([{ name: "key", required: true }]);
		assert.strictEqual(result, "`<key>` (required)");
	});

	test("renders optional positional", () => {
		const result = renderPositionals([{ name: "version" }]);
		assert.strictEqual(result, "`<version>` (optional)");
	});

	test("renders multiple positionals comma-separated", () => {
		const result = renderPositionals([
			{ name: "package", required: true },
			{ name: "version" },
		]);
		assert.strictEqual(
			result,
			"`<package>` (required), `<version>` (optional)",
		);
	});
});

// ─── resourceDisplay() ──────────────────────────────────────────────────────

describe("resourceDisplay()", () => {
	test("shows alias with canonical in parens for known aliases", () => {
		const result = resourceDisplay("pi");
		assert.strictEqual(result, "pi (process-instance)");
	});

	test("returns resource as-is when no alias exists", () => {
		const result = resourceDisplay("topology");
		assert.strictEqual(result, "topology");
	});
});

// ─── uniqueAliases() ────────────────────────────────────────────────────────

describe("uniqueAliases()", () => {
	test("returns sorted array", () => {
		const result = uniqueAliases();
		const canonicals = result.map((r) => r.canonical);
		const sorted = [...canonicals].sort();
		assert.deepStrictEqual(canonicals, sorted);
	});

	test("does not include long hyphenated aliases", () => {
		const result = uniqueAliases();
		for (const { alias } of result) {
			assert.ok(
				!alias.includes("-"),
				`Alias "${alias}" should not include hyphens (long form)`,
			);
		}
	});

	test("includes expected short aliases", () => {
		const result = uniqueAliases();
		const aliasNames = result.map((r) => r.alias);
		assert.ok(aliasNames.includes("pi"), "Should include pi alias");
		assert.ok(aliasNames.includes("pd"), "Should include pd alias");
		assert.ok(aliasNames.includes("ut"), "Should include ut alias");
		assert.ok(aliasNames.includes("inc"), "Should include inc alias");
	});
});

// ─── README markers exist ───────────────────────────────────────────────────

describe("README.md markers", () => {
	const readme = readFileSync(README_PATH, "utf-8");

	test("contains start marker", () => {
		assert.ok(
			readme.includes(START_MARKER),
			`README.md is missing ${START_MARKER}`,
		);
	});

	test("contains end marker", () => {
		assert.ok(
			readme.includes(END_MARKER),
			`README.md is missing ${END_MARKER}`,
		);
	});

	test("start marker appears before end marker", () => {
		const startIdx = readme.indexOf(START_MARKER);
		const endIdx = readme.indexOf(END_MARKER);
		assert.ok(startIdx < endIdx, "Start marker must appear before end marker");
	});

	test("contains verb-resource-list start marker", () => {
		assert.ok(
			readme.includes(VRL_START_MARKER),
			`README.md is missing ${VRL_START_MARKER}`,
		);
	});

	test("contains verb-resource-list end marker", () => {
		assert.ok(
			readme.includes(VRL_END_MARKER),
			`README.md is missing ${VRL_END_MARKER}`,
		);
	});

	test("verb-resource-list start marker appears before end marker", () => {
		const startIdx = readme.indexOf(VRL_START_MARKER);
		const endIdx = readme.indexOf(VRL_END_MARKER);
		assert.ok(
			startIdx < endIdx,
			"VRL start marker must appear before end marker",
		);
	});
});

// ─── README is in sync (same assertion as --check mode) ──────────────────────

describe("README.md sync check", () => {
	test("generated content matches what is in README", () => {
		const readme = readFileSync(README_PATH, "utf-8");
		const startIdx = readme.indexOf(START_MARKER);
		const endIdx = readme.indexOf(END_MARKER);

		const generated = generate();
		const before = readme.slice(0, startIdx + START_MARKER.length);
		const after = readme.slice(endIdx);
		const expected = `${before}\n\n${generated}\n\n${after}`;

		assert.strictEqual(
			readme,
			expected,
			"README.md command reference is out of sync. Run: npm run sync:readme",
		);
	});

	test("verb-resource-list content matches what is in README", () => {
		const readme = readFileSync(README_PATH, "utf-8");
		const startIdx = readme.indexOf(VRL_START_MARKER);
		const endIdx = readme.indexOf(VRL_END_MARKER);
		assert.ok(
			startIdx !== -1 && endIdx !== -1,
			"README.md is missing verb-resource-list markers",
		);

		const generated = generateVerbResourceList();
		const before = readme.slice(0, startIdx + VRL_START_MARKER.length);
		const after = readme.slice(endIdx);
		const expected = `${before}\n${generated}\n${after}`;

		assert.strictEqual(
			readme,
			expected,
			"README.md verb-resource list is out of sync. Run: npm run sync:readme",
		);
	});
});

// ─── No verb in the registry is missing from the generated output ────────────

describe("generateCommandContent(3) completeness guard", () => {
	const output = generateCommandContent(3).join("\n");
	const verbHeadings = [...output.matchAll(/^#### `(\S+)`$/gm)].map(
		(m) => m[1],
	);

	test("number of verb headings matches registry size", () => {
		const registrySize = Object.keys(REGISTRY).length;
		assert.strictEqual(
			verbHeadings.length,
			registrySize,
			`Generated ${verbHeadings.length} verb headings but registry has ${registrySize} verbs`,
		);
	});

	test("every registry verb has a matching heading", () => {
		for (const verb of Object.keys(REGISTRY)) {
			assert.ok(
				verbHeadings.includes(verb),
				`Verb "${verb}" is in the registry but missing from generated output`,
			);
		}
	});

	test("no extra headings beyond registry verbs", () => {
		const registryVerbs = new Set(Object.keys(REGISTRY));
		for (const heading of verbHeadings) {
			assert.ok(
				heading !== undefined && registryVerbs.has(heading),
				`Generated heading "${heading}" does not correspond to any registry verb`,
			);
		}
	});
});

// ─── generateCommandContent() ────────────────────────────────────────────────

describe("generateCommandContent() heading levels", () => {
	test("headingBase=3 produces ### top sections and #### verbs", () => {
		const content = generateCommandContent(3).join("\n");
		assert.ok(content.includes("### Global Flags"));
		assert.ok(content.includes("### Commands"));
		for (const verb of Object.keys(REGISTRY)) {
			assert.ok(
				content.includes(`#### \`${verb}\``),
				`Missing #### heading for verb "${verb}" at headingBase=3`,
			);
		}
	});

	test("headingBase=2 produces ## top sections and ### verbs", () => {
		const content = generateCommandContent(2).join("\n");
		assert.ok(content.includes("## Global Flags"));
		assert.ok(content.includes("## Commands"));
		for (const verb of Object.keys(REGISTRY)) {
			assert.ok(
				content.includes(`### \`${verb}\``),
				`Missing ### heading for verb "${verb}" at headingBase=2`,
			);
		}
	});

	test("content is identical regardless of heading level", () => {
		const base2 = generateCommandContent(2).join("\n");
		const base3 = generateCommandContent(3).join("\n");
		// Strip heading markers and compare — content should be the same
		const stripHeadings = (s: string) => s.replace(/^#{2,5}\s/gm, "");
		assert.strictEqual(stripHeadings(base2), stripHeadings(base3));
	});
});

// ─── generateDocs() output structure ─────────────────────────────────────────

describe("generateDocs() output structure", () => {
	const output = generateDocs();

	test("starts with YAML frontmatter", () => {
		assert.ok(output.startsWith("---\n"));
		assert.ok(output.includes("id: command-reference"));
		assert.ok(output.includes('title: "Command reference"'));
		assert.ok(output.includes('sidebar_label: "Command reference"'));
		assert.ok(output.includes("description:"));
	});

	test("contains DOCS_FRONTMATTER verbatim", () => {
		assert.ok(output.includes(DOCS_FRONTMATTER));
	});

	test("contains DOCS_PREAMBLE verbatim", () => {
		assert.ok(output.includes(DOCS_PREAMBLE));
	});

	test("uses ## for top-level sections (not ###)", () => {
		assert.ok(output.includes("## Global Flags"));
		assert.ok(output.includes("## Commands"));
		// Must NOT have ### Global Flags (that's the README level)
		assert.ok(!output.includes("### Global Flags"));
	});

	test("uses ### for verb headings (not ####)", () => {
		const firstVerb = Object.keys(REGISTRY)[0];
		assert.ok(firstVerb);
		assert.ok(output.includes(`### \`${firstVerb}\``));
		assert.ok(!output.includes(`#### \`${firstVerb}\``));
	});

	test("does not contain the README-level ## Command Reference heading", () => {
		assert.ok(!output.includes("## Command Reference"));
	});

	test("ends with a trailing newline", () => {
		assert.ok(output.endsWith("\n"));
	});

	test("includes all registry verbs", () => {
		for (const verb of Object.keys(REGISTRY)) {
			assert.ok(
				output.includes(`### \`${verb}\``),
				`Missing verb "${verb}" in docs output`,
			);
		}
	});

	test("does not contain README markers", () => {
		assert.ok(!output.includes(START_MARKER));
		assert.ok(!output.includes(END_MARKER));
	});
});

// ─── Docs use the short c8 alias ─────────────────────────────────────────────

describe("docsCommand", () => {
	test("rewrites a leading c8ctl to c8", () => {
		assert.strictEqual(docsCommand("c8ctl list pi"), "c8 list pi");
	});

	test("leaves a bare c8ctl command name as c8", () => {
		assert.strictEqual(docsCommand("c8ctl"), "c8");
	});

	test("leaves c8ctl in package names and later arguments unchanged", () => {
		assert.strictEqual(
			docsCommand("c8ctl load plugin c8ctl-plugin-foo"),
			"c8 load plugin c8ctl-plugin-foo",
		);
		assert.strictEqual(
			docsCommand("c8ctl-plugin-foo run"),
			"c8ctl-plugin-foo run",
		);
	});
});

describe("generateCommandContent uses the c8 alias in docs", () => {
	const output = generateCommandContent(2).join("\n");

	test("usage lines start with c8", () => {
		assert.ok(!output.includes("**Usage:** `c8ctl "));
		assert.ok(output.includes("**Usage:** `c8 "));
	});

	test("example lines start with c8", () => {
		assert.ok(!/^c8ctl /m.test(output));
		assert.ok(/^c8 list pi /m.test(output));
	});
});
