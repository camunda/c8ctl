/**
 * Guards for the workflows that keep the generated command reference
 * (docs/command-reference.md, README.md) in sync with the command registry:
 * the Lint job check, the Renovate regeneration and the daily job.
 *
 * Workflows are read as text: there is no YAML parser among the
 * dependencies, and the shape checked here is simple.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";

const WORKFLOWS = join(
	resolve(import.meta.dirname, "..", ".."),
	".github",
	"workflows",
);

function read(name: string): string {
	return readFileSync(join(WORKFLOWS, name), "utf8");
}

/** The lines of the top-level job `name` (two-space indent under `jobs:`). */
function jobBlock(workflow: string, name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start >= 0, `workflow must define the '${name}' job`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex(
		(line) => /^ {2}\S/.test(line) || /^\S/.test(line),
	);
	return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

function assertPinned(workflow: string): void {
	for (const [, ref] of workflow.matchAll(/uses:\s*\S+@(\S+)/g)) {
		assert.match(
			ref,
			/^[0-9a-f]{40}$/,
			`action must be pinned to a SHA: ${ref}`,
		);
	}
}

describe("sync docs: Lint job check", () => {
	const lint = jobBlock(read("test.yml"), "lint");

	test("runs both sync checks with a fix hint", () => {
		assert.match(lint, /npm run sync:docs:check/);
		assert.match(lint, /npm run sync:readme:check/);
		assert.match(lint, /npm run sync:docs && npm run sync:readme/);
	});
});

describe("sync docs: Renovate regeneration", () => {
	const workflow = read("sync-docs-renovate.yml");
	const job = jobBlock(workflow, "regenerate");
	const publish = jobBlock(workflow, "publish");

	test("Renovate ignores the regeneration commit's author, so it keeps rebasing its PR", () => {
		const email = "41898282+github-actions[bot]@users.noreply.github.com";
		assert.ok(workflow.includes(`git config user.email "${email}"`));
		const renovate = JSON.parse(
			readFileSync(join(WORKFLOWS, "..", "renovate.json"), "utf8"),
		);
		assert.ok(renovate.gitIgnoredAuthors?.includes(email));
	});

	test("runs on pull requests that change the package files", () => {
		assert.match(workflow, /^ {2}pull_request:/m);
		assert.doesNotMatch(workflow, /pull_request_target/);
		assert.match(workflow, /- package\.json/);
		assert.match(workflow, /- package-lock\.json/);
	});

	test("only handles same-repo Renovate branches", () => {
		assert.match(
			job,
			/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
		);
		assert.match(job, /'renovate\[bot\]'/);
		assert.match(
			job,
			/startsWith\(github\.event\.pull_request\.head\.ref, 'renovate\/'\)/,
		);
	});

	test("regenerates without any write credential", () => {
		assert.match(job, /npm ci/);
		assert.match(job, /npm run sync:docs/);
		assert.match(job, /npm run sync:readme/);
		assert.match(job, /git log -1 --format=%s/);
		assert.match(job, /persist-credentials: false/);
		assert.doesNotMatch(job, /app-token|vault-action|id-token/);
	});

	test("publishes with the App token, without running dependency code", () => {
		assert.match(publish, /needs: regenerate/);
		assert.match(publish, /actions\/create-github-app-token@/);
		assert.match(
			publish,
			/token: \$\{\{ steps\.app-token\.outputs\.token \}\}/,
		);
		assert.match(publish, /Unexpected artifact contents/);
		assert.match(publish, /git commit -m "docs: regenerate command reference"/);
		assert.doesNotMatch(publish, /npm (ci|install|run)/);
	});

	test("counts a missing reference as a change", () => {
		for (const block of [job, publish]) {
			assert.match(
				block,
				/git add -- docs\/command-reference\.md README\.md\n\s+if git diff --cached --quiet/,
			);
		}
	});

	test("uses minimal permissions and pinned actions", () => {
		assert.match(workflow, /^permissions:\n {2}contents: read$/m);
		assert.doesNotMatch(workflow, /^\s+contents: write/m);
		assertPinned(workflow);
	});
});

describe("sync docs: daily safety net", () => {
	const workflow = read("sync-docs-daily.yml");
	const job = jobBlock(workflow, "sync");

	test("runs daily and on demand", () => {
		assert.match(workflow, /^ {2}schedule:\n {4}- cron:/m);
		assert.match(workflow, /^ {2}workflow_dispatch:/m);
	});

	test("counts a missing reference as a change", () => {
		assert.match(
			job,
			/git add -- docs\/command-reference\.md README\.md\n\s+if git diff --cached --quiet/,
		);
	});

	test("checks out main without persisted credentials", () => {
		assert.match(job, /ref: main\n\s+persist-credentials: false/);
	});

	test("force-pushes one fixed branch and opens or updates one PR", () => {
		assert.match(job, /SYNC_BRANCH: chore\/sync-docs/);
		assert.match(job, /PR_TITLE: 'docs: regenerate command reference'/);
		assert.match(job, /git push --force/);
		assert.match(job, /gh pr list --head "\$SYNC_BRANCH"/);
		assert.match(job, /gh pr create/);
		assert.match(job, /GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
		assert.match(job, /if: steps\.diff\.outputs\.changed == 'true'/);
	});

	test("uses minimal permissions and pinned actions", () => {
		assert.match(workflow, /^permissions:\n {2}contents: read$/m);
		assert.doesNotMatch(workflow, /^\s+contents: write/m);
		assertPinned(workflow);
	});
});
