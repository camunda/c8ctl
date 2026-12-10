/**
 * Guard for the CI split between pull requests and the merge queue.
 *
 * Every push to `main` is released (`release.yml`), and the release run tests
 * on Linux only. So the unit tests must run on all three OSes before a change
 * reaches `main`. Pull requests run them on Linux only; the merge queue
 * (`merge_group`) runs the full matrix on the commit that will land.
 *
 * Every required status check must also report in the merge queue, or queued
 * merges wait forever. The `main` ruleset requires "Tests passed" (test.yml)
 * and "Breaking change acknowledged" (breaking-change-guard.yml); a new
 * required check needs `merge_group` too and belongs in REQUIRED_CHECKS below.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";

const WORKFLOWS_DIR = join(
	resolve(import.meta.dirname, "..", ".."),
	".github",
	"workflows",
);

function workflow(name: string): string {
	return readFileSync(join(WORKFLOWS_DIR, name), "utf8");
}

const ALL_OSES = ["ubuntu-latest", "macos-latest", "windows-latest"];

/** Workflow file → name of the required check it reports. */
const REQUIRED_CHECKS: Record<string, string> = {
	"test.yml": "Tests passed",
	"breaking-change-guard.yml": "Breaking change acknowledged",
};

/**
 * Evaluate the unit-test `os:` matrix expression for an event. The expression
 * uses only `fromJSON`, string literals, `==`, `&&`, `||`, parentheses and
 * `inputs.os` / `github.event_name`, which map one-to-one onto JavaScript
 * (GitHub's `&&`/`||` return an operand, like JavaScript's). Anything else
 * fails the "unexpected token" check instead of being evaluated.
 */
function unitTestOses(event: string, inputsOs?: string): string[] {
	const match = workflow("test.yml").match(/^\s+os: \$\{\{ (.+) \}\}\s*$/m);
	assert.ok(match, "test.yml must declare the unit-test os matrix on one line");
	const expression = match[1];
	const tokens = expression
		.replace(/'[^']*'/g, "")
		.replace(/fromJSON|inputs\.os|github\.event_name|==|&&|\|\||[()\s]/g, "");
	assert.strictEqual(tokens, "", `unexpected token in: ${expression}`);
	const js = expression
		.replace(/fromJSON/g, "JSON.parse")
		.replace(/inputs\.os/g, "inputsOs")
		.replace(/github\.event_name/g, "eventName")
		.replace(/==/g, "===");
	const evaluate = new Function("inputsOs", "eventName", `return ${js};`);
	const oses: unknown = evaluate(inputsOs ?? null, event);
	assert.ok(Array.isArray(oses), `os matrix for ${event} is not a list`);
	return oses.map(String);
}

describe("CI: pull requests on Linux, merge queue on every OS", () => {
	test("test.yml runs on pull requests and in the merge queue", () => {
		const source = workflow("test.yml");
		assert.match(source, /^ {2}pull_request:/m);
		assert.match(
			source,
			/^ {2}merge_group:\n\s+types: \[ checks_requested \]/m,
		);
	});

	test("pull requests run the unit tests on Linux only", () => {
		assert.deepStrictEqual(unitTestOses("pull_request"), ["ubuntu-latest"]);
	});

	test("the merge queue runs the unit tests on every OS", () => {
		assert.deepStrictEqual(unitTestOses("merge_group"), ALL_OSES);
	});

	test("manual and automation runs keep every OS", () => {
		assert.deepStrictEqual(unitTestOses("workflow_dispatch"), ALL_OSES);
	});

	test("a caller's os list wins over the event default", () => {
		assert.deepStrictEqual(unitTestOses("push", '["ubuntu-latest"]'), [
			"ubuntu-latest",
		]);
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
