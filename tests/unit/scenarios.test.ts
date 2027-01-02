/**
 * Unit tests for the acceptance-scenario format and runner (#1211):
 * parsing, matchers, placeholders, coverage mapping, the checklist, and
 * the failure report of a deliberately broken expectation.
 */

import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { scenarioRunnerArgs } from "../../scripts/run-scenarios.ts";
import {
	commandSources,
	dispatchKeysByFile,
	selectScenarios,
	withHelperKeys,
} from "../../scripts/select-scenarios.ts";
import { c8WithOptions } from "../utils/cli.ts";
import {
	coverageBase,
	coverageOfCommand,
	requiredCoverage,
} from "../utils/scenario-coverage.ts";
import {
	allScenarioFiles,
	CREDENTIAL_ENV,
	camundaVersionSkip,
	globToRegExp,
	matches,
	parseCommand,
	parseScenario,
	prepareScenario,
	profileCredentials,
	ROOT,
	renderChecklist,
	retryWithin,
	runStep,
	ScenarioSyntaxError,
	selectScenarioFiles,
	stepEnv,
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

	test("login: needs a user and a profile of the setup", () => {
		const parse = (login: string) =>
			parseScenario(
				"l.md",
				`---\nprofile: p https://a.example.com/v2\nlogin: ${login}\n---\n# L\n\n### S\n\`\`\`sh\nc8 help\n\`\`\`\n`,
			);
		assert.deepStrictEqual(parse("p demo").logins, [
			{ profile: "p", user: "demo" },
		]);
		for (const bad of ["p", "other demo", "p demo extra"]) {
			assert.throws(() => parse(bad), /l\.md:3: login entry must be/);
		}
	});

	test("camunda: sets the oldest Camunda version a scenario runs on", () => {
		const body = "# V\n\n### S\n```sh\nc8 help\n```\n";
		const s = parseScenario("v.md", `---\ncamunda: 8.9\n---\n${body}`);
		assert.strictEqual(s.camunda, "8.9");
		assert.strictEqual(parseScenario("v.md", body).camunda, undefined);
		assert.throws(
			() => parseScenario("v.md", "---\ncamunda: latest\n---\n"),
			/camunda must be a minor version/,
		);
		assert.match(
			camundaVersionSkip("8.9", "8.8") ?? "",
			/needs Camunda 8\.9\+ \(CAMUNDA_VERSION=8\.8\)/,
		);
		assert.strictEqual(camundaVersionSkip("8.9", "8.9"), undefined);
		assert.strictEqual(camundaVersionSkip("8.9", "8.10"), undefined);
		assert.strictEqual(
			camundaVersionSkip("8.10", "8.9.3"),
			"needs Camunda 8.10+ (CAMUNDA_VERSION=8.9.3)",
		);
		assert.strictEqual(camundaVersionSkip("8.9", undefined), undefined);
		assert.strictEqual(camundaVersionSkip(undefined, "8.8"), undefined);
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

	test("json-length matches an array of exactly N items", () => {
		const exp = {
			kind: "json-length" as const,
			stream: "stdout" as const,
			negate: false,
			text: "",
			line: 1,
		};
		assert.ok(matches(exp, "1", '[{"k": 1}]'));
		assert.ok(matches(exp, " 0\n", "[]"));
		assert.ok(!matches(exp, "1", '[{"k": 1}, {"k": 2}]'));
		assert.ok(!matches(exp, "1", "[]"));
		// Not an array, or not JSON at all.
		assert.ok(!matches(exp, "1", '{"k": 1}'));
		assert.ok(!matches(exp, "1", "1 item"));
		assert.ok(!matches(exp, "0", ""));
		// JSON lines: the last value is used.
		assert.ok(matches(exp, "2", "[1]\n[1, 2]"));
		assert.throws(() => matches(exp, "one", "[1]"), /non-negative integer/);
	});

	test("an expect json-length block must hold one integer", () => {
		const ok = parseScenario(
			"l.md",
			"# T\n\n### L\n\n```sh\nc8 list users --json\n```\n\n```expect json-length\n1\n```\n",
		);
		assert.deepStrictEqual(
			ok.steps[0].expectations.map((e) => [e.kind, e.stream, e.text]),
			[["json-length", "stdout", "1"]],
		);
		for (const bad of ["x", "-1", "1.5", "", "1 2"]) {
			assert.throws(
				() =>
					parseScenario(
						"l.md",
						`# T\n\n### L\n\n\`\`\`sh\nc8 list users --json\n\`\`\`\n\n\`\`\`expect json-length\n${bad}\n\`\`\`\n`,
					),
				(e: unknown) =>
					e instanceof ScenarioSyntaxError && e.message.startsWith("l.md:9:"),
				`json-length body ${JSON.stringify(bad)}`,
			);
		}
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
		// The output type must match exactly.
		assert.ok(!matches(exp, '{"n": "1"}', '{"n": 1}'));
		assert.ok(!matches(exp, '{"b": "true"}', '{"b": true}'));
		assert.ok(!matches(exp, '{"k": "{{*}}"}', '{"k": 12}'));
		assert.ok(matches(exp, '{"k": "{{*}}"}', '{"k": "12"}'));
		assert.ok(!matches(exp, '{"n": 1}', '{"n": "1"}'));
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
		// `**/` spans whole directory segments, never part of a file name.
		const deep = globToRegExp("tests/scenarios/**/get.md");
		assert.ok(deep.test("tests/scenarios/get.md"));
		assert.ok(deep.test("tests/scenarios/a/b/get.md"));
		assert.ok(!deep.test("tests/scenarios/process-instance/deploy-run-get.md"));
		assert.ok(!globToRegExp("tests/**/x.md").test("tests/ax.md"));
		assert.throws(
			() => selectScenarioFiles(["tests/scenarios/**/get.md"], ROOT),
			/No scenario matches/,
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

	test("keeps a manual step's expectations", () => {
		const md = renderChecklist([
			parseScenario(
				"tests/scenarios/m.md",
				"### manual: Check it\n\n```sh\nc8 help\n```\n\n```expect contains\nUsage\n```\n",
			),
		]);
		assert.match(
			md,
			/- \[ \] \(manual\) Check it\. Run `c8 help`\.\s+Expected: prints `Usage`\./,
		);
	});
});

describe("scenario file selection", () => {
	test("keeps value-taking runner options with their values", () => {
		assert.deepStrictEqual(
			scenarioRunnerArgs(
				["--test-reporter", "spec", "tests/scenarios/open/open.md"],
				ROOT,
			),
			{
				flags: ["--test-reporter", "spec"],
				files: ["tests/scenarios/open/open.md"],
			},
		);
		assert.throws(
			() => scenarioRunnerArgs(["--test-reporter"], ROOT),
			/Missing value/,
		);
	});

	test("selects exactly the named files, never a prefix or substring", () => {
		assert.deepStrictEqual(
			selectScenarioFiles(["tests/scenarios/open/open.md"], ROOT),
			["tests/scenarios/open/open.md"],
		);
		assert.deepStrictEqual(
			selectScenarioFiles(["tests/scenarios/open"], ROOT),
			["tests/scenarios/open/open.md"],
		);
		for (const partial of [
			"tests/scenarios/op",
			"tests/scenarios/open/op",
			"open.md",
			"tests/scenarios/process-inst",
		]) {
			assert.throws(
				() => selectScenarioFiles([partial], ROOT),
				/No scenario matches/,
			);
		}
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

	test("git-repo builds a local repository with one commit on the branch", () => {
		const scenario = parseScenario(
			"tests/scenarios/g.md",
			"---\ngit-repo: spec-repo stable/8.9 tests/fixtures/api-body.json:a/b/body.json\n---\n### G\n```sh\nc8 help\n```\n",
		);
		assert.deepStrictEqual(scenario.gitRepos, [
			{
				name: "spec-repo",
				branch: "stable/8.9",
				source: "tests/fixtures/api-body.json",
				path: "a/b/body.json",
			},
		]);
		const ctx = prepareScenario(scenario, undefined);
		const repo = join(ctx.cwd, "spec-repo");
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
		assert.strictEqual(git("rev-parse", "--abbrev-ref", "HEAD"), "stable/8.9");
		assert.strictEqual(git("ls-files"), "a/b/body.json");
		assert.strictEqual(git("status", "--porcelain"), "");
	});

	test("git-repo rejects a malformed entry or a path outside the repository", () => {
		for (const entry of [
			"spec-repo main",
			"spec-repo main ../etc:x",
			"spec-repo main assets:../x",
			"a/b main assets:x",
			"a\\b main assets:x",
			"spec-repo main ..\\etc:x",
			"spec-repo main assets:..\\..\\x",
			"spec-repo main assets:a\\..\\..\\x",
			"spec-repo main /etc:x",
			"spec-repo main assets:C:\\x",
			"spec-repo main assets:\\x",
			"spec-repo main .:x",
		]) {
			assert.throws(
				() =>
					parseScenario(
						"tests/scenarios/g.md",
						`---\ngit-repo: ${entry}\n---\n### G\n\`\`\`sh\nc8 help\n\`\`\`\n`,
					),
				/git-repo entry must be/,
				entry,
			);
		}
	});

	test("scenarios are isolated from the developer environment", () => {
		const saved = { ...process.env };
		Object.assign(process.env, {
			CAMUNDA_CLIENT_SECRET: "real-secret",
			ZEEBE_ADDRESS: "real:26500",
			HTTPS_PROXY: "http://proxy:3128",
			C8CTL_PROFILE: "prod",
			CAMUNDA_USERNAME: "real-user",
			CAMUNDA_PASSWORD: "real-password",
			CAMUNDA_BASE_URL: "http://localhost:8080/v2",
			CLAUDE_CONFIG_DIR: "/real/claude",
			SOME_TOKEN: "real-token",
		});
		try {
			const scenario = parseScenario(
				"tests/scenarios/i.md",
				"---\nprofile: p\n---\n### I\n```sh\nc8 help\n```\n",
			);
			const ctx = prepareScenario(scenario, undefined);
			// Built from an empty base: only the runner's own variables.
			assert.deepStrictEqual(Object.keys(ctx.env).sort(), [
				"APPDATA",
				"C8CTL_DATA_DIR",
				"CAMUNDA_BASE_URL",
				"HOME",
				"LOCALAPPDATA",
				"USERPROFILE",
				"XDG_CACHE_HOME",
				"XDG_CONFIG_HOME",
				"XDG_DATA_HOME",
			]);
			assert.strictEqual(ctx.env.CAMUNDA_BASE_URL, "http://test-cluster/v2");
			assert.ok(ctx.env.HOME !== saved.HOME);
			assert.ok(ctx.env.XDG_CONFIG_HOME.startsWith(ctx.env.HOME));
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

	test("a parent CAMUNDA_CLIENT_SECRET is not visible to a scenario command", async () => {
		const saved = { ...process.env };
		Object.assign(process.env, {
			CAMUNDA_CLIENT_SECRET: "parent-secret",
			CAMUNDA_USERNAME: "parent-user",
		});
		try {
			// The scenario overrides the client id only; the parent's secret
			// must not fill in the rest.
			const scenario = parseScenario(
				"tests/scenarios/s.md",
				"---\nenv: CAMUNDA_CLIENT_ID=scenario-id\n---\n### S\n```sh\nc8 --version\n```\n",
			);
			const ctx = prepareScenario(scenario, undefined);
			assert.strictEqual(ctx.env.CAMUNDA_CLIENT_ID, "scenario-id");
			assert.ok(!Object.hasOwn(ctx.env, "CAMUNDA_CLIENT_SECRET"));
			// And the spawned child really does not see it.
			const preload = join(ctx.cwd, "dump-env.mjs");
			writeFileSync(
				preload,
				"process.stderr.write('ENV:' + JSON.stringify(process.env) + '\\n');",
			);
			const result = await c8WithOptions(
				{
					env: ctx.env,
					cwd: ctx.cwd,
					isolatedEnv: true,
					nodeArgs: ["--import", pathToFileURL(preload).href],
				},
				"--version",
			);
			const line = result.stderr.split("\n").find((l) => l.startsWith("ENV:"));
			assert.ok(line, result.stderr);
			const childEnv: Record<string, string> = JSON.parse(line.slice(4));
			assert.strictEqual(childEnv.CAMUNDA_CLIENT_ID, "scenario-id");
			assert.strictEqual(childEnv.CAMUNDA_CLIENT_SECRET, undefined);
			assert.strictEqual(childEnv.CAMUNDA_USERNAME, undefined);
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

	test("cluster credentials reach only cluster scenarios without their own", () => {
		const cluster = {
			baseUrl: "http://localhost:8080/v2",
			username: "demo",
			password: "demo-pw",
		};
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
		assert.ok(
			!Object.hasOwn(prepareScenario(local, cluster).env, "CAMUNDA_PASSWORD"),
		);
		// A scenario's own credentials replace the cluster's as a whole.
		const own = parseScenario(
			"tests/scenarios/o.md",
			"---\ncluster: true\nenv: CAMUNDA_USERNAME=other\n---\n### O\n```sh\nc8 help\n```\n",
		);
		const ownEnv = prepareScenario(own, cluster).env;
		assert.strictEqual(ownEnv.CAMUNDA_USERNAME, "other");
		assert.ok(!Object.hasOwn(ownEnv, "CAMUNDA_PASSWORD"));
	});

	test("basic-auth aliases and OAuth scope count as a scenario's own credentials", () => {
		const cluster = {
			baseUrl: "http://localhost:8080/v2",
			username: "demo",
			password: "demo-pw",
		};
		for (const name of [
			"CAMUNDA_BASIC_AUTH_USERNAME",
			"CAMUNDA_BASIC_AUTH_PASSWORD",
			"CAMUNDA_OAUTH_SCOPE",
		]) {
			assert.ok(CREDENTIAL_ENV.test(name), name);
			const s = parseScenario(
				"tests/scenarios/a.md",
				`---\ncluster: true\nenv: ${name}=x\n---\n### A\n\`\`\`sh\nc8 help\n\`\`\`\n`,
			);
			const env = prepareScenario(s, cluster).env;
			assert.ok(!Object.hasOwn(env, "CAMUNDA_USERNAME"), name);
			assert.ok(!Object.hasOwn(env, "CAMUNDA_PASSWORD"), name);
		}
	});

	test("a default-URL profile carries the scenario's own credentials", () => {
		const cluster = {
			baseUrl: "http://localhost:8080/v2",
			username: "demo",
			password: "demo-pw",
		};
		const profilesOf = (text: string) => {
			const ctx = prepareScenario(
				parseScenario("tests/scenarios/p.md", text),
				cluster,
			);
			return JSON.parse(
				readFileSync(join(ctx.env.C8CTL_DATA_DIR, "profiles.json"), "utf8"),
			).profiles[0];
		};
		const own = profilesOf(
			"---\ncluster: true\nprofile: p\nuse-profile: p\nenv: CAMUNDA_USERNAME=u\nenv: CAMUNDA_PASSWORD=pw\n---\n### P\n```sh\nc8 help\n```\n",
		);
		assert.strictEqual(own.username, "u");
		assert.strictEqual(own.password, "pw");
		const alias = profilesOf(
			"---\ncluster: true\nprofile: p\nenv: CAMUNDA_BASIC_AUTH_USERNAME=au\nenv: CAMUNDA_BASIC_AUTH_PASSWORD=apw\n---\n### P\n```sh\nc8 help\n```\n",
		);
		assert.strictEqual(alias.username, "au");
		assert.strictEqual(alias.password, "apw");
		const inherited = profilesOf(
			"---\ncluster: true\nprofile: p\n---\n### P\n```sh\nc8 help\n```\n",
		);
		assert.strictEqual(inherited.username, "demo");
		assert.strictEqual(inherited.password, "demo-pw");
	});

	test("a default-URL profile of an OAuth cluster scenario carries the OAuth settings", () => {
		const profilesOf = (text: string) => {
			const ctx = prepareScenario(parseScenario("tests/scenarios/p.md", text), {
				baseUrl: "http://localhost:8080/v2",
				username: "demo",
				password: "demo-pw",
			});
			return JSON.parse(
				readFileSync(join(ctx.env.C8CTL_DATA_DIR, "profiles.json"), "utf8"),
			).profiles;
		};
		const [oauth, remote] = profilesOf(
			[
				"---",
				"cluster: true",
				"profile: p",
				"profile: r http://other:8080/v2",
				"use-profile: p",
				"env: CAMUNDA_AUTH_STRATEGY=OAUTH",
				"env: CAMUNDA_CLIENT_ID=cid",
				"env: CAMUNDA_CLIENT_SECRET=csec",
				"env: CAMUNDA_OAUTH_URL=http://idp/token",
				"env: CAMUNDA_TOKEN_AUDIENCE=aud",
				"env: CAMUNDA_OAUTH_SCOPE=sc",
				"---",
				"### P",
				"```sh",
				"c8 help",
				"```",
				"",
			].join("\n"),
		);
		assert.deepStrictEqual(oauth, {
			name: "p",
			baseUrl: "http://localhost:8080/v2",
			authStrategy: "OAUTH",
			clientId: "cid",
			clientSecret: "csec",
			oAuthUrl: "http://idp/token",
			audience: "aud",
			scope: "sc",
		});
		// Never the cluster's demo credentials next to the scenario's own.
		assert.strictEqual(Object.hasOwn(oauth, "username"), false);
		// A profile with its own URL gets no credentials.
		assert.deepStrictEqual(remote, {
			name: "r",
			baseUrl: "http://other:8080/v2",
		});
	});

	test("invalid auth settings do not block scenarios without inheriting profiles", () => {
		for (const profileLines of [[], ["profile: r http://other:8080/v2"]]) {
			const text = [
				"---",
				...profileLines,
				"env: CAMUNDA_AUTH_STRATEGY=invalid",
				"---",
				"### P",
				"```sh",
				"c8 help",
				"```",
				"",
			].join("\n");
			assert.doesNotThrow(() =>
				prepareScenario(parseScenario("tests/scenarios/p.md", text), undefined),
			);
		}
	});

	test("profile credentials come from the given env only", () => {
		const saved = process.env.CAMUNDA_USERNAME;
		process.env.CAMUNDA_USERNAME = "parent";
		try {
			assert.deepStrictEqual(
				profileCredentials({
					CAMUNDA_BASE_URL: "http://x/v2",
					CAMUNDA_DEFAULT_TENANT_ID: "t",
					CAMUNDA_BASIC_AUTH_PASSWORD: "apw",
				}),
				{ password: "apw" },
			);
			assert.deepStrictEqual(profileCredentials({}), {});
		} finally {
			if (saved === undefined) delete process.env.CAMUNDA_USERNAME;
			else process.env.CAMUNDA_USERNAME = saved;
		}
	});

	test("a retried step stays within its deadline, pauses included", async () => {
		let clock = 0;
		let calls = 0;
		const attempt = async () => {
			calls++;
			clock += 700; // each attempt takes 700 ms
			return false;
		};
		const now = () => clock;
		const first = await attempt();
		const sleep = async (ms: number) => {
			clock += ms; // advance the fake clock instead of sleeping
		};
		const last = await retryWithin(
			attempt,
			(r) => r,
			first,
			5000,
			0,
			1000,
			now,
			sleep,
		);
		assert.strictEqual(last, false);
		// 0.7 + (1 + 0.7) × 2 = 4.1 s; a third retry would start after 5.1 s.
		assert.strictEqual(calls, 3);
		assert.ok(clock <= 5000, `took ${clock} ms`);
	});

	test("a pause that resumes past the deadline starts no attempt", async () => {
		let clock = 0;
		let calls = 0;
		const attempt = async () => {
			calls++;
			return false;
		};
		const last = await retryWithin(
			attempt,
			(r) => r,
			false,
			5000,
			0,
			1000,
			() => clock,
			async () => {
				clock += 10_000; // the pause resumes late
			},
		);
		assert.strictEqual(last, false);
		assert.strictEqual(calls, 0);
	});

	test("the coverage guard needs its base ref in every CI run mode", () => {
		assert.deepStrictEqual(coverageBase({}), { ref: "main", required: false });
		assert.deepStrictEqual(coverageBase({ GITHUB_BASE_REF: "main" }), {
			ref: "main",
			required: true,
		});
		// Merge queue, schedule or automation run: no GITHUB_BASE_REF.
		assert.deepStrictEqual(coverageBase({ GITHUB_ACTIONS: "true" }), {
			ref: "main",
			required: true,
		});
		assert.deepStrictEqual(coverageBase({ CI: "1" }).required, true);
		assert.deepStrictEqual(coverageBase({ CI: "false" }).required, false);
		assert.deepStrictEqual(
			coverageBase({
				C8CTL_COVERAGE_BASE: "refs/heads/release",
				GITHUB_BASE_REF: "main",
			}),
			{ ref: "release", required: true },
		);
	});

	test("the completion query is a resourceless coverage scope", () => {
		assert.deepStrictEqual(coverageOfCommand("c8 complete --line 'c8 get'"), [
			"complete",
			"complete --line",
		]);
		assert.deepStrictEqual(coverageOfCommand("c8 complete --tokens get"), [
			"complete",
			"complete --tokens",
		]);
		assert.deepStrictEqual(
			coverageOfCommand("c8 complete job 1 --variables '{}' --line x"),
			["complete:job", "complete:job --variables"],
		);
		const required = requiredCoverage();
		assert.ok(required.includes("complete --line"));
		assert.ok(required.includes("complete --tokens"));
		assert.ok(!required.includes("complete:job --line"));
		assert.ok(!required.includes("complete:user-task --tokens"));
	});

	test("a passing step captures values for later steps", async () => {
		const scenario = parseScenario(
			"tests/scenarios/ok.md",
			"### Help\n\n```sh\nc8 help open\n```\n\ncapture: usage = regex:Usage: (c8ctl open)\n\n### Uses capture\n\n```sh\nc8 help open\n```\n\n```expect contains\n{{usage}} <resource>\n```\n",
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

	test("a change to a git-repo source runs the scenarios that build it", () => {
		const withRepo = parseScenario(
			"tests/scenarios/api/refresh.md",
			"---\ngit-repo: spec-repo main assets/c8/rest-api:spec\n---\n### R\n```sh\nc8 help\n```\n",
		);
		assert.deepStrictEqual(
			selectScenarios(
				["assets/c8/rest-api/jobs.yaml"],
				[...scenarios, withRepo],
				dispatch,
			),
			{ all: false, files: ["tests/scenarios/api/refresh.md"] },
		);
	});

	test("a git-repo source is matched in its normalized form", () => {
		for (const source of [
			"./assets/c8/rest-api",
			"assets/c8/rest-api/",
			"assets\\c8\\rest-api",
		]) {
			const withRepo = parseScenario(
				"tests/scenarios/api/refresh.md",
				`---\ngit-repo: spec-repo main ${source}:./spec/\n---\n### R\n\`\`\`sh\nc8 help\n\`\`\`\n`,
			);
			assert.deepStrictEqual(withRepo.gitRepos[0], {
				name: "spec-repo",
				branch: "main",
				source: "assets/c8/rest-api",
				path: "spec",
			});
			assert.deepStrictEqual(
				selectScenarios(["assets/c8/rest-api/jobs.yaml"], [withRepo], dispatch),
				{ all: false, files: ["tests/scenarios/api/refresh.md"] },
				source,
			);
		}
	});

	test("a git-repo source under a prefix-specific path still selects its consumers", () => {
		for (const source of [
			"tests/scenarios/api/cluster-api.md",
			"src/commands/open.ts",
			"default-plugins/feel",
		]) {
			const withRepo = parseScenario(
				"tests/scenarios/api/consumer.md",
				`---\ngit-repo: repo main ${source}:x\n---\n### R\n\`\`\`sh\nc8 help\n\`\`\`\n`,
			);
			const changed = source.startsWith("default-plugins/")
				? `${source}/index.ts`
				: source;
			const result = selectScenarios(
				[changed],
				[...scenarios, withRepo],
				dispatch,
			);
			assert.ok(
				result.all || result.files.includes("tests/scenarios/api/consumer.md"),
				source,
			);
			if (!source.startsWith("tests/")) continue;
			assert.deepStrictEqual(result, {
				all: false,
				files: ["tests/scenarios/api/consumer.md"],
			});
		}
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

	test("a changed file that selects no scenario runs everything", () => {
		const map = new Map(dispatch);
		map.set("src/commands/unmapped.ts", ["nothing:exercised"]);
		assert.deepStrictEqual(pick("src/commands/unmapped.ts"), { all: true });
		assert.deepStrictEqual(
			selectScenarios(["src/commands/unmapped.ts"], scenarios, map),
			{ all: true },
		);
		assert.deepStrictEqual(pick("default-plugins/no-scenario/index.ts"), {
			all: true,
		});
	});

	test("catalog-refresh.ts runs every scenario", () => {
		const withHelpers = withHelperKeys(dispatch, commandSources());
		// A refresh scenario matches, so only the explicit rule runs everything.
		const refresh = parseScenario(
			"tests/scenarios/api/refresh.md",
			"### R\n```sh\nc8 cluster-api refresh\n```\n",
		);
		assert.deepStrictEqual(
			selectScenarios(
				["src/commands/helpers/catalog-refresh.ts"],
				[...scenarios, refresh],
				withHelpers,
			),
			{ all: true },
		);
	});

	test("build-plugins.mjs runs every scenario", () => {
		assert.deepStrictEqual(pick("scripts/build-plugins.mjs"), { all: true });
	});

	test("api-command.ts runs every scenario", () => {
		// It also runs runtime extension verbs, routed outside COMMAND_DISPATCH.
		const withHelpers = withHelperKeys(dispatch, commandSources());
		const hub = parseScenario(
			"tests/scenarios/api/hub.md",
			"### H\n```sh\nc8 hub workspaces search --dry-run\n```\n",
		);
		assert.deepStrictEqual(
			selectScenarios(
				["src/commands/helpers/api-command.ts"],
				[...scenarios, hub],
				withHelpers,
			),
			{ all: true },
		);
		assert.deepStrictEqual(
			selectScenarios(
				["src/commands/hub.ts"],
				[...scenarios, hub],
				withHelpers,
			),
			{ all: false, files: ["tests/scenarios/api/hub.md"] },
		);
	});

	test("maps a helper imported only by handlers to their commands", () => {
		const withHelpers = withHelperKeys(dispatch, commandSources());
		const plugin = parseScenario(
			"tests/scenarios/plugins/list.md",
			"### P\n```sh\nc8 list plugins\n```\n",
		);
		assert.deepStrictEqual(
			selectScenarios(
				["src/commands/helpers/plugin-helpers.ts"],
				[...scenarios, plugin],
				withHelpers,
			),
			{ all: false, files: ["tests/scenarios/plugins/list.md"] },
		);
	});

	test("a helper imported by another helper still runs everything", () => {
		const sources = new Map([
			["src/commands/open.ts", 'import { a } from "./helpers/a.ts";'],
			["src/commands/helpers/b.ts", 'import { a } from "./a.ts";'],
			["src/commands/helpers/c.ts", ""],
		]);
		const map = withHelperKeys(dispatch, sources);
		assert.ok(!map.has("src/commands/helpers/a.ts"));
		assert.deepStrictEqual(
			selectScenarios(["src/commands/helpers/a.ts"], scenarios, map),
			{ all: true },
		);
		for (const other of [
			'import "./a.ts";',
			'const m = await import("./a.ts");',
			'export { a } from "./a.ts";',
		]) {
			const viaOther = withHelperKeys(
				dispatch,
				new Map([
					["src/commands/open.ts", 'import { a } from "./helpers/a.ts";'],
					["src/commands/helpers/b.ts", other],
				]),
			);
			assert.ok(!viaOther.has("src/commands/helpers/a.ts"), other);
		}
		const only = withHelperKeys(
			dispatch,
			new Map([
				["src/commands/open.ts", 'import { a } from "./helpers/a.ts";'],
			]),
		);
		assert.deepStrictEqual(only.get("src/commands/helpers/a.ts"), [
			...(dispatch.get("src/commands/open.ts") ?? []),
		]);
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

describe("select-scenarios.ts end to end", () => {
	// Runs the selector as CI does (changed paths on stdin, real dispatch map,
	// real scenarios), so a mapping regression cannot hide behind the unit
	// tests of its helpers.
	const select = (stdin: string, ...args: string[]) =>
		execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				join(ROOT, "scripts", "select-scenarios.ts"),
				...args,
			],
			{ cwd: ROOT, input: stdin, encoding: "utf8" },
		)
			.split("\n")
			.filter((l) => l !== "");

	test("a change to the plugin init command selects plugin-init.md, not the full suite", () => {
		const all = allScenarioFiles();
		const picked = select("src/commands/plugins/init.ts\n");
		assert.ok(picked.includes("tests/scenarios/plugins/plugin-init.md"));
		assert.ok(
			picked.length < all.length,
			`selected the full suite (${picked.length} of ${all.length})`,
		);
	});
});

describe("stepEnv", () => {
	const base = {
		HOME: "/h",
		CAMUNDA_USERNAME: "demo",
		CAMUNDA_PASSWORD: "demo",
	};
	test("inline credentials replace the scenario's and cluster's credentials", () => {
		assert.deepStrictEqual(stepEnv(base, { CAMUNDA_CLIENT_ID: "x" }), {
			HOME: "/h",
			CAMUNDA_CLIENT_ID: "x",
		});
	});
	test("inline non-credential env keeps the credentials", () => {
		assert.deepStrictEqual(stepEnv(base, { FOO: "1" }), { ...base, FOO: "1" });
	});
});
