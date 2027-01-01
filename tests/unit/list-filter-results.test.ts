/**
 * `list pd --iid/--iname` and `list pi --iid` filter the results c8ctl
 * fetches, case-insensitively, across every page, and apply `--limit` to the
 * matches. A local server serves three pages with mixed-case matches
 * and non-matches on each page.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const PAGE_SIZE = 3;
const TOTAL = 9;

let requests: Record<string, unknown>[] = [];
let server: Server;
let baseUrl = "";

/** Items 0..8: ID alternates ORDER-process / order-PROCESS / invoice. */
function item(index: number) {
	const key = `22517998136850${String(index).padStart(2, "0")}`;
	const id = ["ORDER-process", "order-PROCESS", "invoice"][index % 3];
	return {
		processInstanceKey: key,
		processDefinitionKey: key,
		processDefinitionId: id,
		name: index % 2 === 0 ? "Order Flow" : "other",
		version: index,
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
			const count = Math.max(0, Math.min(PAGE_SIZE, TOTAL - first));
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					items: Array.from({ length: count }, (_, i) => item(first + i)),
					page: { totalItems: TOTAL, endCursor: `cursor-${requests.length}` },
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

async function list(...args: string[]): Promise<Record<string, unknown>[]> {
	const result = await c8WithEnv(
		{ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_AUTH_STRATEGY: "NONE" },
		"--json",
		"list",
		...args,
	);
	assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
	const output: unknown = JSON.parse(result.stdout);
	assert.ok(Array.isArray(output), `stdout: ${result.stdout}`);
	return output;
}

function keys(items: Record<string, unknown>[], field: string): string[] {
	return items.map((i) => String(i[field])).sort();
}

describe("list filters c8ctl applies itself", () => {
	test("list pi --iid matches mixed case across pages", async () => {
		const items = await list("pi", "--iid", "order-process");
		assert.strictEqual(requests.length, 3);
		assert.deepStrictEqual(
			keys(items, "Key"),
			[0, 1, 3, 4, 6, 7].map((i) => item(i).processInstanceKey).sort(),
		);
	});

	test("list pi --iid --limit limits the matches, not the fetched items", async () => {
		const items = await list("pi", "--iid", "ORDER-PROCESS", "--limit", "4");
		assert.strictEqual(items.length, 4);
		for (const i of items) {
			assert.match(String(i["Process ID"]), /^order-process$/i);
		}
	});

	test("list pd --iid matches mixed case across pages", async () => {
		const items = await list("pd", "--iid", "Order-Process");
		// The total of a latest-version search is not reliable, so c8ctl reads
		// on until a page is empty.
		assert.strictEqual(requests.length, 4);
		assert.deepStrictEqual(
			keys(items, "Key"),
			[0, 1, 3, 4, 6, 7].map((i) => item(i).processDefinitionKey).sort(),
		);
	});

	test("list pd combines --iid and --iname", async () => {
		const items = await list(
			"pd",
			"--iid",
			"order-process",
			"--iname",
			"ORDER FLOW",
		);
		assert.deepStrictEqual(
			keys(items, "Key"),
			[0, 4, 6].map((i) => item(i).processDefinitionKey).sort(),
		);
	});

	test("list pd --iname --limit limits the matches, not the fetched items", async () => {
		const items = await list("pd", "--iname", "order flow", "--limit", "3");
		assert.strictEqual(items.length, 3);
		for (const i of items) assert.strictEqual(i.Name, "Order Flow");
	});
});
