/**
 * Guard for the CI split between pull requests and the merge queue.
 *
 * Every push to `main` is released (`release.yml`), and the release run tests
 * on Linux only. So the unit tests must run on all three OSes before a change
 * reaches `main`: the merge queue (`merge_group`) runs the full matrix on the
 * commit that will land. A pull request runs Linux only, unless it changes
 * platform-sensitive code or is labelled `ci:full-matrix`; then it runs every
 * OS too, so it finds an OS-specific failure in its own review rounds
 * (`scripts/select-unit-oses.ts`, run by test.yml's `unit-oses` job).
 *
 * Every required status check must also report in the merge queue, or queued
 * merges wait forever. The `main` ruleset requires "Tests passed" (test.yml)
 * and "Breaking change acknowledged" (breaking-change-guard.yml); a new
 * required check needs `merge_group` too and belongs in REQUIRED_CHECKS below.
 */

import assert from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import {
	ALL_OSES,
	FULL_MACOS_LABEL,
	FULL_MATRIX_LABEL,
	isPlatformSensitive,
	LINUX_ONLY,
	PLATFORM_SENSITIVE,
	selectUnitOses,
} from "../../scripts/select-unit-oses.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WORKFLOWS_DIR = join(ROOT, ".github", "workflows");

function workflow(name: string): string {
	return readFileSync(join(WORKFLOWS_DIR, name), "utf8");
}

/** The body of one job in test.yml, up to the next top-level job. */
function testJob(name: string): string {
	const source = workflow("test.yml");
	const start = source.indexOf(`\n  ${name}:\n`);
	assert.ok(start !== -1, `test.yml has no job ${name}`);
	const rest = source.slice(start + 1);
	const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
	return next === -1 ? rest : rest.slice(0, next + 1);
}

/** Workflow file → name of the required check it reports. */
const REQUIRED_CHECKS: Record<string, string> = {
	"test.yml": "Tests passed",
	"breaking-change-guard.yml": "Breaking change acknowledged",
};

