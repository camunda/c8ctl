/**
 * Unit tests for deployment logging enhancements
 */

import assert from "node:assert";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { getExecField } from "../utils/guards.ts";

/**
 * Whether the CLI output reports that the (closed) cluster port refused the
 * connection: the rendered message from `handleDeploymentError`, or a raw
 * transport error should the rendering change.
 */
function isConnectionRefusal(output: string): boolean {
	return (
		output.includes("Cannot connect to Camunda cluster (connection refused)") ||
		output.includes("fetch failed") ||
		output.includes("ECONNREFUSED")
	);
}

// Safety-net kill deadline for deployment commands, never a correctness signal
const DEPLOYMENT_TIMEOUT = DEFAULT_CLI_TIMEOUT;

/**
 * A local port with nothing listening on it: bind an ephemeral port, then
 * release it. Deploying there is refused at once (ECONNREFUSED), so the
 * outcome never depends on how long a connection attempt to some default
 * address takes, or on whatever happens to answer on localhost:8080.
 */
async function closedPortUrl(): Promise<string> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (address === null || typeof address === "string") {
		throw new Error("could not allocate a local port");
	}
	return `http://127.0.0.1:${address.port}/v2`;
}

describe("Deployment Logging", () => {
	let testDir: string;
	let originalEnv: NodeJS.ProcessEnv;

	beforeEach(async () => {
		// Create isolated test directory for session/profile data
		testDir = join(tmpdir(), `c8ctl-deploy-log-test-${Date.now()}`);
		mkdirSync(testDir, { recursive: true });
		originalEnv = { ...process.env };
		// Hermetic isolation: point c8ctl's data dir and the (read-only) Camunda
		// Modeler settings dir at the isolated test dir so the run does not inherit
		// the developer's real profiles/Modeler connections (which would make deploy
		// prompt for a target instead of reaching validation). C8CTL_DATA_DIR is the
		// reliable override: c8ctl's data dir does not read XDG_DATA_HOME — macOS
		// uses Application Support and Linux falls back to XDG_CONFIG_HOME
		// (see src/core/config.ts:getUserDataDir).
		process.env.C8CTL_DATA_DIR = testDir;
		process.env.C8CTL_MODELER_DIR = join(testDir, "modeler");
		// This test stops at the API boundary. Do not let it deploy to a
		// developer's default localhost cluster when one is running.
		process.env.CAMUNDA_BASE_URL = "http://127.0.0.1:0";
		// Clear all Camunda env vars to ensure test isolation
		delete process.env.CAMUNDA_CLIENT_ID;
		delete process.env.CAMUNDA_CLIENT_SECRET;
		delete process.env.CAMUNDA_TOKEN_AUDIENCE;
		delete process.env.CAMUNDA_OAUTH_URL;
		delete process.env.CAMUNDA_USERNAME;
		delete process.env.CAMUNDA_PASSWORD;
		delete process.env.CAMUNDA_DEFAULT_TENANT_ID;
		// Point the deploy at a closed local port so it fails fast with a
		// connection refusal the tests can match on.
		process.env.CAMUNDA_BASE_URL = await closedPortUrl();
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true, force: true });
		}
		process.env = originalEnv;
	});

	/**
	 * Helper function to execute deployment command and capture output
	 */
	function executeDeployment(path: string): string {
		try {
			const output = execSync(`npm run cli -- deploy ${path}`, {
				cwd: process.cwd(),
				encoding: "utf-8",
				stdio: "pipe",
				timeout: DEPLOYMENT_TIMEOUT,
				env: process.env,
			});
			return output;
		} catch (error) {
			return getExecField(error, "stdout") + getExecField(error, "stderr");
		}
	}

	test("process application resources are deployed together", () => {
		const output = executeDeployment("tests/fixtures/list-pis");
		// Should NOT mention batch deployment from process application anymore
		assert.doesNotMatch(
			output,
			/batch deployment from process application/,
			"Should not display process application batch deployment note",
		);

		// Should deploy all 2 resources (BPMN + Form) in the directory
		assert.match(
			output,
			/Deploying 2 resource\(s\)/,
			"Should deploy all 2 resources (BPMN and Form) in the directory",
		);
	});

	test("deployment without process application works normally", () => {
		const output = executeDeployment("tests/fixtures/_bb-building-block");
		// Should NOT mention batch deployment from process application
		assert.doesNotMatch(
			output,
			/batch deployment from process application/,
			"Should not display process application note when file is absent",
		);
	});

	test("all resources from process application directory are deployed", () => {
		// This test verifies that when a .process-application file is present,
		// all resources in that directory are deployed together
		const output = executeDeployment("tests/fixtures/list-pis");

		// Verify multiple resources are being deployed (2 in list-pis: BPMN + Form)
		assert.match(
			output,
			/Deploying 2 resource\(s\)/,
			"Should deploy all 2 resources (BPMN and Form) in the directory",
		);

		// The error is expected if no Camunda server is running
		// We're validating the behavior up to the API call
		if (isConnectionRefusal(output)) {
			// Expected: connection error means we got to the deployment attempt
			assert.ok(true, "Deployment attempted with all resources as expected");
		} else if (output.includes("Deployment successful")) {
			// If Camunda server is running, deployment succeeded
			assert.ok(true, "Deployment succeeded with all resources");
		} else {
			// Unexpected error
			throw new Error(`Unexpected deployment output: ${output}`);
		}
	});

	test("mixed resources are properly grouped in deployment", () => {
		// This test verifies that building blocks, process applications, and standalone
		// resources are all properly grouped when deployed together
		const output = executeDeployment("tests/fixtures/sample-mixed-resources");

		// Verify all 6 resources are being deployed (2 BB + 2 PA + 2 standalone)
		assert.match(
			output,
			/Deploying 6 resource\(s\)/,
			"Should deploy all 6 resources from mixed structure",
		);

		// The error is expected if no Camunda server is running
		if (isConnectionRefusal(output)) {
			assert.ok(
				true,
				"Deployment attempted with all resources from mixed structure",
			);
		} else if (output.includes("Deployment successful")) {
			assert.ok(true, "Deployment succeeded with mixed resources");
		} else {
			throw new Error(`Unexpected deployment output: ${output}`);
		}
	});
});
