/**
 * Reports a Test workflow run that passed only on a re-run (#666).
 *
 * Run by `.github/workflows/flaky-report.yml` when the Test workflow completes
 * successfully on attempt 2 or later. For every earlier attempt that failed it
 * collects the failing jobs and the failing test names (from
 * `gh run view <id> --attempt <n> --log-failed`) and opens, or comments on, one
 * issue per failing test labelled `tests`. A re-run without an issue is how a
 * flake used to go unnoticed; this makes the "no flaky tests" rule measurable.
 *
 * Environment: `GH_REPO` (owner/repo), `RUN_ID`, `RUN_ATTEMPT`, and `GH_TOKEN`
 * for `gh`. `DRY_RUN=1` prints what it would file instead of filing it.
 */

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Max characters of a test name used in an issue title. */
const MAX_TITLE_NAME = 180;
export const TITLE_PREFIX = "Flaky test: ";
export const MARKER = "<!-- c8ctl-flaky-report -->";

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colours
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Strip the `<job>\t<step>\t<timestamp> ` prefix that `gh run view --log-failed`
 * puts on every line, and any ANSI colour codes.
 */
export function stripLogPrefix(line: string): string {
	const parts = line.split("\t");
	let text = parts.length >= 3 ? parts.slice(2).join("\t") : line;
	text = text.replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, "");
	return text.replace(ANSI, "");
}

/** The job names (first tab-separated field) that appear in a failed log. */
export function parseFailedJobs(log: string): string[] {
	const jobs = new Set<string>();
	for (const line of log.split(/\r?\n/)) {
		const job = line.split("\t")[0]?.trim();
		if (job && line.includes("\t")) jobs.add(job);
	}
	return [...jobs];
}

/**
 * The failing test names in a node:test log, for both the `spec` reporter
 * (`✖ name (12.3ms)`) and the TAP reporter (`not ok 3 - name`). Suite lines
 * and the summary repeat names, so the result is de-duplicated; a suite that
 * failed only because a test in it failed is listed too, which keeps the
 * parser simple and the issue still names the test.
 */
