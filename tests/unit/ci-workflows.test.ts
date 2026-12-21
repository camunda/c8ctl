/**
 * Guards the CI shape from #669: `dist/` is built once per Test run, Release
 * does not re-run the suite on a commit the merge queue already tested, and
 * `.nvmrc` is the only source of the toolchain Node version.
 *
 * Workflows are read as text (there is no YAML parser among the dependencies).
 */

import assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { selectUnitOses } from "../../scripts/select-unit-oses.ts";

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

describe("CI workflows (#669)", () => {
	test("the lint job keeps the generated-docs sync check (#1223)", () => {
		const lint = jobBlock(read("test.yml"), "lint");
		assert.match(lint, /npm run sync:docs:check/);
		assert.match(lint, /npm run sync:readme:check/);
	});

	test("every workflow that starts the Docker cluster pulls its images with retries first", () => {
		const workflows = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
		let starters = 0;
		for (const file of workflows) {
			const workflow = read(file);
			const up = workflow.indexOf("docker compose up");
			if (up < 0) continue;
			starters++;
			const pull = workflow.indexOf("docker compose pull");
			assert.ok(
				pull >= 0 && pull < up,
				`${file} must run 'docker compose pull' before 'docker compose up'`,
			);
			const pullStep = workflow.slice(
				workflow.lastIndexOf("- name:", pull),
				up,
			);
			assert.match(
				pullStep,
				/for attempt in 1 2 3/,
				`${file}: the pull retries 3 times`,
			);
			assert.match(pullStep, /sleep/, `${file}: the pull backs off`);
			const mirrorStep = /"https:\/\/mirror\.gcr\.io"/.test(workflow)
				? workflow.indexOf("name: Use mirror.gcr.io")
				: -1;
			assert.ok(
				mirrorStep >= 0 && mirrorStep < pull,
				`${file} must configure mirror.gcr.io before 'docker compose pull'`,
			);
			const setup = workflow.slice(mirrorStep, pull);
			for (const [re, what] of [
				[/registry-mirrors/, "writes registry-mirrors"],
				[/sudo mv \S+ \/etc\/docker\/daemon\.json/, "installs daemon.json"],
				[/sudo systemctl restart docker/, "restarts Docker"],
			] as const) {
				assert.match(
					setup,
					re,
					`${file}: mirror setup ${what} before the pull`,
				);
			}
		}
		assert.ok(starters >= 2, "test.yml and scenarios-nightly.yml start Docker");
	});

	test("npm audit keeps its Slack alert on failure (#1230)", () => {
		const notify = jobBlock(read("npm-audit.yml"), "notify-audit-failure");
		assert.match(notify, /needs: \[audit\]/);
		assert.match(notify, /sdk-slack-notify\.yml@/);
	});

	test("build:dist runs once per Test run and unit shards reuse its artifact", () => {
		const workflow = read("test.yml");
		assert.equal(
			(workflow.match(/npm run build(:dist)?\b/g) ?? []).length,
			1,
			"exactly one build step per run",
		);
		assert.doesNotMatch(
			workflow,
			/npm run test:unit/,
			"test:unit rebuilds dist",
		);
		const build = jobBlock(workflow, "build");
		assert.match(build, /run: npm run build:dist/);
		assert.match(build, /actions\/upload-artifact@[a-f0-9]{40}/);
		assert.match(build, /name: dist/);
		const unit = jobBlock(workflow, "unit-test");
		assert.match(unit, /needs: \[[^\]]*\bbuild\b/);
		assert.match(unit, /actions\/download-artifact@[a-f0-9]{40}/);
		assert.match(
			unit,
			/run: node --experimental-strip-types scripts\/run-unit-tests\.ts/,
		);
		assert.match(jobBlock(workflow, "test-gate"), /needs: \[[^\]]*\bbuild\b/);
	});

	test("Release runs the suite only when the merge queue did not test the commit", () => {
		const workflow = read("release.yml");
		const tested = jobBlock(workflow, "tested");
		assert.match(tested, /event=merge_group/);
		assert.match(tested, /status=success/);
		assert.match(tested, /head_sha=\$SHA/);
		assert.match(tested, /SHA: \$\{\{ github\.sha \}\}/);
		// #1237: fall back to the full path unless the run tested exactly this SHA.
		assert.match(tested, /"\$run_sha" = "\$SHA"/);
		assert.match(tested, /gh-readonly-queue\/\*/);
		const suite = jobBlock(workflow, "test");
		assert.match(suite, /uses: \.\/\.github\/workflows\/test\.yml/);
		assert.match(
			suite,
			/if: \$\{\{ needs\.tested\.outputs\.tested != 'true' \}\}/,
		);
		const release = jobBlock(workflow, "release");
		const condition = release.match(/^ {4}if:\s*(.+)$/m)?.[1] ?? "";
		assert.match(condition, /needs\.tested\.result == 'success'/);
		assert.match(
			condition,
			/needs\.test\.result == 'success' \|\| \(needs\.test\.result == 'skipped' && needs\.tested\.outputs\.tested == 'true'\)/,
		);
	});

	test(".nvmrc is the single source of the toolchain Node version", () => {
		for (const name of readdirSync(WORKFLOWS)) {
			if (!name.endsWith(".yml") || name.endsWith(".lock.yml")) continue;
			for (const line of read(name).split("\n")) {
				const version = line.match(/^\s*node-version:\s*(.+)$/)?.[1];
				if (version === undefined) continue;
				// Test matrices exercise several Node versions on purpose.
				assert.match(
					version,
					/^\$\{\{ matrix\.node \}\}$/,
					`${name}: use node-version-file: .nvmrc, not node-version: ${version}`,
				);
			}
			assert.doesNotMatch(
				read(name),
				/name: Setup Node\.js \d/,
				`${name}: a step name must not claim a Node version`,
			);
		}
	});

	test("the gh-aw agentic workflows take Node from .nvmrc", () => {
		const sources = [
			...readdirSync(WORKFLOWS).filter((name) => name.endsWith(".md")),
			...readdirSync(join(WORKFLOWS, "shared"))
				.filter((name) => name.endsWith(".md"))
				.map((name) => join("shared", name)),
		];
		const locks = readdirSync(WORKFLOWS).filter((name) =>
			name.endsWith(".lock.yml"),
		);
		assert.ok(locks.length > 0, "expected compiled gh-aw lock files");
		for (const name of [...sources, ...locks]) {
			const lines = read(name).split("\n");
			lines.forEach((line, index) => {
				const version = line.match(/^\s*node-version:\s*(.+)$/)?.[1];
				if (version === undefined) return;
				// The gh-aw compiler adds its own "Setup Node.js" step for the
				// agent runtime; that version belongs to gh-aw, not to c8ctl.
				const generated =
					name.endsWith(".lock.yml") &&
					lines
						.slice(Math.max(0, index - 3), index)
						.some((l) => /^\s*- name: Setup Node\.js$/.test(l));
				assert.ok(
					generated,
					`${name}: use node-version-file (.nvmrc), not node-version: ${version}`,
				);
			});
		}
		for (const name of ["shared/agentic-common.md", ...locks]) {
			assert.match(
				read(name),
				/node-version-file: (\.agentic-trusted\/)?\.nvmrc/,
				`${name}: setup-node must read .nvmrc`,
			);
		}
	});

	test("unit tests run on Windows with the newest Node on every PR that touches plugin or npm code", () => {
		const unit = jobBlock(read("test.yml"), "unit-test");
		const nodes = /node: \[([^\]]+)\]/.exec(unit)?.[1];
		assert.ok(nodes, "unit-test must set a node matrix");
		const newest = Math.max(...nodes.split(",").map((n) => Number(n.trim())));
		// npm store-mutation tests (plugin-limbo-adopt) must see the newest
		// Node's npm on Windows. A PR that changes that code, or its tests,
		// runs every OS (scripts/select-unit-oses.ts, guarded by
		// ci-merge-queue.test.ts); the merge queue always does.
		for (const file of [
			"src/commands/plugins/doctor.ts",
			"src/commands/plugins/downgrade.ts",
			"src/commands/plugins/init.ts",
			"src/commands/plugins/list.ts",
			"src/commands/plugins/load.ts",
			"src/commands/plugins/sync.ts",
			"src/commands/plugins/unload.ts",
			"src/commands/plugins/upgrade.ts",
			"src/commands/helpers/plugin-helpers.ts",
			"src/utils/shared/npm-exec.ts",
			"src/framework/plugins/plugin-loader.ts",
			"tests/unit/plugin-limbo-adopt.test.ts",
		]) {
			assert.ok(
				selectUnitOses({
					event: "pull_request",
					changedFiles: [file],
					labels: [],
				}).includes("windows-latest"),
				`${file} must run the unit tests on Windows`,
			);
		}
		// The PR exclude list may drop macOS legs, never a Windows one.
		const exclude = /exclude: (.*)/.exec(unit)?.[1] ?? "";
		assert.doesNotMatch(exclude, /windows/);
		assert.ok(newest >= 26, `newest unit Node is ${newest}`);
	});

	test("macOS runs Node 26 only on PRs, the full matrix elsewhere", () => {
		const workflow = read("test.yml");
		assert.match(workflow, /^ {2}schedule:\n {4}- cron: /m);
		assert.match(workflow, /^ {2}merge_group:/m);
		// Any label would cancel and re-run the matrix, so `labeled` must not trigger it.
		const prTypes =
			workflow.match(
				/^ {2}pull_request:\n(?: {4}.*\n)*? {4}types: \[([^\]]*)\]/m,
			)?.[1] ?? "";
		assert.ok(prTypes.includes("synchronize"), prTypes);
		assert.doesNotMatch(prTypes, /\blabeled\b/);
		const unit = jobBlock(workflow, "unit-test");
		assert.match(unit, /node: \[22, 24, 26\]/);
		const exclude = unit.match(/^ {8}exclude: \$\{\{ (.+) \}\}$/m)?.[1] ?? "";
		assert.equal(
			exclude,
			'fromJSON(github.event_name == \'pull_request\' && !contains(github.event.pull_request.labels.*.name, \'ci:full-macos\') && \'[{"os":"macos-latest","node":22},{"os":"macos-latest","node":24}]\' || \'[]\')',
			"exclude macOS Node 22/24 on unlabelled pull_request runs only",
		);
		const gate = jobBlock(workflow, "test-gate");
		assert.match(gate, /needs: \[[^\]]*\bunit-test\b/);
		// Reporting lives in its own workflow: test.yml is reusable from release.yml,
		// whose caller grant (issues: read) a write-scoped job would exceed.
		assert.doesNotMatch(workflow, /issues: write/);
		const notify = read("test-scheduled-failure.yml");
		assert.match(notify, /workflow_run:/);
		assert.match(notify, /github\.event\.workflow_run\.event == 'schedule'/);
		assert.match(notify, /--label area\/ci/);
		assert.match(notify, /--label found-by\/ci/);
		assert.match(notify, /gh issue create/);
		assert.match(notify, /gh issue comment/);
	});
});

