/**
 * Unit tests for the acceptance-scenario format and runner (#1211):
 * parsing, matchers, placeholders, coverage mapping, the checklist, and
 * the failure report of a deliberately broken expectation.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	dispatchKeysByFile,
	selectScenarios,
} from "../../scripts/select-scenarios.ts";
import { coverageOfCommand } from "../utils/scenario-coverage.ts";
import {
	globToRegExp,
	matches,
	parseCommand,
	parseScenario,
	prepareScenario,
	ROOT,
	renderChecklist,
	runStep,
	ScenarioSyntaxError,
	substitute,
} from "../utils/scenarios.ts";

const SAMPLE = `---
cluster: true
fixtures: simple.bpmn
env: FOO=bar
profile: staging http://staging:8080/v2
use-profile: staging
tenant: t1
---

# Sample

What it is.

## Group A

### Run it

\`\`\`sh
c8 run simple.bpmn
\`\`\`

exit: 0
capture: key = regex:Key: (\\d+)
retry: 5s

\`\`\`expect contains
created
\`\`\`

### Get it

\`\`\`sh
c8 get pi {{key}} --json
\`\`\`

\`\`\`expect json stderr
{"a": 1}
\`\`\`

### manual: Look at it

\`\`\`sh
c8 open operate
\`\`\`

A browser opens.
`;

describe("scenario parsing", () => {
	test("parses setup, steps, directives and manual steps", () => {
		const s = parseScenario("x.md", SAMPLE);
		assert.strictEqual(s.title, "Sample");
		assert.strictEqual(s.cluster, true);
		assert.deepStrictEqual(s.fixtures, ["simple.bpmn"]);
		assert.deepStrictEqual(s.env, { FOO: "bar" });
		assert.deepStrictEqual(s.profiles, [
			{ name: "staging", baseUrl: "http://staging:8080/v2" },
		]);
		assert.strictEqual(s.useProfile, "staging");
		assert.strictEqual(s.tenant, "t1");
		assert.strictEqual(s.steps.length, 3);
		const [run, get, look] = s.steps;
		assert.strictEqual(run.command, "c8 run simple.bpmn");
		assert.strictEqual(run.group, "Group A");
		assert.strictEqual(run.line, 16);
		assert.strictEqual(run.retrySeconds, 5);
		assert.deepStrictEqual(
			run.captures.map((c) => [c.name, c.source, c.expr]),
			[["key", "regex", "Key: (\\d+)"]],
		);
		assert.deepStrictEqual(
			get.expectations.map((e) => [e.kind, e.stream, e.text]),
			[["json", "stderr", '{"a": 1}']],
		);
		assert.strictEqual(look.manual, true);
		assert.strictEqual(look.command, "c8 open operate");
		assert.strictEqual(look.prose, "A browser opens.");
	});

	test("a step without a command is a syntax error with its line", () => {
		assert.throws(
			() => parseScenario("y.md", "# T\n\n### Nothing\n\ntext\n"),
			(e: unknown) =>
				e instanceof ScenarioSyntaxError && e.message.startsWith("y.md:3:"),
		);
	});

	test("unknown setup keys and expect options are rejected", () => {
		assert.throws(
			() => parseScenario("z.md", "---\nfoo: 1\n---\n"),
			/unknown setup key: foo/,
		);
		assert.throws(
			() =>
				parseScenario(
					"z.md",
					"### S\n```sh\nc8 help\n```\n```expect fuzzy\nx\n```\n",
				),
			/unknown expect option: fuzzy/,
		);
	});
});

describe("scenario commands and matching", () => {
	test("parseCommand splits env assignments and quotes", () => {
		assert.deepStrictEqual(
			parseCommand(`A=1 c8 run "my file.bpmn" --variables '{"a": 1}'`),
			{
				env: { A: "1" },
				args: ["run", "my file.bpmn", "--variables", '{"a": 1}'],
			},
		);
		assert.throws(() => parseCommand("ls -la"), /starts with c8/);
	});

	test('inside double quotes only $ ` " \\ and newline are escapable', () => {
		assert.deepStrictEqual(
			parseCommand(
				String.raw`c8 deploy "C:\fixtures\simple.bpmn" "a\"b" "\$x\\y"`,
			).args,
			["deploy", String.raw`C:\fixtures\simple.bpmn`, 'a"b', String.raw`$x\y`],
		);
	});

	test("placeholders substitute and report a missing capture", () => {
		assert.strictEqual(
			substitute("get {{k}} {{*}}", { k: "42" }, "f:1"),
			"get 42 {{*}}",
		);
		assert.throws(
			() => substitute("{{nope}}", {}, "f:9"),
			/f:9: placeholder \{\{nope\}\}/,
		);
	});

	test("exact, contains, not-contains and wildcards", () => {
		const exp = (kind: "exact" | "contains", negate = false) => ({
			kind,
			stream: "stdout" as const,
			negate,
			text: "",
			line: 1,
		});
		assert.ok(matches(exp("exact"), "a\nb", "a  \nb\n"));
		assert.ok(!matches(exp("exact"), "a", "a b"));
		assert.ok(matches(exp("contains"), "Key: {{*}}]", "x Key: 12] y"));
		assert.ok(matches(exp("contains", true), "boom", "fine"));
	});

	test("json subset matches nested objects, arrays and wildcards", () => {
		const exp = {
			kind: "json" as const,
			stream: "stdout" as const,
			negate: false,
			text: "",
			line: 1,
		};
		const actual = JSON.stringify({
			a: { b: 1, c: 2 },
			items: [{ id: "x" }, { id: "y" }],
			k: "123",
		});
		assert.ok(
			matches(
				exp,
				'{"a": {"b": 1}, "items": [{"id": "y"}], "k": "{{*}}"}',
				actual,
			),
		);
		assert.ok(!matches(exp, '{"a": {"b": 2}}', actual));
		assert.ok(matches(exp, '{"x": 1}', `{"s": 0}\n{"x": 1, "y": 2}`));
		// Text output is not JSON, even with a JSON-looking line in it.
		assert.ok(!matches(exp, '{"x": 1}', `status line\n{"x": 1, "y": 2}`));
		assert.ok(!matches(exp, '"open"', 'Usage: "open"'));
		assert.ok(!matches(exp, "{}", ""));
	});

	test("globs", () => {
		assert.ok(
			globToRegExp("tests/scenarios/**/*.md").test(
				"tests/scenarios/open/open.md",
			),
		);
		assert.ok(
			!globToRegExp("tests/scenarios/*.md").test(
				"tests/scenarios/open/open.md",
			),
		);
	});
});

