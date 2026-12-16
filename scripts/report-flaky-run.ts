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
import { createHash } from "node:crypto";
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

/** Strip the timestamp/ANSI from a log line but keep its indentation. */
function logText(line: string): string {
	return stripLogPrefix(line).replace(/\s+$/, "");
}

/**
 * The failing tests in a node:test log, each qualified by its enclosing suites
 * (`suite > test`), so two tests with the same leaf name in different suites
 * stay distinct. Works for the `spec` reporter (`▶ suite` / `✖ name (12ms)`)
 * and the TAP reporter (`# Subtest: name` / `not ok 3 - name`), using
 * indentation to track nesting. The summary repeats failures without their
 * suites; an unqualified name that is the leaf of a qualified one is dropped.
 * A suite that failed only because a test in it failed is listed too.
 */
export function parseFailingTests(log: string): string[] {
	const names = new Set<string>();
	const stack: Array<{ indent: number; name: string }> = [];
	for (const raw of log.split(/\r?\n/)) {
		const text = logText(raw);
		const indent = text.length - text.trimStart().length;
		const line = text.trim();
		const popTo = () => {
			while (stack.length > 0 && (stack.at(-1)?.indent ?? 0) >= indent) {
				stack.pop();
			}
		};
		const open =
			line.match(/^▶\s+(.+?)(?:\s+\([\d.]+m?s\))?$/) ??
			line.match(/^# Subtest: (.+)$/);
		if (open?.[1]) {
			popTo();
			stack.push({ indent, name: open[1].trim() });
			continue;
		}
		const fail =
			line.match(/^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/) ??
			line.match(/^not ok \d+ - (.+?)(?:\s+#.*)?$/);
		const name = fail?.[1]?.trim();
		if (!name) continue;
		// The spec reporter's summary header, not a test.
		if (/^failing tests:?$/i.test(name)) {
			stack.length = 0;
			continue;
		}
		popTo();
		names.add([...stack.map((s) => s.name), name].join(" > "));
	}
	const all = [...names];
	return all.filter(
		(n) => n.includes(" > ") || !all.some((q) => q.endsWith(` > ${n}`)),
	);
}

/**
 * Jobs that only aggregate other jobs' results (the required `Tests passed`
 * gate in test.yml). They fail whenever a job they need fails, so they are
 * never a failure of their own and are not reported.
 */
export const AGGREGATION_JOBS: ReadonlySet<string> = new Set(["Tests passed"]);

/**
 * The failing tests of each failed job: `gh run view --log-failed` prefixes
 * every line with its job, so the log is split by job and parsed per job. A
 * job with no test names (a setup or readiness step failed) is reported by
 * its job name. The result maps each reported name to the jobs it failed in.
 */
export function parseFailuresByJob(log: string): Map<string, Set<string>> {
	const byJob = new Map<string, string[]>();
	for (const line of log.split(/\r?\n/)) {
		if (!line.includes("\t")) continue;
		const job = line.split("\t")[0]?.trim();
		if (!job || AGGREGATION_JOBS.has(job)) continue;
		const lines = byJob.get(job) ?? [];
		lines.push(line);
		byJob.set(job, lines);
	}
	const result = new Map<string, Set<string>>();
	for (const [job, lines] of byJob) {
		const tests = parseFailingTests(lines.join("\n"));
		for (const name of tests.length > 0 ? tests : [job]) {
			const jobs = result.get(name) ?? new Set<string>();
			jobs.add(job);
			result.set(name, jobs);
		}
	}
	return result;
}

/** A short, stable hash of a full test name. */
export function nameKey(testName: string): string {
	return createHash("sha256").update(testName).digest("hex").slice(0, 10);
}

/**
 * The issue title for a test. Issues are matched on their exact title, so a
 * name too long for a title is shortened and keyed with a hash of the full
 * name: two tests that share a prefix never share an issue. Titles that fit
 * are unchanged.
 */
export function issueTitle(testName: string): string {
	if (testName.length <= MAX_TITLE_NAME) return `${TITLE_PREFIX}${testName}`;
	const key = ` [${nameKey(testName)}]`;
	return `${TITLE_PREFIX}${testName.slice(0, MAX_TITLE_NAME - key.length - 1)}…${key}`;
}

export interface FailedAttempt {
	attempt: number;
	url: string;
	jobs: string[];
	/** Links to the failed jobs, by job name, when known. */
	jobUrls?: Record<string, string>;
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
			...f.jobs.map((job) => {
				const url = f.jobUrls?.[job];
				return url ? `  - ${job}: ${url}` : `  - ${job}`;
			}),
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

/** Labels the triage trailer of `newIssueBody` maps to. */
export const TRIAGE_LABELS = ["found-by/ci", "affects/main", "severity/low"];

/** Job conclusions that count as a failure (a timeout has no failed step). */
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
	"failure",
	"timed_out",
]);

/** Whether a run attempt's (or job's) conclusion counts as a failure. */
export function isFailedConclusion(conclusion: unknown): boolean {
	return typeof conclusion === "string" && FAILED_CONCLUSIONS.has(conclusion);
}

export interface FailedJob {
	name: string;
	url?: string;
}

/** Names of the failed jobs in a (slurped, paginated) attempt jobs response. */
export function failedJobNames(pages: unknown): string[] {
	return failedJobs(pages).map((job) => job.name);
}

/** The failed (or timed-out) jobs, with their links, in a jobs response. */
export function failedJobs(pages: unknown): FailedJob[] {
	const list = Array.isArray(pages) ? pages : [pages];
	const names: FailedJob[] = [];
	for (const page of list) {
		const jobs =
			page && typeof page === "object" && "jobs" in page ? page.jobs : [];
		if (!Array.isArray(jobs)) continue;
		for (const job of jobs) {
			if (
				job &&
				typeof job === "object" &&
				"conclusion" in job &&
				isFailedConclusion(job.conclusion) &&
				"name" in job &&
				typeof job.name === "string" &&
				!AGGREGATION_JOBS.has(job.name)
			) {
				const url =
					"html_url" in job && typeof job.html_url === "string"
						? job.html_url
						: undefined;
				names.push(url ? { name: job.name, url } : { name: job.name });
			}
		}
	}
	return names;
}

/** The failed attempts of one report, listing only the jobs it failed in. */
export function relevantAttempts(
	failed: FailedAttempt[],
	perAttempt: Map<number, Set<string>>,
): FailedAttempt[] {
	return failed.flatMap((f) => {
		const jobs = perAttempt.get(f.attempt);
		if (!jobs) return [];
		// "(log unavailable)" has no jobs of its own: keep the attempt's.
		return [{ ...f, jobs: jobs.size > 0 ? [...jobs] : f.jobs }];
	});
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
	// name -> attempt -> jobs of that attempt where the name failed
	const reports = new Map<string, Map<number, Set<string>>>();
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
		if (!isFailedConclusion(info.conclusion)) continue;
		// The failed jobs come from the jobs API, so they are known even when
		// the attempt's log cannot be read.
		let apiJobList: FailedJob[] = [];
		try {
			apiJobList = failedJobs(
				JSON.parse(
					gh([
						"api",
						"--paginate",
						"--slurp",
						`repos/${repo}/actions/runs/${runId}/attempts/${n}/jobs?per_page=100`,
					]),
				),
			);
		} catch (error) {
			console.warn(`Could not list the jobs of attempt ${n}: ${error}`);
		}
		const apiJobs = apiJobList.map((job) => job.name);
		const jobUrls: Record<string, string> = {};
		for (const job of apiJobList) if (job.url) jobUrls[job.name] = job.url;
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
		const failures = parseFailuresByJob(log);
		const logJobs = new Set([...failures.values()].flatMap((j) => [...j]));
		// A failed job missing from the log is reported by its name.
		for (const job of apiJobs) {
			if (!logJobs.has(job)) failures.set(job, new Set([job]));
		}
		if (failures.size === 0) {
			failures.set("(log unavailable)", new Set());
		}
		failed.push({
			attempt: n,
			url: `https://github.com/${repo}/actions/runs/${runId}/attempts/${n}`,
			jobs: [...new Set([...apiJobs, ...logJobs])],
			jobUrls,
		});
		for (const [name, jobs] of failures) {
			const perAttempt = reports.get(name) ?? new Map<number, Set<string>>();
			perAttempt.set(n, jobs);
			reports.set(name, perAttempt);
		}
	}

	if (!run || failed.length === 0) {
		console.log("No earlier attempt failed; nothing to report.");
		return;
	}

	for (const [name, perAttempt] of reports) {
		const relevant = relevantAttempts(failed, perAttempt);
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
					// Issues created with GITHUB_TOKEN trigger no workflow, so the
					// triage trailer is never turned into labels: set them here.
					...TRIAGE_LABELS.flatMap((label) => ["--label", label]),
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
