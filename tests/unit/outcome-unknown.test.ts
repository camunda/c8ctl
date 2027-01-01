/**
 * A create whose answer is lost (the connection drops after the request
 * was sent, or the gateway answers 504) has an unknown outcome: the SDK
 * raises `OutcomeUnknownSdkError` and c8ctl reports code
 * `outcome-unknown`, telling the user to check before retrying. An
 * idempotent read that fails the same way stays `connection-failed`.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { classifyClusterError, isRecord } from "../../src/core/index.ts";
import { C8CTL_ERROR_CODES } from "../../src/internal/index.ts";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d" targetNamespace="http://example.com">
  <process id="main" isExecutable="true"><startEvent id="s"/></process>
</definitions>`;

type Failure = "drop" | "504";

const DEPLOYED = {
	deploymentKey: "2251799813685249",
	tenantId: "<default>",
	deployments: [
		{
			processDefinition: {
				processDefinitionId: "main",
				processDefinitionVersion: 1,
				resourceName: "main.bpmn",
				tenantId: "<default>",
				processDefinitionKey: "2251799813685249",
			},
			decisionDefinition: null,
			decisionRequirements: null,
			form: null,
			resource: null,
		},
	],
};

/**
 * A stub cluster: `/topology` answers; requests whose path ends with one of
 * `fail` fail as `failure` (connection dropped after the request was
 * received, or a 504); `/deployments` otherwise succeeds.
 */
async function startStub(
	fail: string[],
	failure: Failure,
): Promise<{ baseUrl: string; server: Server; hits: string[] }> {
	const hits: string[] = [];
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const url = req.url ?? "";
			hits.push(`${req.method} ${url}`);
			const send = (status: number, body: unknown) => {
				res.writeHead(status, {
					"Content-Type":
						status >= 400 ? "application/problem+json" : "application/json",
					Connection: "close",
				});
				res.end(JSON.stringify(body));
			};
			if (fail.some((path) => url.split("?")[0].endsWith(path))) {
				if (failure === "drop") req.socket.destroy();
				else send(504, { title: "Gateway Timeout", status: 504 });
				return;
			}
			if (url.endsWith("/topology")) {
				send(200, {
					brokers: [],
					clusterSize: 1,
					partitionsCount: 1,
					replicationFactor: 1,
					gatewayVersion: "8.8.0",
					lastCompletedChangeId: "-1",
				});
				return;
			}
			if (url.endsWith("/deployments")) {
				send(200, DEPLOYED);
				return;
			}
			send(404, { title: "NOT_FOUND", status: 404 });
		});
	});
	const port = await listenOnLoopback(server);
	return { baseUrl: `http://127.0.0.1:${port}/v2`, server, hits };
}

/** Env for the CLI: no retries, so a failure is reported at once. */
function envFor(baseUrl: string): Record<string, string> {
	return {
		CAMUNDA_BASE_URL: baseUrl,
		CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
	};
}

function jsonLines(stderr: string): Record<string, unknown>[] {
	return stderr
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line));
}

function errorLine(stderr: string): Record<string, unknown> {
	const line = jsonLines(stderr).find((l) => typeof l.code === "string");
	assert.ok(line, stderr);
	return line;
}

let server: Server | undefined;
let dir: string | undefined;

