/**
 * Guard for the release security gate.
 *
 * `release.yml` must not publish while the released code has open security
 * alerts. The `security-gate` job calls camunda/sdk-infra's reusable
 * `sdk-security-gate.yml`, and the `release` job (semantic-release + npm
 * publish) must list it in `needs`, so a failed or skipped gate blocks the
 * publish. A gate failure is also reported to Slack like any release failure.
 *
 * The workflow is read as text and split into jobs by indentation: there is
 * no YAML parser among the dependencies, and the shape checked here is simple.
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const RELEASE_WORKFLOW = join(
	PROJECT_ROOT,
	".github",
	"workflows",
	"release.yml",
);

/** The lines of the top-level job `name` (two-space indent under `jobs:`). */
function jobBlock(workflow: string, name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start >= 0, `release.yml must define the '${name}' job`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex(
		(line) => /^ {2}\S/.test(line) || /^\S/.test(line),
	);
	return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/** The job names in a job's `needs:` (inline sequence or a single name). */
function needsOf(block: string): string[] {
	const match = block.match(/^ {4}needs:\s*(.+)$/m);
	if (!match) return [];
	return match[1]
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((need) => need.trim())
		.filter((need) => need.length > 0);
}

describe("release security gate", () => {
	const workflow = readFileSync(RELEASE_WORKFLOW, "utf8");

	test("security-gate calls the sdk-infra gate with the Vault secrets", () => {
		const gate = jobBlock(workflow, "security-gate");
		assert.match(
			gate,
			/uses:\s*camunda\/sdk-infra\/\.github\/workflows\/sdk-security-gate\.yml@\S+/,
		);
		assert.match(gate, /id-token:\s*write/);
		assert.match(gate, /security-events:\s*read/);
		for (const secret of [
			"VAULT_ADDR",
			"VAULT_JWT_PATH",
			"VAULT_JWT_ROLE",
			"VAULT_JWT_AUDIENCE",
		]) {
			assert.match(
				gate,
				new RegExp(`${secret}:\\s*\\$\\{\\{\\s*secrets\\.${secret}\\s*\\}\\}`),
				`security-gate must pass ${secret}`,
			);
		}
	});

	test("the gate loads its script from the release its workflow comes from", () => {
		// The gate checks camunda/sdk-infra out at `sdk-infra-ref` and runs the
		// script from there, so a ref left behind on a `uses:` bump runs one
		// release's workflow with another release's code.
		const gate = jobBlock(workflow, "security-gate");
		const uses = gate.match(/sdk-security-gate\.yml@(\S+)/)?.[1];
		const ref = gate.match(/sdk-infra-ref:\s*(\S+)/)?.[1];
		assert.ok(uses, "security-gate must pin the gate workflow");
		assert.strictEqual(
			ref,
			uses,
			"sdk-infra-ref must match the sdk-security-gate.yml pin",
		);
	});

	test("the gate is not weakened in the workflow", () => {
		const gate = jobBlock(workflow, "security-gate");
		// `report` turns findings into warnings; overrides go through the
		// time-limited repo variables instead.
		assert.doesNotMatch(gate, /^\s*mode:/m);
		assert.doesNotMatch(gate, /^\s*severity-threshold:/m);
		assert.doesNotMatch(gate, /^\s*alert-types:/m);
		assert.doesNotMatch(gate, /^\s*on-missing-code-scanning:/m);
		assert.doesNotMatch(gate, /^\s*if:/m);
	});

	test("release needs the gate and runs only when it succeeded", () => {
		const release = jobBlock(workflow, "release");
		assert.ok(
			needsOf(release).includes("security-gate"),
			"the release job must list security-gate in needs",
		);
		// An `if:` with always()/!cancelled() would run release after a failed
		// gate unless it checks the gate's result explicitly.
		const condition = release.match(/^ {4}if:\s*(.+)$/m)?.[1] ?? "";
		if (/always\(\)|cancelled\(\)/.test(condition)) {
			assert.match(
				condition,
				/needs\.security-gate\.result\s*==\s*'success'/,
				"release runs despite failures; it must require security-gate success",
			);
		}
	});

	test("a gate failure is reported like any release failure", () => {
		const notify = jobBlock(workflow, "notify-release-failure");
		assert.ok(
			needsOf(notify).includes("security-gate"),
			"notify-release-failure must list security-gate in needs",
		);
	});
	test("the gate ignores only the docs site's lockfile", () => {
		// The site is not in the npm package; the root lockfile must keep blocking.
		const gate = jobBlock(workflow, "security-gate");
		const value = gate.match(/^ {6}dependabot-ignore-manifests:\s*(.+)$/m)?.[1];
		assert.strictEqual(value?.trim(), "site/package-lock.json");
	});
});
