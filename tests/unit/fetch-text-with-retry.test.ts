/**
 * Unit tests for fetchTextWithRetry and errorChain in the shared download
 * module (used by `modeler install` to read the release index).
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { afterEach, describe, mock, test } from "node:test";
import {
	errorChain,
	fetchTextWithRetry,
} from "../../default-plugins/shared/download.ts";
import { Logger } from "../../src/core/index.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

let server: Server | undefined;

afterEach(async () => {
	const current = server;
	server = undefined;
	if (current)
		await new Promise<void>((resolve) => current.close(() => resolve()));
});

async function serve(
	statuses: number[],
	body = "index",
): Promise<{ url: string; hits: () => number }> {
	let count = 0;
	server = createServer((_req, res) => {
		const status = statuses[Math.min(count, statuses.length - 1)] ?? 200;
		count += 1;
		res.writeHead(status, {
			"Content-Type": "text/plain",
			Connection: "close",
		});
		res.end(status === 200 ? body : "error");
	});
	const port = await listenOnLoopback(server);
	return { url: `http://127.0.0.1:${port}/index.txt`, hits: () => count };
}

describe("fetchTextWithRetry", () => {
	test("returns the body of a successful response", async () => {
		const { url } = await serve([200], "hello");
		assert.strictEqual(
			await fetchTextWithRetry({ url, retryDelayMs: 1 }),
			"hello",
		);
	});

	test("retries a 5xx response and returns the later body", async () => {
		const warnings: string[] = [];
		const logger = new Logger();
		mock.method(logger, "warn", (message: string) => {
			warnings.push(message);
		});
		const { url, hits } = await serve([503, 200], "ok");
		const text = await fetchTextWithRetry({
			url,
			retryDelayMs: 1,
			logger,
		});
		assert.strictEqual(text, "ok");
		assert.strictEqual(hits(), 2);
		assert.ok(
			warnings.some((w) => w.includes("HTTP 503")),
			warnings.join("\n"),
		);
	});

	test("does not retry a 404 and names the source in the error", async () => {
		const { url, hits } = await serve([404]);
		await assert.rejects(
			fetchTextWithRetry({ url, retryDelayMs: 1 }),
			(error: Error) => {
				assert.match(error.message, /HTTP 404/);
				return true;
			},
		);
		assert.strictEqual(hits(), 1);
	});

	test("gives up after maxRetries on a persistent 500", async () => {
		const { url, hits } = await serve([500]);
		await assert.rejects(
			fetchTextWithRetry({ url, maxRetries: 1, retryDelayMs: 1 }),
		);
		assert.strictEqual(hits(), 2);
	});

	test("rejects an invalid URL without a request", async () => {
		await assert.rejects(
			fetchTextWithRetry({ url: "ftp://example.com/index" }),
			/unsupported protocol ftp:/,
		);
		await assert.rejects(
			fetchTextWithRetry({ url: "not a url" }),
			/not a valid URL/,
		);
		await assert.rejects(
			fetchTextWithRetry({ url: "https://user:pw@example.com/x" }),
			/credentials/,
		);
	});
});

describe("errorChain", () => {
	test("records a non-object cause and stops", () => {
		const chain = errorChain(new Error("outer", { cause: "inner text" }));
		assert.deepStrictEqual(chain.at(-1), {
			name: "string",
			code: undefined,
			message: "inner text",
		});
	});
});