afterEach(async () => {
	if (server) {
		const s = server;
		server = undefined;
		s.closeAllConnections();
		await new Promise<void>((done) => s.close(() => done()));
	}
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

function bpmnFile(): string {
	dir = mkdtempSync(join(tmpdir(), "c8ctl-outcome-"));
	const file = join(dir, "main.bpmn");
	writeFileSync(file, BPMN);
	return file;
}

describe("outcome-unknown", () => {
	test("is a documented error code", () => {
		assert.ok("outcome-unknown" in C8CTL_ERROR_CODES);
	});

	test("classifies OutcomeUnknownSdkError with operationId and attempts", () => {
		const sdkError = Object.assign(new Error("may have been applied"), {
			name: "OutcomeUnknownSdkError",
			status: 504,
			title: "Gateway Timeout",
			operationId: "createProcessInstance",
			attempts: 1,
			outcomeUnknown: true,
			cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
		});
		const error = classifyClusterError(sdkError);
		assert.strictEqual(error.code, "outcome-unknown");
		assert.deepStrictEqual(error.details, {
			operationId: "createProcessInstance",
			attempts: 1,
		});
	});

	test("stays outcome-unknown when a later retry failed to get a token", () => {
		const sdkError = Object.assign(new Error("may have been applied"), {
			name: "OutcomeUnknownSdkError",
			operationId: "createDeployment",
			attempts: 2,
			cause: Object.assign(new Error("auth"), {
				name: "AuthSdkError",
				cause: Object.assign(new Error("token"), {
					code: "TOKEN_FETCH_FAILED",
					cause: { status: 401 },
				}),
			}),
		});
		const error = classifyClusterError(sdkError);
		assert.strictEqual(error.code, "outcome-unknown");
		assert.deepStrictEqual(error.details, {
			operationId: "createDeployment",
			attempts: 2,
		});
	});

	for (const failure of ["drop", "504"] as const) {
		test(`deploy: ${failure} after sending gives outcome-unknown (--json)`, async () => {
			const stub = await startStub(["/deployments"], failure);
			server = stub.server;
			const result = await c8WithEnv(
				envFor(stub.baseUrl),
				"deploy",
				bpmnFile(),
				"--json",
			);
			assert.strictEqual(result.status, 1, result.stderr);
			const out = errorLine(result.stderr);
			assert.strictEqual(out.code, "outcome-unknown", result.stderr);
			assert.ok(isRecord(out.details), result.stderr);
			assert.strictEqual(typeof out.details.operationId, "string");
			assert.strictEqual(typeof out.details.attempts, "number");
			assert.match(result.stderr, /may have been applied/);
			assert.ok(
				stub.hits.some(
					(hit) => hit.startsWith("POST") && hit.endsWith("/deployments"),
				),
			);
		});

		test(`run: ${failure} on create gives outcome-unknown (--json)`, async () => {
			const stub = await startStub(["/process-instances"], failure);
			server = stub.server;
			const result = await c8WithEnv(
				envFor(stub.baseUrl),
				"run",
				bpmnFile(),
				"--json",
			);
			assert.strictEqual(result.status, 1, result.stderr);
			const out = errorLine(result.stderr);
			assert.strictEqual(out.code, "outcome-unknown", result.stderr);
			assert.ok(isRecord(out.details), result.stderr);
			assert.strictEqual(typeof out.details.operationId, "string");
			assert.strictEqual(typeof out.details.attempts, "number");
			assert.match(result.stderr, /may have been applied/);
			assert.match(result.stderr, /list pi --state=any/);
		});
	}

	test("deploy: text output tells the user to check before retrying", async () => {
		const stub = await startStub(["/deployments"], "drop");
		server = stub.server;
		// The shared test session is in JSON mode; force text for this call.
		const result = await c8WithEnv(
			{ ...envFor(stub.baseUrl), C8CTL_OUTPUT_MODE: "text" },
			"deploy",
			bpmnFile(),
		);
		assert.doesNotMatch(result.stderr, /"code"\s*:/);
		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stderr, /may have been applied/);
		assert.match(result.stderr, /Before you deploy again/);
	});

	test("an idempotent read that drops gives connection-failed", async () => {
		const stub = await startStub(["/process-instances/search"], "drop");
		server = stub.server;
		const result = await c8WithEnv(
			envFor(stub.baseUrl),
			"list",
			"pi",
			"--json",
		);
		assert.strictEqual(result.status, 1, result.stderr);
		const out = errorLine(result.stderr);
		assert.strictEqual(out.code, "connection-failed", result.stderr);
	});
});
