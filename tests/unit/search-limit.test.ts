/**
 * Defect class: a `search` resource that ignores `--limit`.
 *
 * `--limit` is a flag of every `search` resource (SEARCH_FLAGS). Each case
 * runs a search with `--limit=1` against a local server that always has more
 * matches than one page, and expects one result from one request.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { COMMAND_REGISTRY } from "../../src/framework/command-registry.ts";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const PAGE_SIZE = 3;

let requests: Record<string, unknown>[] = [];
let server: Server;
let baseUrl = "";

/**
 * An item with the fields the search renderers read. Only odd items match
 * the filters c8ctl applies itself, so a cap before the filter loses matches.
 */
function item(index: number) {
	const key = `22517998136850${String(index).padStart(2, "0")}`;
	const odd = index % 2 === 1;
	return {
		processInstanceKey: key,
		processDefinitionKey: key,
		processDefinitionId: odd ? "ORDER" : "invoice",
		version: index,
		name: odd ? "ORDER_ID" : "total",
		value: odd ? '"Pending"' : '"done"',
		username: `user${index}`,
		assignee: odd ? "ALICE" : "bob",
		type: odd ? "PAYMENT" : "mail",
		errorMessage: odd ? "BOOM" : "fine",
		state: "ACTIVE",
		tenantId: "<default>",
	};
}

before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			requests.push(body ? JSON.parse(body) : {});
			const first = (requests.length - 1) * PAGE_SIZE;
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					items: Array.from({ length: PAGE_SIZE }, (_, i) => item(first + i)),
					page: { totalItems: 250, endCursor: `cursor-${requests.length}` },
				}),
			);
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
	requests = [];
});

async function search(...args: string[]): Promise<unknown[]> {
	const result = await c8WithEnv(
		{ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_AUTH_STRATEGY: "NONE" },
		"--json",
		"search",
		...args,
	);
	assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
	const output: unknown = JSON.parse(result.stdout);
	assert.ok(Array.isArray(output), `stdout: ${result.stdout}`);
	return output;
}

describe("Defect class: a search resource ignores --limit", () => {
	for (const resource of COMMAND_REGISTRY.search.resources) {
		test(`search ${resource} --limit=1 returns one result from one request`, async () => {
			const results = await search(resource, "--limit=1");

			assert.strictEqual(results.length, 1);
			assert.strictEqual(requests.length, 1);
		});
	}
});

describe("search --limit with a filter c8ctl applies itself", () => {
	for (const [resource, flag] of [
		["pi", "--iid=order"],
		["pd", "--iid=order"],
		["ut", "--iassignee=alice"],
		["inc", "--ierrorMessage=boom"],
		["inc", "--errorMessage=BO*"],
		["jobs", "--itype=payment"],
		["vars", "--iname=order_id"],
		["vars", "--ivalue=pending"],
	]) {
		test(`search ${resource} ${flag} --limit=2 limits the matches, not the fetched items`, async () => {
			const results = await search(resource, flag, "--limit=2");

			assert.strictEqual(results.length, 2);
		});
	}
});

test("search pd --limit asks the cluster for the newest definitions first", async () => {
	await search("pd", "--limit=1");

	assert.deepStrictEqual(requests[0].sort, [
		{ field: "version", order: "DESC" },
		{ field: "processDefinitionKey", order: "DESC" },
	]);
});
