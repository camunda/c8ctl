/**
 * CLI behavioural tests for message commands.
 *
 * These tests exercise the full dispatch path by spawning the CLI
 * as a subprocess with --dry-run. They verify that CLI flags flow
 * correctly through index.ts dispatch → validation → handler → JSON output.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { c8, c8WithEnv, parseJson } from "../utils/cli.ts";
import { asRecord, getUrl, isRecord } from "../utils/guards.ts";
import { asyncSpawn } from "../utils/spawn.ts";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.ts");

interface RecordedRequest {
	method: string | undefined;
	url: string | undefined;
	body: unknown;
}

/**
 * Start a mock Camunda REST server that records every request and answers
 * with the given status and JSON body.
 */
async function startMockServer(
	status: number,
	responseBody: unknown,
): Promise<{
	url: string;
	requests: RecordedRequest[];
	close: () => Promise<void>;
}> {
	const requests: RecordedRequest[] = [];
	const server: Server = createServer(
		(req: IncomingMessage, res: ServerResponse) => {
			let raw = "";
			req.on("data", (chunk) => {
				raw += chunk;
			});
			req.on("end", () => {
				requests.push({
					method: req.method,
					url: req.url,
					body: raw ? JSON.parse(raw) : undefined,
				});
				res.writeHead(status, {
					"Content-Type":
						status >= 400 ? "application/problem+json" : "application/json",
				});
				res.end(JSON.stringify(responseBody));
			});
		},
	);
	await new Promise<void>((done, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => done());
	});
	const addr = server.address();
	if (!isRecord(addr) || typeof addr.port !== "number") {
		throw new Error("mock server has no port");
	}
	return {
		url: `http://127.0.0.1:${addr.port}/v2`,
		requests,
		close: () => new Promise<void>((done) => server.close(() => done())),
	};
}

