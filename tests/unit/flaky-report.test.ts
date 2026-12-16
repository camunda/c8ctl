/**
 * Guards for the flaky-run report (#666): the workflow that files Test runs
 * which passed only on a re-run, the log parser behind it, and the integration
 * readiness step that must fail instead of carrying on against an unhealthy
 * broker.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import {
	failedJobNames,
	failedJobs,
	isFailedConclusion,
	issueTitle,
	newIssueBody,
	occurrenceBody,
	parseFailedJobs,
	parseFailingTests,
	parseFailuresByJob,
	relevantAttempts,
	TITLE_PREFIX,
	TRIAGE_LABELS,
} from "../../scripts/report-flaky-run.ts";

const WORKFLOWS = resolve(
	import.meta.dirname,
	"..",
	"..",
	".github",
	"workflows",
);

const LOG = [
	"Unit tests (Node 22, windows-latest, 6/6)\tRun unit tests\t2026-10-15T10:00:00.0000000Z \u001b[31m✖ ignored file change does not trigger deploy (512.3ms)\u001b[39m",
	"Unit tests (Node 22, windows-latest, 6/6)\tRun unit tests\t2026-10-15T10:00:00.0000000Z ✖ failing tests:",
	"Unit tests (Node 22, windows-latest, 6/6)\tRun unit tests\t2026-10-15T10:00:01.0000000Z ✖ ignored file change does not trigger deploy (512.3ms)",
	'Unit tests (Node 24, macos-latest, 2/6)\tRun unit tests\t2026-10-15T10:00:02.0000000Z not ok 4 - reports "running (untracked)"',
	"Unit tests (Node 24, macos-latest, 2/6)\tRun unit tests\t2026-10-15T10:00:02.0000000Z ok 5 - passes",
].join("\n");

describe("flaky-run report (#666)", () => {
	test("an attempt that timed out counts as failed", () => {
		assert.strictEqual(isFailedConclusion("failure"), true);
		assert.strictEqual(isFailedConclusion("timed_out"), true);
		assert.strictEqual(isFailedConclusion("success"), false);
		assert.strictEqual(isFailedConclusion("cancelled"), false);
		assert.strictEqual(isFailedConclusion(null), false);
	});

	test("parses failing tests from spec and TAP output, de-duplicated", () => {
		assert.deepStrictEqual(parseFailingTests(LOG), [
			"ignored file change does not trigger deploy",
			'reports "running (untracked)"',
		]);
	});

	test("qualifies tests by suite so equal leaf names stay distinct (spec)", () => {
		const J = "J\tRun unit tests\t2026-10-15T10:00:00.0000000Z ";
		const log = [
			`${J}▶ isWildcard`,
			`${J}  ✖ returns false for null or undefined (1ms)`,
			`${J}✖ isWildcard (2ms)`,
			`${J}▶ matches`,
			`${J}  ✖ returns false for null or undefined (1ms)`,
			`${J}✖ matches (2ms)`,
			`${J}✖ failing tests:`,
			`${J}✖ returns false for null or undefined (1ms)`,
		].join("\n");
		assert.deepStrictEqual(parseFailingTests(log), [
			"isWildcard > returns false for null or undefined",
			"isWildcard",
			"matches > returns false for null or undefined",
			"matches",
		]);
	});

	test("qualifies tests by suite (TAP)", () => {
		const J = "J\tRun\t2026-10-15T10:00:00.0000000Z ";
		const log = [
			`${J}# Subtest: a`,
			`${J}    # Subtest: same`,
			`${J}    not ok 1 - same`,
			`${J}not ok 1 - a`,
			`${J}# Subtest: b`,
			`${J}    # Subtest: same`,
			`${J}    not ok 1 - same`,
			`${J}not ok 2 - b`,
		].join("\n");
		assert.deepStrictEqual(parseFailingTests(log), [
			"a > same",
			"a",
			"b > same",
			"b",
		]);
	});

	test("associates each failure with only the jobs it failed in, falling back per job", () => {
		const log = [
			"Win\tRun\t2026-10-15T10:00:00.0000000Z ✖ only on windows (1ms)",
			"Mac\tRun\t2026-10-15T10:00:00.0000000Z ✖ only on mac (1ms)",
			"Integration\tWait for Camunda\t2026-10-15T10:00:00.0000000Z broker not ready",
		].join("\n");
		const byJob = parseFailuresByJob(log);
		assert.deepStrictEqual(
			[...byJob.entries()].map(([k, v]) => [k, [...v]]),
			[
				["only on windows", ["Win"]],
				["only on mac", ["Mac"]],
				["Integration", ["Integration"]],
			],
		);
		const failed = [
			{ attempt: 1, url: "u1", jobs: ["Win", "Mac", "Integration"] },
			{ attempt: 2, url: "u2", jobs: ["Mac"] },
		];
		assert.deepStrictEqual(
			relevantAttempts(failed, new Map([[1, new Set(["Win"])]])),
			[{ attempt: 1, url: "u1", jobs: ["Win"] }],
		);
	});

	test("reads failed job names from the attempt jobs API", () => {
		assert.deepStrictEqual(
			failedJobNames([
				{
					jobs: [
						{ name: "A", conclusion: "failure" },
						{ name: "B", conclusion: "success" },
					],
				},
				{ jobs: [{ name: "C", conclusion: "failure" }] },
			]),
			["A", "C"],
		);
		assert.deepStrictEqual(failedJobNames({}), []);
	});

	test("timed-out jobs count as failed and keep their links", () => {
		assert.deepStrictEqual(
			failedJobs({
				jobs: [
					{ name: "A", conclusion: "timed_out", html_url: "https://j/a" },
					{ name: "B", conclusion: "cancelled" },
				],
			}),
			[{ name: "A", url: "https://j/a" }],
		);
		const body = occurrenceBody(
			"A",
			{
				repo: "o/r",
				runId: "1",
				runUrl: "https://run",
				headSha: "s",
				headBranch: "main",
				passedAttempt: 2,
			},
			[{ attempt: 1, url: "u1", jobs: ["A"], jobUrls: { A: "https://j/a" } }],
		);
		assert.ok(body.includes("  - A: https://j/a"));
		assert.ok(body.includes("https://run"));
	});

	test("a name without its own jobs keeps the attempt's jobs", () => {
		assert.deepStrictEqual(
			relevantAttempts(
				[{ attempt: 1, url: "u1", jobs: ["X"] }],
				new Map([[1, new Set<string>()]]),
			),
			[{ attempt: 1, url: "u1", jobs: ["X"] }],
		);
	});

	test("long names that share a prefix get distinct titles", () => {
		const a = `${"p".repeat(300)} a`;
		const b = `${"p".repeat(300)} b`;
		assert.notStrictEqual(issueTitle(a), issueTitle(b));
		assert.strictEqual(issueTitle(a), issueTitle(a));
		assert.ok(issueTitle(a).length <= TITLE_PREFIX.length + 180);
	});

	test("aggregation-only jobs are never reported", () => {
		assert.deepStrictEqual(
			failedJobNames({
				jobs: [
					{ name: "Tests passed", conclusion: "failure" },
					{ name: "Unit Tests", conclusion: "failure" },
				],
			}),
			["Unit Tests"],
		);
		const failures = parseFailuresByJob(
			"Tests passed\tCheck\t2026-01-01T00:00:00Z Process completed with exit code 1.\n",
		);
		assert.deepStrictEqual([...failures.keys()], []);
	});

	test("new issues get the triage labels directly", () => {
		assert.deepStrictEqual(TRIAGE_LABELS, [
			"found-by/ci",
			"affects/main",
			"severity/low",
		]);
		const src = readFileSync(
			resolve(
				import.meta.dirname,
				"..",
				"..",
				"scripts",
				"report-flaky-run.ts",
			),
			"utf8",
		);
		assert.match(src, /TRIAGE_LABELS\.flatMap/);
	});

	test("the workflow pins actions to commit SHAs", () => {
		const wf = readFileSync(join(WORKFLOWS, "flaky-report.yml"), "utf8");
		for (const m of wf.matchAll(/uses:\s*(\S+)/g)) {
			assert.match(m[1] ?? "", /@[0-9a-f]{40}$/);
		}
	});

	test("parses the failed jobs", () => {
		assert.deepStrictEqual(parseFailedJobs(LOG), [
			"Unit tests (Node 22, windows-latest, 6/6)",
			"Unit tests (Node 24, macos-latest, 2/6)",
		]);
	});

	test("issue title and body carry the test, run links and triage lines", () => {
		assert.strictEqual(issueTitle("x"), `${TITLE_PREFIX}x`);
		assert.ok(issueTitle("y".repeat(500)).length < 200);
		const body = newIssueBody(
			"t",
			{
				repo: "camunda/c8ctl",
				runId: "1",
				runUrl: "https://github.com/camunda/c8ctl/actions/runs/1",
				headSha: "abc",
				headBranch: "main",
				passedAttempt: 2,
			},
			[
				{
					attempt: 1,
					url: "https://github.com/camunda/c8ctl/actions/runs/1/attempts/1",
					jobs: ["Unit tests (Node 22, windows-latest, 6/6)"],
				},
			],
		);
		assert.match(body, /actions\/runs\/1\/attempts\/1/);
		assert.match(body, /windows-latest/);
		assert.match(body, /^Found-by: ci$/m);
	});

	test("the workflow runs on completed Test runs that passed on a re-run", () => {
		const wf = readFileSync(join(WORKFLOWS, "flaky-report.yml"), "utf8");
		assert.match(wf, /workflow_run:\s*\n\s*workflows: \[Test\]/);
		assert.match(wf, /conclusion == 'success'/);
		assert.match(wf, /run_attempt > 1/);
		assert.match(wf, /scripts\/report-flaky-run\.ts/);
		assert.match(wf, /issues: write/);
	});

	test("integration readiness fails the job when the broker is not healthy", () => {
		const wf = readFileSync(join(WORKFLOWS, "test.yml"), "utf8");
		const step = wf.slice(wf.indexOf("Wait for Camunda to be ready"));
		const body = step.slice(0, step.indexOf("- name:", 10));
		assert.doesNotMatch(body, /continuing with tests/);
		assert.match(body, /docker compose logs/);
		assert.match(body, /docker compose logs\n\s*exit 1\n/);
	});
});