describe("acceptance scenarios in CI", () => {
	test("every integration shard runs its own part of the scenarios", () => {
		const job = jobBlock(read("test.yml"), "integration-test");
		const select = job.slice(
			job.indexOf("- name: Select acceptance scenarios"),
		);
		const step = select.slice(0, select.indexOf("- name: Run acceptance"));
		assert.ok(step.length > 0, "the job selects acceptance scenarios");
		// No shard-1-only condition: each shard selects its part.
		assert.doesNotMatch(step, /matrix\.shard ==/);
		assert.match(step, /SHARD: \$\{\{ matrix\.shard \}\}/);
		const calls = step.match(/scripts\/select-scenarios\.ts[^\n]*/g) ?? [];
		assert.equal(calls.length, 2, "a PR selection and a full selection");
		for (const call of calls) assert.match(call, /--shard "\$SHARD"/);
		assert.match(job, /shard: \[[^\]]*'1\/3'[^\]]*'2\/3'[^\]]*'3\/3'/);
	});

	test("the scenario step limit stays at about 2x a shard's run", () => {
		const job = jobBlock(read("test.yml"), "integration-test");
		const run = job.slice(job.indexOf("- name: Run acceptance scenarios"));
		const limit = Number(/timeout-minutes: (\d+)/.exec(run)?.[1]);
		assert.ok(limit > 0 && limit <= 10, `scenario step limit ${limit}`);
	});

	test("the nightly workflow still runs every scenario per cell", () => {
		const nightly = read("scenarios-nightly.yml");
		assert.doesNotMatch(nightly, /--shard/);
	});
});
