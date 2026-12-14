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
	issueTitle,
	newIssueBody,
	parseFailedJobs,
	parseFailingTests,
	TITLE_PREFIX,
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
	test("parses failing tests from spec and TAP output, de-duplicated", () => {
		assert.deepStrictEqual(parseFailingTests(LOG), [
			"ignored file change does not trigger deploy",
			'reports "running (untracked)"',
		]);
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