/** Spawn the CLI against a mock server in JSON output mode. */
async function c8WithMockServer(
	mockBaseUrl: string,
	...args: string[]
): ReturnType<typeof asyncSpawn> {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-messages-mock-"));
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({ outputMode: "json" }),
	);
	try {
		return await asyncSpawn(
			"node",
			["--experimental-strip-types", CLI, ...args],
			{
				env: {
					PATH: process.env.PATH,
					CAMUNDA_BASE_URL: mockBaseUrl,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
				},
			},
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

// ─── publish message ─────────────────────────────────────────────────────────

describe("CLI behavioural: publish message", () => {
	test("--dry-run emits POST to /messages/publication", async () => {
		const result = await c8("publish", "message", "--dry-run", "my-message");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);

		assert.strictEqual(out.dryRun, true);
		assert.strictEqual(out.method, "POST");
		assert.ok(getUrl(out).includes("/messages/publication"));

		const body = asRecord(out.body, "dry-run body");
		assert.strictEqual(body.name, "my-message");
	});

	test("--dry-run includes correlationKey", async () => {
		const result = await c8(
			"publish",
			"msg",
			"--dry-run",
			"my-message",
			"--correlationKey",
			"order-123",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const body = asRecord(parseJson(result).body, "dry-run body");
		assert.strictEqual(body.correlationKey, "order-123");
	});

	test("--dry-run includes variables when provided", async () => {
		const result = await c8(
			"publish",
			"msg",
			"--dry-run",
			"my-message",
			"--variables",
			'{"orderId":"123"}',
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const body = asRecord(parseJson(result).body, "dry-run body");
		assert.deepStrictEqual(body.variables, { orderId: "123" });
	});

	test("--dry-run includes timeToLive when provided", async () => {
		const result = await c8(
			"publish",
			"msg",
			"--dry-run",
			"my-message",
			"--timeToLive",
			"60000",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const body = asRecord(parseJson(result).body, "dry-run body");
		assert.strictEqual(body.timeToLive, 60000);
	});

	test("rejects missing message name with exit code 1", async () => {
		const result = await c8("publish", "msg");

		assert.strictEqual(result.status, 1);
		assert.ok(
			result.stderr.includes("Message name required"),
			`stderr: ${result.stderr}`,
		);
	});
});

// ─── correlate message ───────────────────────────────────────────────────────

describe("CLI behavioural: correlate message", () => {
	// correlate sends the correlation request (correlateMessage), so its
	// preview shows that request.
	test("--dry-run emits POST to /messages/correlation", async () => {
		const result = await c8(
			"correlate",
			"message",
			"--dry-run",
			"my-message",
			"--correlationKey",
			"order-123",
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const out = parseJson(result);

		assert.strictEqual(out.dryRun, true);
		assert.strictEqual(out.method, "POST");
		assert.ok(getUrl(out).endsWith("/messages/correlation"));

		const body = asRecord(out.body, "dry-run body");
		assert.strictEqual(body.name, "my-message");
	});

	test("--dry-run includes correlationKey and variables", async () => {
		const result = await c8(
			"correlate",
			"msg",
			"--dry-run",
			"my-message",
			"--correlationKey",
			"order-456",
			"--variables",
			'{"status":"done"}',
		);

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const body = asRecord(parseJson(result).body, "dry-run body");
		assert.strictEqual(body.correlationKey, "order-456");
		assert.deepStrictEqual(body.variables, { status: "done" });
	});

	test("rejects missing message name with exit code 1", async () => {
		const result = await c8(
			"correlate",
			"msg",
			"--correlationKey",
			"order-123",
		);

		assert.strictEqual(result.status, 1);
		assert.ok(
			result.stderr.includes("Message name required"),
			`stderr: ${result.stderr}`,
		);
	});

	// Regression guard for #308: `correlationKey` is the motivating defect for
	// framework-boundary required-flag enforcement. Pre-#308 the handler
	// duplicated this check; post-#308 the framework rejects it before the
	// handler runs. This subprocess test proves the index dispatch actually
	// invokes validateFlags for this verb (the class-scoped guard in
	// command-validation.test.ts proves validateFlags itself rejects it).
	test("rejects missing --correlationKey with exit code 1 (#308)", async () => {
		const result = await c8("correlate", "msg", "--dry-run", "my-message");

		assert.strictEqual(result.status, 1);
		assert.ok(
			result.stderr.includes("--correlationKey is required"),
			`stderr: ${result.stderr}`,
		);
	});

	test("sends POST /messages/correlation and renders the correlated instance", async () => {
		const mock = await startMockServer(200, {
			tenantId: "<default>",
			messageKey: "2251799813685300",
			processInstanceKey: "2251799813685249",
		});
		try {
			const result = await c8WithMockServer(
				mock.url,
				"correlate",
				"msg",
				"payment-received",
				"--correlationKey",
				"order-1",
				"--variables",
				'{"amount":5}',
			);
			assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
			assert.strictEqual(mock.requests.length, 1);
			const [req] = mock.requests;
			assert.strictEqual(req.method, "POST");
			assert.ok(
				req.url?.endsWith("/messages/correlation"),
				`expected correlation endpoint, got ${req.url}`,
			);
			const body = asRecord(req.body, "request body");
			assert.strictEqual(body.name, "payment-received");
			assert.strictEqual(body.correlationKey, "order-1");
			assert.deepStrictEqual(body.variables, { amount: 5 });
			assert.strictEqual(body.timeToLive, undefined);
			assert.ok(
				result.stdout.includes("2251799813685249"),
				`expected processInstanceKey in stdout: ${result.stdout}`,
			);
			assert.ok(
				result.stdout.includes("2251799813685300"),
				`expected messageKey in stdout: ${result.stdout}`,
			);
		} finally {
			await mock.close();
		}
	});

	test("maps 404 (no subscription) to an actionable error", async () => {
		const mock = await startMockServer(404, {
			type: "about:blank",
			title: "NOT_FOUND",
			status: 404,
			detail: "no subscription",
		});
		try {
			const result = await c8WithMockServer(
				mock.url,
				"correlate",
				"msg",
				"payment-received",
				"--correlationKey",
				"order-1",
			);
			assert.strictEqual(result.status, 1, `stdout: ${result.stdout}`);
			assert.ok(
				result.stderr.includes("No matching subscription for message"),
				`stderr: ${result.stderr}`,
			);
			assert.ok(
				result.stderr.includes("c8ctl publish message"),
				`stderr: ${result.stderr}`,
			);
			assert.ok(
				result.stderr.includes("--timeToLive"),
				`stderr: ${result.stderr}`,
			);
		} finally {
			await mock.close();
		}
	});

	test("--timeToLive is not a correlate flag and is not sent", async () => {
		const result = await c8(
			"correlate",
			"msg",
			"--dry-run",
			"my-message",
			"--correlationKey",
			"k",
			"--timeToLive",
			"1000",
		);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.ok(
			result.stderr.includes("--timeToLive not recognized"),
			`stderr: ${result.stderr}`,
		);
		const body = asRecord(parseJson(result).body, "dry-run body");
		assert.strictEqual(body.timeToLive, undefined);
	});
});

// ─── invalid key positionals ─────────────────────────────────────────────────

describe("CLI behavioural: non-numeric key positionals", () => {
	test("text mode prints a concise message without a stack trace", async () => {
		const result = await c8WithEnv(
			{ C8CTL_OUTPUT_MODE: "text" },
			"cancel",
			"pi",
			"abc",
			"--dry-run",
		);
		assert.strictEqual(result.status, 1, `stderr: ${result.stderr}`);
		assert.ok(!result.stderr.trim().startsWith("{"), result.stderr);
		assert.ok(!result.stderr.includes('"stack"'), result.stderr);
		assert.ok(
			result.stderr.includes(
				"Invalid process instance key 'abc': it must be a number",
			),
			result.stderr,
		);
		assert.ok(!result.stderr.includes("Unexpected error"), result.stderr);
		assert.ok(!/\n\s+at /.test(result.stderr), result.stderr);
	});

	test("job key is named in the message", async () => {
		const result = await c8("complete", "job", "abc", "--dry-run");
		assert.strictEqual(result.status, 1, `stderr: ${result.stderr}`);
		assert.ok(
			result.stderr.includes("Invalid job key 'abc': it must be a number"),
			result.stderr,
		);
	});

	test("JSON mode reports the invalid-input code", async () => {
		const result = await c8("cancel", "pi", "abc", "--dry-run", "--json");
		assert.strictEqual(result.status, 1, `stderr: ${result.stderr}`);
		const line = result.stderr
			.split("\n")
			.find((l) => l.trim().startsWith("{"));
		assert.ok(line, result.stderr);
		const out = JSON.parse(line);
		assert.strictEqual(out.status, "error");
		assert.strictEqual(out.code, "invalid-input");
	});

	test("--verbose surfaces the raw validator error", async () => {
		const result = await c8("cancel", "pi", "abc", "--dry-run", "--verbose");
		assert.strictEqual(result.status, 1, `stderr: ${result.stderr}`);
		assert.ok(!result.stderr.includes("it must be a number"), result.stderr);
	});
});
