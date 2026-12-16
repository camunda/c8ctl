/**
 * `list` commands apply their case-insensitive filters to the results, and
 * before `--limit` (https://github.com/camunda/c8ctl/issues/1245).
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { isRecord } from "../../src/core/index.ts";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const PAGE_SIZE = 3;
let calls = 0;
let server: Server;
let baseUrl = "";

/** Only odd items match the case-insensitive filters below. */
function item(index: number) {
	const key = `22517998136850${String(index).padStart(2, "0")}`;
	const odd = index % 2 === 1;
	return {
		jobKey: key,
		userTaskKey: key,
		incidentKey: key,
		processInstanceKey: key,
		processDefinitionKey: key,
		processDefinitionId: odd ? "ORDER" : "invoice",
		assignee: odd ? "ALICE" : "bob",
		type: odd ? "PAYMENT" : "mail",
		errorMessage: odd ? "BOOM" : "fine",
		state: "ACTIVE",
		tenantId: "<default>",
	};
}

before(async () => {
	server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const first = calls++ * PAGE_SIZE;
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					items: Array.from({ length: PAGE_SIZE }, (_, i) => item(first + i)),
					page: { totalItems: 30, endCursor: `cursor-${calls}` },
				}),
			);
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("list filters apply to results before --limit", () => {
	for (const [resource, flag] of [
		["jobs", "--itype=payment"],
		["ut", "--iassignee=alice"],
		["inc", "--ierrorMessage=boom"],
		["inc", "--iid=order"],
	] as const) {
		test(`list ${resource} ${flag} --limit=2 returns two matches`, async () => {
			calls = 0;
			const result = await c8WithEnv(
				{ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_AUTH_STRATEGY: "NONE" },
				"--json",
				"list",
				resource,
				flag,
				"--limit=2",
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			const output: unknown = JSON.parse(result.stdout);
			assert.ok(Array.isArray(output), `stdout: ${result.stdout}`);
			assert.strictEqual(output.length, 2);
			// Only odd-keyed items match, so every row has an odd key.
			for (const row of output) {
				const key = isRecord(row) ? row.Key : undefined;
				assert.match(String(key), /[13579]$/, JSON.stringify(row));
			}
		});
	}
});
