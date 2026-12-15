/**
 * CLI behavioural tests for `delete pd --processDefinitionId` against a local
 * capturing server: confirmation, deletion of every paged match, tenant and
 * version filters, and reporting of partial failures.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";
import { asRecord } from "../utils/guards.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

type Captured = { method: string; url: string; body: Record<string, unknown> };

const KEYS = ["2251799813685001", "2251799813685002", "2251799813685003"];
let requests: Captured[] = [];
let failKey: string | undefined;
let goneKey: string | undefined;
let server: Server;
let baseUrl = "";

function pd(key: string, index: number) {
	return {
		processDefinitionKey: key,
		processDefinitionId: "order-process",
		version: index + 1,
		tenantId: "<default>",
		name: "Order",
	};
}

before(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = raw ? JSON.parse(raw) : {};
			const url = req.url ?? "";
			requests.push({ method: req.method ?? "", url, body });
			res.setHeader("content-type", "application/json");
			if (url.endsWith("/process-definitions/search")) {
				// Two pages: the first two matches, then the third.
				const second = Boolean(body.page?.after);
				const items = second
					? [pd(KEYS[2], 2)]
					: [pd(KEYS[0], 0), pd(KEYS[1], 1)];
				res.end(
					JSON.stringify({
						items,
						page: { totalItems: 3, endCursor: second ? "c2" : "c1" },
					}),
				);
				return;
			}
			const match = url.match(/\/resources\/(\d+)\/deletion$/);
			if (match) {
				if (match[1] === goneKey) {
					res.statusCode = 404;
					res.setHeader("content-type", "application/problem+json");
					res.end(
						JSON.stringify({
							type: "about:blank",
							title: "NOT_FOUND",
							status: 404,
							detail: "no resource found",
						}),
					);
					return;
				}
				if (match[1] === failKey) {
					res.statusCode = 500;
					res.setHeader("content-type", "application/problem+json");
					res.end(
						JSON.stringify({
							type: "about:blank",
							title: "INTERNAL",
							status: 500,
							detail: "boom",
						}),
					);
					return;
				}
				res.end(
					JSON.stringify({
						resourceKey: match[1],
						batchOperation: body.deleteHistory
							? {
									batchOperationKey: `9${match[1]}`,
									batchOperationType: "DELETE_PROCESS_INSTANCE",
								}
							: null,
					}),
				);
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
	requests = [];
	failKey = undefined;
	goneKey = undefined;
});

function run(env: Record<string, string>, ...args: string[]) {
	return c8WithEnv(
		{ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_AUTH_STRATEGY: "NONE", ...env },
		"delete",
		"pd",
		"--processDefinitionId",
		"order-process",
		...args,
	);
}

const deletions = () =>
	requests.filter((r) => r.url.endsWith("/deletion")).map((r) => r.url);
const searches = () =>
	requests.filter((r) => r.url.endsWith("/process-definitions/search"));

describe("delete pd --processDefinitionId against a server", () => {
	test("refuses without --yes in a non-interactive session and deletes nothing", async () => {
		const result = await run({});

		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /Pass --yes to confirm/);
		assert.deepStrictEqual(deletions(), []);
	});

	test("--yes deletes every match across pages", async () => {
		const result = await run({}, "--yes");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(searches().length, 2);
		assert.deepStrictEqual(
			deletions().map((u) => u.match(/resources\/(\d+)\//)?.[1]),
			KEYS,
		);
	});

	test("sends explicit --tenantId and --version in the search filter", async () => {
		const result = await run({}, "--yes", "--tenantId", "t1", "--version", "2");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const filter = asRecord(searches()[0].body.filter, "filter");
		assert.strictEqual(filter.tenantId, "t1");
		assert.strictEqual(filter.version, 2);
		assert.strictEqual(filter.processDefinitionId, "order-process");
	});

	test("uses the active tenant when --tenantId is not given", async () => {
		const result = await run(
			{ CAMUNDA_DEFAULT_TENANT_ID: "active-t" },
			"--yes",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const filter = asRecord(searches()[0].body.filter, "filter");
		assert.strictEqual(filter.tenantId, "active-t");
	});

	test("a failed deletion reports the deleted keys and the failed key", async () => {
		failKey = KEYS[1];
		const result = await run({}, "--yes");

		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, new RegExp(`key ${KEYS[1]}`));
		assert.match(
			result.stderr,
			new RegExp(`Already deleted \\(1\\): ${KEYS[0]}`),
		);
		assert.match(result.stderr, /Not attempted: 1/);
		assert.strictEqual(deletions().length, 2);
	});

	test("an already-deleted version is reported and does not stop the others (#1272)", async () => {
		goneKey = KEYS[1];
		const result = await run({}, "--yes");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.deepStrictEqual(
			deletions().map((u) => u.match(/resources\/(\d+)\//)?.[1]),
			KEYS,
		);
		assert.match(result.stdout, /already deleted/);
	});

	test("a failure after an already-deleted version counts only real deletions", async () => {
		goneKey = KEYS[0];
		failKey = KEYS[1];
		const result = await run({}, "--yes");

		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /No process definitions were deleted/);
		assert.match(result.stderr, /Not attempted: 1/);
	});

	test("a failed deletion keeps the typed error code and problem in --json stderr", async () => {
		failKey = KEYS[1];
		const result = await run({}, "--yes");

		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /"code"\s*:\s*"/);
		assert.match(result.stderr, /"detail"\s*:\s*"boom"/);
	});

	test("--deleteHistory reports each history cleanup batch operation key", async () => {
		const result = await run({}, "--yes", "--deleteHistory");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		for (const key of KEYS) assert.match(result.stdout, new RegExp(`9${key}`));
	});

	test("a failed deletion lists the cleanup keys of completed deletions", async () => {
		failKey = KEYS[1];
		const result = await run({}, "--yes", "--deleteHistory");

		assert.notStrictEqual(result.status, 0);
		assert.match(
			result.stderr,
			new RegExp(`History cleanup batch operations: ${KEYS[0]}: 9${KEYS[0]}`),
		);
	});

	test("delete pd <key> --deleteHistory reports the cleanup key", async () => {
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: baseUrl, CAMUNDA_AUTH_STRATEGY: "NONE" },
			"delete",
			"pd",
			KEYS[0],
			"--deleteHistory",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(
			`${result.stdout}${result.stderr}`,
			new RegExp(`history cleanup batch operation 9${KEYS[0]}`),
		);
	});
});
