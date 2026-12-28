/**
 * `truncateValues` reaches the request actually sent. A `--dry-run` preview
 * shows no query (`displayRequestUrl`), so the parameter is checked on the
 * wire.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const sent: string[] = [];
let server: Server;
let baseUrl = "";

before(async () => {
	server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			sent.push(req.url ?? "");
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ items: [], page: { totalItems: 0 } }));
		});
	});
	baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function sentUrl(...args: string[]): Promise<string | undefined> {
	sent.length = 0;
	const result = await c8WithEnv(
		{
			CAMUNDA_BASE_URL: baseUrl,
			CAMUNDA_AUTH_STRATEGY: "NONE",
			CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: "1",
			CAMUNDA_SDK_VALIDATION: "none",
		},
		...args,
	);
	assert.equal(result.status, 0, `stderr: ${result.stderr}`);
	return sent.find((u) => u.includes("/search"));
}

describe("truncateValues on the request sent", () => {
	test("search cluster-variables truncates by default", async () => {
		assert.equal(
			await sentUrl("search", "cluster-variables", "--json"),
			"/v2/cluster-variables/search?truncateValues=true",
		);
	});
	test("search cluster-variables --fullValue does not truncate", async () => {
		assert.equal(
			await sentUrl("search", "cluster-variables", "--fullValue", "--json"),
			"/v2/cluster-variables/search?truncateValues=false",
		);
	});
	test("search variables truncates by default", async () => {
		assert.equal(
			await sentUrl("search", "vars", "--name", "orderId", "--json"),
			"/v2/variables/search?truncateValues=true",
		);
	});
});
