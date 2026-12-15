/**
 * `list secrets` against a local server that lists two secret references.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const REFERENCES = ["camunda.secrets.API_KEY", "camunda.secrets.db-password"];

let requests: { method: string; url: string; body: string }[] = [];
let server: Server;
let baseUrl = "";

before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			requests.push({ method: req.method ?? "", url: req.url ?? "", body });
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ references: REFERENCES }));
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test("list secrets lists every reference the cluster returns", async () => {
	requests = [];

	const result = await c8WithEnv(
		{ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_AUTH_STRATEGY: "NONE" },
		"--json",
		"list",
		"secrets",
	);

	assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
	assert.deepStrictEqual(JSON.parse(result.stdout), [
		{ Reference: "camunda.secrets.API_KEY" },
		{ Reference: "camunda.secrets.db-password" },
	]);
	assert.deepStrictEqual(
		requests.map(({ method, url, body }) => [method, url, JSON.parse(body)]),
		[["POST", "/v2/secrets/list", {}]],
	);
});