export function parseFailingTests(log: string): string[] {
	const names = new Set<string>();
	for (const raw of log.split(/\r?\n/)) {
		const line = stripLogPrefix(raw).trim();
		let name: string | undefined;
		const spec = line.match(/^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/);
		if (spec) name = spec[1];
		const tap = line.match(/^not ok \d+ - (.+?)(?:\s+#.*)?$/);
		if (tap) name = tap[1];
		if (!name) continue;
		name = name.trim();
		// The spec reporter's summary header, not a test.
		if (/^failing tests:?$/i.test(name) || name === "") continue;
		names.add(name);
	}
	return [...names];
}

export function issueTitle(testName: string): string {
	const name =
		testName.length > MAX_TITLE_NAME
			? `${testName.slice(0, MAX_TITLE_NAME - 1)}…`
			: testName;
	return `${TITLE_PREFIX}${name}`;
}

export interface FailedAttempt {
	attempt: number;
	url: string;
	jobs: string[];
}

export interface RunInfo {
	repo: string;
	runId: string;
	runUrl: string;
	headSha: string;
	headBranch: string;
	passedAttempt: number;
}

/** The text of one occurrence: used as the issue body and as comments. */
export function occurrenceBody(
	testName: string,
	run: RunInfo,
	failed: FailedAttempt[],
): string {
	const lines = [
		MARKER,
		`\`${testName}\` failed, and the run passed on a re-run of the same commit.`,
		"",
		`- Run: ${run.runUrl} (passed on attempt ${run.passedAttempt})`,
		`- Commit: https://github.com/${run.repo}/commit/${run.headSha} (${run.headBranch})`,
	];
	for (const f of failed) {
		lines.push(
			`- Failed attempt ${f.attempt}: ${f.url}`,
			...f.jobs.map((job) => `  - ${job}`),
		);
	}
	return lines.join("\n");
}

export function newIssueBody(
	testName: string,
	run: RunInfo,
	failed: FailedAttempt[],
): string {
	return [
		occurrenceBody(testName, run, failed),
		"",
		"AGENTS.md says there are no flaky tests: find the root cause and fix it rather than re-running. Each further occurrence is added as a comment.",
		"",
		"Type: bug",
		"Found-by: ci",
		"Affects: main",
		"Severity: low",
	].join("\n");
}

function gh(args: string[], input?: string): string {
	return execFileSync("gh", args, {
		encoding: "utf8",
		input,
		maxBuffer: 256 * 1024 * 1024,
		stdio: ["pipe", "pipe", "inherit"],
	});
}

function main(): void {
	const repo = process.env.GH_REPO;
	const runId = process.env.RUN_ID;
	const attempt = Number(process.env.RUN_ATTEMPT);
	const dryRun = process.env.DRY_RUN === "1";
	if (!repo || !runId || !Number.isInteger(attempt)) {
		throw new Error("GH_REPO, RUN_ID and RUN_ATTEMPT are required");
	}
	if (attempt < 2) {
		console.log(`Run ${runId} passed on its first attempt; nothing to report.`);
		return;
	}

	const failed: FailedAttempt[] = [];
	const testsToJobs = new Map<string, Set<number>>();
	let run: RunInfo | undefined;
	for (let n = 1; n < attempt; n++) {
		const info = JSON.parse(
			gh(["api", `repos/${repo}/actions/runs/${runId}/attempts/${n}`]),
		);
		run ??= {
			repo,
			runId,
			runUrl: `https://github.com/${repo}/actions/runs/${runId}`,
			headSha: info.head_sha,
			headBranch: info.head_branch,
			passedAttempt: attempt,
		};
		if (info.conclusion !== "failure") continue;
		let log = "";
		try {
			log = gh([
				"run",
				"view",
				runId,
				"--repo",
				repo,
				"--attempt",
				String(n),
				"--log-failed",
			]);
		} catch (error) {
			console.warn(`Could not read the log of attempt ${n}: ${error}`);
		}
		failed.push({
			attempt: n,
			url: `https://github.com/${repo}/actions/runs/${runId}/attempts/${n}`,
			jobs: parseFailedJobs(log),
		});
		const tests = parseFailingTests(log);
		// No test names (a setup step failed, or the log expired): report the jobs.
		const names = tests.length > 0 ? tests : parseFailedJobs(log);
		for (const name of names.length > 0 ? names : ["(log unavailable)"]) {
			const set = testsToJobs.get(name) ?? new Set<number>();
			set.add(n);
			testsToJobs.set(name, set);
		}
	}

	if (!run || failed.length === 0) {
		console.log("No earlier attempt failed; nothing to report.");
		return;
	}

	for (const [name, attempts] of testsToJobs) {
		const relevant = failed.filter((f) => attempts.has(f.attempt));
		const title = issueTitle(name);
		const existing: Array<{ number: number; title: string }> = JSON.parse(
			gh([
				"issue",
				"list",
				"--repo",
				repo,
				"--state",
				"open",
				"--label",
				"tests",
				"--search",
				`"${title.replace(/"/g, "")}" in:title`,
				"--json",
				"number,title",
			]),
		);
		const match = existing.find((issue) => issue.title === title);
		if (dryRun) {
			console.log(
				`${match ? `Would comment on #${match.number}` : "Would open"}: ${title}`,
			);
			continue;
		}
		if (match) {
			gh(
				[
					"issue",
					"comment",
					String(match.number),
					"--repo",
					repo,
					"--body-file",
					"-",
				],
				occurrenceBody(name, run, relevant),
			);
			console.log(`Commented on #${match.number}: ${title}`);
		} else {
			const url = gh(
				[
					"issue",
					"create",
					"--repo",
					repo,
					"--title",
					title,
					"--label",
					"tests",
					"--label",
					"bug",
					"--label",
					"area/ci",
					"--body-file",
					"-",
				],
				newIssueBody(name, run, relevant),
			).trim();
			console.log(`Opened ${url}: ${title}`);
		}
	}
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	main();
}