describe("scenario coverage mapping", () => {
	test("maps verbs, aliases and flags to coverage entries", () => {
		assert.deepStrictEqual(coverageOfCommand("c8 open operate --dry-run"), [
			"open:operate",
		]);
		const entries = coverageOfCommand("c8 list pi --state ACTIVE --json");
		assert.ok(entries.includes("list:process-instance"));
		assert.ok(entries.includes("list:process-instance --state"));
		assert.ok(
			!entries.some((e) => e.endsWith("--json")),
			"global flags are not counted",
		);
		assert.deepStrictEqual(
			coverageOfCommand("c8 cluster-api process-instance search"),
			[],
		);
	});

	test("global flags and their values before the verb are skipped", () => {
		const entries = coverageOfCommand(
			"c8 --profile staging list pi --state ACTIVE",
		);
		assert.ok(entries.includes("list:process-instance"));
		assert.ok(entries.includes("list:process-instance --state"));
		assert.ok(
			coverageOfCommand("c8 --json get pi 1").includes("get:process-instance"),
		);
	});

	test("verb-level flags count for resources with their own bucket", () => {
		assert.ok(
			coverageOfCommand("c8 list pi --limit 5").includes(
				"list:process-instance --limit",
			),
		);
	});
});

describe("scenario checklist", () => {
	test("lists automated and manual steps", () => {
		const md = renderChecklist([parseScenario("tests/scenarios/x.md", SAMPLE)]);
		assert.match(md, /## Sample/);
		assert.match(
			md,
			/- \[ \] Run it: `c8 run simple.bpmn` — prints `created`; exits 0/,
		);
		assert.match(
			md,
			/- \[ \] \(manual\) Look at it\. Run `c8 open operate`\. A browser opens\./,
		);
	});
});

describe("scenario runner", () => {
	test("a broken expectation fails with the command, expected and actual output, and the file and line", async () => {
		const scenario = parseScenario(
			"tests/scenarios/broken.md",
			"# Broken\n\n### Help shows a word it never prints\n\n```sh\nc8 help open\n```\n\n```expect contains\nthis text is not in the help\n```\n",
		);
		const ctx = prepareScenario(scenario, undefined);
		const outcome = await runStep(ctx, scenario.steps[0]);
		assert.strictEqual(outcome.ok, false);
		assert.match(
			outcome.report,
			/Scenario step failed: tests\/scenarios\/broken\.md:3 — Help shows a word/,
		);
		assert.match(
			outcome.report,
			/command \(tests\/scenarios\/broken\.md:6\): c8 help open/,
		);
		assert.match(
			outcome.report,
			/expected \(contains, stdout\) at tests\/scenarios\/broken\.md:10:\n {4}this text is not in the help/,
		);
		assert.match(outcome.report, /actual stdout:\n[\s\S]*c8ctl open/);
	});

	test("scenarios are isolated from the developer environment", () => {
		const saved = { ...process.env };
		Object.assign(process.env, {
			CAMUNDA_CLIENT_SECRET: "real-secret",
			ZEEBE_ADDRESS: "real:26500",
			HTTPS_PROXY: "http://proxy:3128",
			http_proxy: "http://proxy:3128",
			C8CTL_PROFILE: "prod",
			CAMUNDA_USERNAME: "real-user",
			CAMUNDA_PASSWORD: "real-password",
			CAMUNDA_BASE_URL: "http://localhost:8080/v2",
			CLAUDE_CONFIG_DIR: "/real/claude",
			COPILOT_HOME: "/real/copilot",
		});
		try {
			const scenario = parseScenario(
				"tests/scenarios/i.md",
				"---\nprofile: p\n---\n### I\n```sh\nc8 help\n```\n",
			);
			const ctx = prepareScenario(scenario, undefined);
			for (const key of [
				"CAMUNDA_CLIENT_SECRET",
				"ZEEBE_ADDRESS",
				"HTTPS_PROXY",
				"http_proxy",
				"C8CTL_PROFILE",
				"CAMUNDA_USERNAME",
				"CAMUNDA_PASSWORD",
				"CLAUDE_CONFIG_DIR",
				"COPILOT_HOME",
			]) {
				assert.ok(Object.hasOwn(ctx.env, key), key);
				assert.strictEqual(ctx.env[key], undefined, key);
			}
			assert.strictEqual(ctx.env.CAMUNDA_BASE_URL, "http://test-cluster/v2");
			assert.ok(ctx.env.HOME && ctx.env.HOME !== saved.HOME);
			assert.ok(ctx.env.XDG_CONFIG_HOME?.startsWith(ctx.env.HOME));
			assert.ok(ctx.env.C8CTL_DATA_DIR);
			const profiles = readFileSync(
				join(ctx.env.C8CTL_DATA_DIR, "profiles.json"),
				"utf8",
			);
			assert.ok(
				!profiles.includes("real-"),
				"no credentials without a cluster",
			);
		} finally {
			for (const key of Object.keys(process.env)) {
				if (!(key in saved)) delete process.env[key];
			}
			Object.assign(process.env, saved);
		}
	});

	test("the cluster URL is injected only into cluster scenarios", () => {
		const cluster = { baseUrl: "http://localhost:8080/v2" };
		const local = parseScenario(
			"tests/scenarios/l.md",
			"### L\n```sh\nc8 help\n```\n",
		);
		assert.strictEqual(
			prepareScenario(local, cluster).env.CAMUNDA_BASE_URL,
			"http://test-cluster/v2",
		);
		const remote = parseScenario(
			"tests/scenarios/r.md",
			"---\ncluster: true\n---\n### R\n```sh\nc8 help\n```\n",
		);
		assert.strictEqual(
			prepareScenario(remote, cluster).env.CAMUNDA_BASE_URL,
			cluster.baseUrl,
		);
	});

	test("cluster scenarios without a profile get the cluster credentials", () => {
		const saved = { ...process.env };
		Object.assign(process.env, {
			CAMUNDA_USERNAME: "demo",
			CAMUNDA_PASSWORD: "demo-pw",
		});
		try {
			const cluster = { baseUrl: "http://localhost:8080/v2" };
			const remote = parseScenario(
				"tests/scenarios/r.md",
				"---\ncluster: true\n---\n### R\n```sh\nc8 help\n```\n",
			);
			const env = prepareScenario(remote, cluster).env;
			assert.strictEqual(env.CAMUNDA_USERNAME, "demo");
			assert.strictEqual(env.CAMUNDA_PASSWORD, "demo-pw");
			const local = parseScenario(
				"tests/scenarios/l.md",
				"### L\n```sh\nc8 help\n```\n",
			);
			assert.strictEqual(
				prepareScenario(local, cluster).env.CAMUNDA_PASSWORD,
				undefined,
			);
		} finally {
			for (const key of Object.keys(process.env)) {
				if (!(key in saved)) delete process.env[key];
			}
			Object.assign(process.env, saved);
		}
	});

	test("a passing step captures values for later steps", async () => {
		const scenario = parseScenario(
			"tests/scenarios/ok.md",
			"### Help\n\n```sh\nc8 help open\n```\n\ncapture: usage = regex:Usage: (c8ctl open)\n\n### Uses capture\n\n```sh\nc8 help open\n```\n\n```expect contains\n{{usage}} <app>\n```\n",
		);
		const ctx = prepareScenario(scenario, undefined);
		assert.ok((await runStep(ctx, scenario.steps[0])).ok);
		assert.strictEqual(ctx.vars.usage, "c8ctl open");
		const second = await runStep(ctx, scenario.steps[1]);
		assert.ok(second.ok, second.report);
	});
});

describe("scenario selection for a pull request", () => {
	const dispatch = dispatchKeysByFile(
		readFileSync(join(ROOT, "src", "command-dispatch.ts"), "utf8"),
	);
	const scenarios = [
		parseScenario(
			"tests/scenarios/open/open.md",
			"### O\n```sh\nc8 open operate --dry-run\n```\n",
		),
		parseScenario(
			"tests/scenarios/pi/get.md",
			"### G\n```sh\nc8 get pi 1\n```\n",
		),
		parseScenario(
			"tests/scenarios/feel/f.md",
			"### F\n```sh\nc8 feel evaluate 1\n```\n",
		),
		parseScenario(
			"tests/scenarios/feel/g.md",
			"### G\n```sh\nc8 --json feel evaluate 1\n```\n",
		),
		parseScenario(
			"tests/scenarios/pi/list.md",
			"### L\n```sh\nc8 --profile staging list pi\n```\n",
		),
	];
	const pick = (...changed: string[]) =>
		selectScenarios(changed, scenarios, dispatch);

	test("a fixture change runs the scenarios that use the fixture", () => {
		const withFixture = parseScenario(
			"tests/scenarios/pi/deploy.md",
			"---\nfixtures: simple.bpmn\n---\n### D\n```sh\nc8 deploy simple.bpmn\n```\n",
		);
		assert.deepStrictEqual(
			selectScenarios(
				["tests/fixtures/simple.bpmn"],
				[...scenarios, withFixture],
				dispatch,
			),
			{ all: false, files: ["tests/scenarios/pi/deploy.md"] },
		);
	});

	test("maps a command file to the scenarios of its commands", () => {
		assert.deepStrictEqual(pick("src/commands/open.ts"), {
			all: false,
			files: ["tests/scenarios/open/open.md"],
		});
		assert.deepStrictEqual(pick("src/commands/process-instances.ts"), {
			all: false,
			files: ["tests/scenarios/pi/get.md", "tests/scenarios/pi/list.md"],
		});
	});

	test("runs changed scenarios and plugin scenarios", () => {
		assert.deepStrictEqual(
			pick("tests/scenarios/pi/get.md", "default-plugins/feel/index.ts"),
			{
				all: false,
				files: [
					"tests/scenarios/feel/f.md",
					"tests/scenarios/feel/g.md",
					"tests/scenarios/pi/get.md",
				],
			},
		);
		assert.deepStrictEqual(pick("README.md"), { all: false, files: [] });
	});

	test("runs everything when the mapping is unclear", () => {
		assert.deepStrictEqual(pick("src/commands/helpers/deploy-helpers.ts"), {
			all: true,
		});
		assert.deepStrictEqual(pick("src/core/config.ts"), { all: true });
		assert.deepStrictEqual(pick("tests/utils/scenarios.ts"), { all: true });
	});
});