describe("CI: pull requests on Linux unless platform-sensitive, merge queue on every OS", () => {
	test("test.yml runs on pull requests and in the merge queue", () => {
		const source = workflow("test.yml");
		assert.match(source, /^ {2}pull_request:/m);
		assert.match(
			source,
			/^ {2}merge_group:\n\s+types: \[ checks_requested \]/m,
		);
	});

	test("the unit tests take their OSes from the unit-oses job, a caller's input first", () => {
		const unit = testJob("unit-test");
		assert.match(
			unit,
			/^\s+os: \$\{\{ fromJSON\(inputs\.os \|\| needs\.unit-oses\.outputs\.oses\) \}\}$/m,
		);
		assert.match(unit, /needs: \[[^\]]*\bunit-oses\b[^\]]*\]/);
		assert.match(unit, /needs\.unit-oses\.result == 'success'/);
	});

	test("the unit-oses job runs the selector on the PR's changes and labels", () => {
		const job = testJob("unit-oses");
		assert.doesNotMatch(
			job,
			/^ {4}if:/m,
			"it must always run: the gate needs it",
		);
		assert.match(job, /fetch-depth: 2/);
		assert.match(job, /git diff --name-only HEAD\^1 HEAD/);
		assert.match(
			job,
			/LABELS: \$\{\{ toJSON\(github\.event\.pull_request\.labels\.\*\.name\) \}\}/,
		);
		assert.match(
			job,
			/scripts\/select-unit-oses\.ts --event "\$EVENT" --labels "\$LABELS"/,
		);
	});

	test("Tests passed waits for the unit-oses job", () => {
		assert.match(testJob("test-gate"), /needs: \[[^\]]*\bunit-oses\b[^\]]*\]/);
	});

	test("a pull request that changes only platform-neutral code runs Linux only", () => {
		assert.deepStrictEqual(
			selectUnitOses({
				event: "pull_request",
				changedFiles: [
					"src/core/cluster-errors.ts",
					"tests/unit/cluster-errors.test.ts",
					"src/commands/incidents.ts",
					"docs/command-reference.md",
				],
				labels: ["area/commands"],
			}),
			LINUX_ONLY,
		);
	});

	test("a pull request that changes platform-sensitive code runs every OS", () => {
		for (const file of [
			"default-plugins/cluster/c8ctl-plugin.js",
			"src/index.ts",
			"src/cli.ts",
			"src/utils/shared/npm-exec.ts",
			"src/framework/plugins/plugin-loader.ts",
			"scripts/run-unit-tests.ts",
			"package-lock.json",
			"tests/utils/cli.ts",
			"tests/unit/cluster-plugin-stop.test.ts",
			"tests/unit/npm-exec.test.ts",
			"tests/unit/mcp-install.test.ts",
			"tests/unit/open.test.ts",
			"tests/unit/open-error-paths.test.ts",
			"tests/unit/c8ignore-parity.test.ts",
			"tests/unit/c8ignore.test.ts",
			"tests/unit/c8ignore-nested-posix.test.ts",
			"tests/unit/deploy-resources-brace-bound.test.ts",
			"tests/unit/deploy-resources-cross-os.test.ts",
		]) {
			assert.deepStrictEqual(
				selectUnitOses({
					event: "pull_request",
					changedFiles: [file],
					labels: [],
				}),
				ALL_OSES,
				file,
			);
		}
	});

	test("core cluster features are not mistaken for the cluster plugin", () => {
		for (const file of [
			"tests/unit/cluster-api.test.ts",
			"tests/unit/cluster-errors.test.ts",
			"tests/unit/cluster-variables-behaviour.test.ts",
		]) {
			assert.strictEqual(isPlatformSensitive(file), false, file);
		}
	});

	test(`the ${FULL_MATRIX_LABEL} label runs every OS on any pull request`, () => {
		assert.deepStrictEqual(
			selectUnitOses({
				event: "pull_request",
				changedFiles: ["docs/getting-started.md"],
				labels: [FULL_MATRIX_LABEL],
			}),
			ALL_OSES,
		);
	});

	test(`the ${FULL_MACOS_LABEL} label adds macOS to a platform-neutral pull request`, () => {
		assert.deepStrictEqual(
			selectUnitOses({
				event: "pull_request",
				changedFiles: ["docs/getting-started.md"],
				labels: [FULL_MACOS_LABEL],
			}),
			["ubuntu-latest", "macos-latest"],
		);
	});

	test("openapi tests are not mistaken for the open command", () => {
		assert.strictEqual(
			isPlatformSensitive("tests/unit/openapi-schema.test.ts"),
			false,
		);
	});

	test("the merge queue, schedule, manual and automation runs keep every OS", () => {
		for (const event of [
			"merge_group",
			"schedule",
			"workflow_dispatch",
			"push",
		]) {
			assert.deepStrictEqual(
				selectUnitOses({ event, changedFiles: [], labels: [] }),
				ALL_OSES,
				event,
			);
		}
	});

	test("every platform-sensitive path exists, so the list cannot go stale", () => {
		for (const entry of PLATFORM_SENSITIVE) {
			assert.ok(existsSync(join(ROOT, entry)), `${entry} no longer exists`);
		}
	});

	for (const [file, check] of Object.entries(REQUIRED_CHECKS)) {
		test(`required check "${check}" (${file}) also reports in the merge queue`, () => {
			const source = workflow(file);
			assert.match(source, new RegExp(`name: ${check}$`, "m"));
			assert.match(source, /^ {2}merge_group:/m);
		});
	}

	test("breaking-change-guard runs never cancel each other in the merge queue", () => {
		// A merge_group event has no PR number: keyed by it alone, every queue
		// run would share one concurrency group and cancel the others.
		assert.match(
			workflow("breaking-change-guard.yml"),
			/group: breaking-change-guard-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}/,
		);
	});
});
