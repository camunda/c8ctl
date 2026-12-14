/**
 * Failed OAuth token requests of the cluster SDK. Since
 * `@camunda8/orchestration-cluster-api` 11.0.0-alpha.35 the SDK fails the
 * request instead of sending it without credentials: an `AuthSdkError` whose
 * cause is the `CamundaAuthError` with code `TOKEN_FETCH_FAILED`, which in
 * turn carries the token endpoint's error (`status`, or the transport error).
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isC8ctlError } from "../../src/core/c8ctl-error.ts";
import { classifyClusterError } from "../../src/core/cluster-errors.ts";
import { deploy, getTopology } from "../../src/services/index.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

/** The cluster SDK's error for a failed token request. */
function tokenFetchFailed(cause: Error): Error {
	const authError = new Error(`TOKEN_FETCH_FAILED: ${cause.message}`, {
		cause,
	});
	Object.assign(authError, {
		name: "CamundaAuthError",
		code: "TOKEN_FETCH_FAILED",
	});
	const sdkError = new Error(authError.message, { cause: authError });
	sdkError.name = "AuthSdkError";
	return sdkError;
}

/** The token endpoint's HTTP error, as the SDK reports it. */
function httpError(status: number): Error {
	return Object.assign(new Error(`HTTP ${status}`), { status });
}

describe("cluster token request failures", () => {
	for (const status of [400, 401, 403]) {
		test(`a token endpoint ${status} is unauthorized`, () => {
			const error = classifyClusterError(tokenFetchFailed(httpError(status)));

			assert.strictEqual(error.code, "unauthorized");
			assert.match(error.message, new RegExp(`HTTP ${status}`));
			assert.strictEqual(error.field, undefined);
			assert.strictEqual(error.cause, undefined);
		});
	}

	for (const [description, cause] of [
		["a token endpoint 500", httpError(500)],
		[
			"an unreachable token endpoint",
			Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			}),
		],
		[
			"a token request that timed out",
			Object.assign(new Error("This operation was aborted"), {
				name: "AbortError",
			}),
		],
	] as const) {
		test(`${description} is a connection failure of the OAuth URL`, () => {
			const error = classifyClusterError(tokenFetchFailed(cause));

			assert.strictEqual(error.code, "connection-failed");
			assert.strictEqual(error.field, "oAuthUrl");
			assert.match(error.message, /OAuth token endpoint/);
			assert.strictEqual(error.cause, undefined);
		});
	}

	test("a failed token request names the token endpoint's status", () => {
		const error = classifyClusterError(tokenFetchFailed(httpError(500)));

		assert.deepStrictEqual(error.details, { status: 500 });
	});

	test("an unreachable cluster stays a connection failure without a field", () => {
		const error = classifyClusterError(
			Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			}),
		);

		assert.strictEqual(error.code, "connection-failed");
		assert.strictEqual(error.field, undefined);
	});
});

describe("cluster token request failures with the cluster SDK", () => {
	const clusterRequests: string[] = [];
	let cluster: Server;
	let tokenEndpoint: Server;
	let clusterUrl: string;
	let rejectingTokenUrl: string;
	let closedTokenUrl: string;

	before(async () => {
		cluster = createServer((req, res) => {
			clusterRequests.push(req.url ?? "");
			res.statusCode = 401;
			res.end();
		});
		tokenEndpoint = createServer((_req, res) => {
			res.statusCode = 401;
			res.end('{"error":"unauthorized_client"}');
		});
		clusterUrl = `http://127.0.0.1:${await listenOnLoopback(cluster)}/v2`;
		rejectingTokenUrl = `http://127.0.0.1:${await listenOnLoopback(tokenEndpoint)}/oauth/token`;

		const closed = createServer();
		closedTokenUrl = `http://127.0.0.1:${await listenOnLoopback(closed)}/oauth/token`;
		closed.close();
	});

	after(() => {
		cluster.close();
		tokenEndpoint.close();
	});

	function oauthCluster(oAuthUrl: string) {
		return {
			cluster: {
				baseUrl: clusterUrl,
				authStrategy: "OAUTH" as const,
				clientId: "client",
				clientSecret: "secret",
				audience: "zeebe",
				oAuthUrl,
			},
		};
	}

	const ctx = { env: { CAMUNDA_OAUTH_RETRY_MAX: "1" } };

	async function errorOf(call: Promise<unknown>) {
		try {
			await call;
		} catch (error) {
			assert.ok(isC8ctlError(error), `not a C8ctlError: ${error}`);
			return error;
		}
		assert.fail("the call did not fail");
	}

	function topologyError(oAuthUrl: string) {
		clusterRequests.length = 0;
		return errorOf(getTopology({ target: oauthCluster(oAuthUrl) }, ctx));
	}

	test("an unreachable token endpoint fails before the cluster is called", async () => {
		const error = await topologyError(closedTokenUrl);

		assert.strictEqual(error.code, "connection-failed");
		assert.strictEqual(error.field, "oAuthUrl");
		assert.deepStrictEqual(clusterRequests, []);
	});

	test("rejected client credentials are unauthorized", async () => {
		const error = await topologyError(rejectingTokenUrl);

		assert.strictEqual(error.code, "unauthorized");
		assert.deepStrictEqual(clusterRequests, []);
	});

	test("a deployment with an unreachable token endpoint reports the OAuth URL", async () => {
		const project = mkdtempSync(join(tmpdir(), "c8ctl-token-deploy-"));
		writeFileSync(
			join(project, "process.bpmn"),
			'<?xml version="1.0" encoding="UTF-8"?>\n<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Definitions_1">\n  <bpmn:process id="Process_1" isExecutable="true" />\n</bpmn:definitions>\n',
		);
		clusterRequests.length = 0;

		try {
			const error = await errorOf(
				deploy({ target: oauthCluster(closedTokenUrl), paths: [project] }, ctx),
			);

			assert.strictEqual(error.code, "connection-failed");
			assert.strictEqual(error.field, "oAuthUrl");
			assert.match(error.message, /Cannot reach the OAuth token endpoint/);
			assert.strictEqual(error.cause, undefined);
			assert.deepStrictEqual(clusterRequests, []);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});
});
