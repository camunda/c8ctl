import assert from "node:assert";
import { describe, test } from "node:test";
import {
	integrationArgs,
	integrationGate,
} from "../../scripts/run-integration-tests.ts";

describe("integration test gate (#1074)", () => {
	test("skips without C8CTL_INTEGRATION, even with a base URL", () => {
		const gate = integrationGate({
			CAMUNDA_BASE_URL: "http://localhost:8080/v2",
		});
		assert.deepStrictEqual(gate.run, false);
		assert.ok(!gate.run && !gate.fail);
	});
	test("fails when enabled without an explicit cluster address", () => {
		const gate = integrationGate({ C8CTL_INTEGRATION: "1" });
		assert.ok(!gate.run && gate.fail);
		assert.match(gate.run ? "" : gate.reason, /CAMUNDA_BASE_URL/);
	});
	test("rejects a malformed or different cluster address", () => {
		for (const url of ["nope", "http://example.com:8080/v2"]) {
			const gate = integrationGate({
				C8CTL_INTEGRATION: "1",
				CAMUNDA_BASE_URL: url,
			});
			assert.ok(!gate.run && gate.fail, url);
		}
	});
	test("runs when enabled with the explicit address", () => {
		const gate = integrationGate({
			C8CTL_INTEGRATION: "1",
			CAMUNDA_BASE_URL: "http://localhost:8080/v2",
		});
		assert.ok(gate.run);
	});
});

describe("integrationArgs (#1074)", () => {
	const all = ["tests/integration/a.test.ts", "tests/integration/b.test.ts"];
	const root = new URL("../..", import.meta.url).pathname;

	test("keeps a separate option value and runs every integration file", () => {
		for (const opt of ["--test-name-pattern", "--test-reporter"]) {
			assert.deepStrictEqual(integrationArgs([opt, "topology"], all, root), {
				flags: [opt, "topology"],
				files: all,
			});
		}
	});

	test("named integration files restrict the run", () => {
		assert.deepStrictEqual(
			integrationArgs(["tests/integration/b.test.ts"], all, root),
			{ flags: [], files: ["tests/integration/b.test.ts"] },
		);
	});

	test("refuses a positional that is not an integration test file", () => {
		assert.ok("error" in integrationArgs(["tests/unit/x.test.ts"], all, root));
	});

	test("refuses a value option without its value", () => {
		assert.ok("error" in integrationArgs(["--test-name-pattern"], all, root));
	});
});
