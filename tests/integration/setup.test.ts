/**
 * Smoke tests for `c8ctl setup` against the real CLI with no stub
 * preloads: the unit suite drives full execution through the offline
 * stub in tests/utils/setup-stub.ts, while these tests prove the plugin
 * loads and its non-interactive surface (plan payload, flag wiring,
 * go-ahead gate) works in an unmodified CLI. Everything here is
 * read-only — execution would download Camunda 8 Run and start a real
 * cluster, so it stays in the stubbed unit tests.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { c8, c8WithEnv } from "../utils/cli.ts";

interface PlanComponent {
	id: string;
	label: string;
	selected: boolean;
}

interface PlanStep {
	title: string;
	status: string;
}

describe("c8ctl setup (unstubbed, read-only)", () => {
	test("prints the full plan as JSON and exits 0", async () => {
		const result = await c8("setup");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		assert.strictEqual(payload.command, "setup");
		assert.strictEqual(payload.preview, true);
		assert.strictEqual(payload.blueprint, "ai-agent-chat-with-tools");
		assert.strictEqual(payload.components.length, 7);
		assert.strictEqual(payload.steps.length, 10);
		assert.strictEqual(payload.steps[0].title, "Check prerequisites");
		const llm = payload.components.find((c: PlanComponent) => c.id === "llm");
		assert.strictEqual(llm.label, "LLM Access");
		assert.strictEqual(llm.selected, true);
		const titles = payload.steps.map((s: PlanStep) => s.title);
		assert.ok(
			titles.indexOf("Install Camunda 8 Run") <
				titles.indexOf("Configure Camunda-provided LLM access") &&
				titles.indexOf("Configure Camunda-provided LLM access") <
					titles.indexOf("Start the local cluster"),
			"setup must install, configure LLM Access, then start the cluster",
		);
		const docsMcp = payload.components.find(
			(c: PlanComponent) => c.id === "docs-mcp",
		);
		assert.strictEqual(docsMcp.selected, false);
	});

	test("--no-modeler deselects the component and skips its step", async () => {
		const result = await c8("setup", "--no-modeler");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		const modeler = payload.components.find(
			(c: PlanComponent) => c.id === "modeler",
		);
		assert.strictEqual(modeler.selected, false);
		const modelerStep = payload.steps.find(
			(s: PlanStep) => s.title === "Install Desktop Modeler",
		);
		assert.strictEqual(modelerStep.status, "skipped");
	});

	test("--docs-mcp opts the docs MCP server into the plan", async () => {
		const result = await c8("setup", "--docs-mcp");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		const docsMcp = payload.components.find(
			(c: PlanComponent) => c.id === "docs-mcp",
		);
		assert.strictEqual(docsMcp.selected, true);
	});

	test("--dry-run prints a preview without executing", async () => {
		const result = await c8("setup", "--dry-run");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		const payload = JSON.parse(result.stdout);
		assert.strictEqual(payload.dryRun, true);
		assert.strictEqual(payload.command, "setup");
	});

	test("a piped run without --yes installs nothing and exits 0", async () => {
		const result = await c8WithEnv({ C8CTL_OUTPUT_MODE: "text" }, "setup");
		assert.strictEqual(result.status, 0, result.stderr + result.stdout);
		assert.match(result.stdout + result.stderr, /Nothing was installed/);
		assert.doesNotMatch(result.stdout + result.stderr, /\[SUCCESS\]/);
	});
});
