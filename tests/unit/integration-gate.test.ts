import assert from "node:assert";
import { describe, test } from "node:test";
import { integrationGate } from "../../scripts/run-integration-tests.ts";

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
