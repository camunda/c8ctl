/**
 * The `deployResources` acceptance scenario (`tests/scenarios/deploy/
 * deploy-local.md`, fixture `deploy-scenario-posix`) runs on Linux only, with
 * the integration tests. These unit tests run it, and the brace-expansion
 * bound end to end, on every unit-test OS (Linux, macOS and Windows), so a
 * platform difference in how the CLI walks a project and matches its
 * `deployResources` globs is found before a change reaches `main` (#1582).
 *
 * `c8ignore-nested-posix.test.ts` (selection against `git check-ignore`) and
 * `deploy-resources-brace-bound.test.ts` (the bound on `expandBraces`) run on
 * every OS too: `scripts/select-unit-oses.ts` treats all three as
 * platform-sensitive.
 */

import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { resolveDeployResources } from "../../src/utils/index.ts";
import { MAX_BRACE_ALTERNATIVES } from "../../src/utils/shared/ignore.ts";
import { c8WithOptions, parseJson } from "../utils/cli.ts";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const POSIX_FIXTURE = join(FIXTURES, "deploy-scenario-posix");

let workDir: string;
before(() => {
	workDir = mkdtempSync(join(tmpdir(), "c8ctl-deploy-cross-os-"));
});
after(() => {
	rmSync(workDir, { recursive: true, force: true });
});

const huge = `${"{a,b}".repeat(20)}.bpmn`;

describe("deployResources selection on every OS", () => {
	test("deploy-scenario-posix: [[:punct:]] selects +a and =a, not xa", async () => {
		const got = (
			await resolveDeployResources(POSIX_FIXTURE, ["**/[[:punct:]]a.bpmn"])
		).sort();
		assert.deepStrictEqual(got, ["+a.bpmn", "=a.bpmn"]);
	});

	test("deploy-scenario-posix through the CLI: the dry-run carries +a and =a", async () => {
		const root = join(workDir, "cli");
		const result = await c8WithOptions(
			{
				cwd: FIXTURES,
				env: {
					C8CTL_DATA_DIR: join(root, "data"),
					C8CTL_MODELER_DIR: join(root, "modeler"),
				},
			},
			"deploy",
			"deploy-scenario-posix",
			"--dry-run",
			"--json",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		const body = parseJson(result).body;
		assert.ok(body && typeof body === "object" && "resources" in body);
		const { resources } = body;
		assert.ok(Array.isArray(resources));
		const names = resources
			.map((r: unknown) =>
				r && typeof r === "object" && "name" in r ? String(r.name) : "",
			)
			.sort();
		assert.deepStrictEqual(names, ["+a.bpmn", "=a.bpmn"]);
	});

	test("brace groups and classes select the same files on every OS", async () => {
		const root = join(workDir, "braces");
		for (const f of [
			"models/main.bpmn",
			"forms/main.form",
			"=/main.bpmn",
			"x/main.bpmn",
			"zz/main.bpmn",
		]) {
			mkdirSync(join(root, f, ".."), { recursive: true });
			writeFileSync(join(root, f), "<definitions/>");
		}
		const got = (
			await resolveDeployResources(root, [
				"{models,[[:punct:]]}/main.bpmn",
				"forms/*.{form,dmn}",
			])
		).sort();
		assert.deepStrictEqual(got, [
			"=/main.bpmn",
			"forms/main.form",
			"models/main.bpmn",
		]);
	});

	test("a pattern past the brace bound fails with invalid-config", async () => {
		const root = join(workDir, "bound");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "a.bpmn"), "<definitions/>");
		for (const pattern of [huge, `[ab]${huge}`]) {
			await assert.rejects(
				resolveDeployResources(root, [pattern]),
				(err: unknown) =>
					typeof err === "object" &&
					err !== null &&
					"code" in err &&
					err.code === "invalid-config",
				pattern,
			);
		}
	});

	test("a pattern at the brace bound selects", async () => {
		const root = join(workDir, "at-bound");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, `${"a".repeat(10)}.bpmn`), "<definitions/>");
		assert.strictEqual(MAX_BRACE_ALTERNATIVES, 2 ** 10);
		const got = await resolveDeployResources(root, [
			`${"{a,b}".repeat(10)}.bpmn`,
		]);
		assert.deepStrictEqual(got, [`${"a".repeat(10)}.bpmn`]);
	});
});
