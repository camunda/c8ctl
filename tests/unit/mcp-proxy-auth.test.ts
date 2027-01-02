/**
 * Unit tests for MCP proxy authentication fetch wrapper
 */

import assert from "node:assert";
import { afterEach, before, beforeEach, describe, test } from "node:test";
import {
	createClientFromConfig,
	loadClusterSdk,
} from "../../src/core/client.ts";
import type { Logger } from "../../src/core/logger.ts";
import { createCamundaFetch } from "../../src/utils/command-local/mcp-proxy-helpers.ts";
import { makeMockClient, makeMockLogger } from "../utils/mocks.ts";

describe("createCamundaFetch", () => {
	// core/client.ts does not import the SDK itself.
	before(() => loadClusterSdk());

	let originalFetch: typeof fetch;
	let mockLogger: Logger;

	beforeEach(() => {
		originalFetch = global.fetch;
		mockLogger = makeMockLogger();
	});

	afterEach(() => {
		global.fetch = originalFetch;
	});

	test("injects auth headers from CamundaClient", async () => {
		let capturedHeaders: Headers | undefined;

		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({
				Authorization: "Bearer test-token",
				"X-Custom-Header": "custom-value",
			}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			capturedHeaders = new Headers(init?.headers);
			return new Response("success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		await customFetch("http://test.com/api", {});

		assert.ok(capturedHeaders, "Headers should be captured");
		assert.strictEqual(
			capturedHeaders?.get("Authorization"),
			"Bearer test-token",
		);
		assert.strictEqual(capturedHeaders?.get("X-Custom-Header"), "custom-value");
	});

	test("sends a profile's saved custom headers through the client's fetch", async () => {
		let captured: Headers | undefined;
		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			captured =
				_input instanceof Request ? _input.headers : new Headers(init?.headers);
			return new Response("ok", { status: 200 });
		};
		const client = createClientFromConfig(
			{ baseUrl: "http://127.0.0.1:9/v2", headers: { "X-Api-Key": "saved" } },
			{ env: {} },
		);
		const customFetch = createCamundaFetch(client, mockLogger);
		await customFetch("http://127.0.0.1:9/mcp/cluster", {});
		assert.strictEqual(captured?.get("X-Api-Key"), "saved");
	});

	test("merges auth headers with existing request headers", async () => {
		let capturedHeaders: Headers | undefined;

		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({ Authorization: "Bearer test-token" }),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			capturedHeaders = new Headers(init?.headers);
			return new Response("success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		await customFetch("http://test.com/api", {
			headers: { "Content-Type": "application/json" },
		});

		assert.ok(capturedHeaders);
		assert.strictEqual(
			capturedHeaders?.get("Authorization"),
			"Bearer test-token",
		);
		assert.strictEqual(
			capturedHeaders?.get("Content-Type"),
			"application/json",
		);
	});

	test("retries request on 401 with fresh token", async () => {
		let callCount = 0;
		let authRefreshCalled = false;

		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({
				Authorization:
					callCount === 0 ? "Bearer expired-token" : "Bearer fresh-token",
			}),
			forceAuthRefresh: async () => {
				authRefreshCalled = true;
			},
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			const headers = new Headers(init?.headers);
			const authHeader = headers?.get("Authorization");

			if (callCount === 0) {
				callCount++;
				return new Response("Unauthorized", { status: 401 });
			}

			// Second call should have fresh token
			assert.strictEqual(authHeader, "Bearer fresh-token");
			return new Response("Success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		const response = await customFetch("http://test.com/api", {});

		assert.strictEqual(response.status, 200);
		assert.ok(authRefreshCalled, "forceAuthRefresh should be called");
		assert.strictEqual(callCount, 1, "Should retry once");
	});

	test("converts AbortError to descriptive timeout error", async () => {
		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			_init?: RequestInit,
		) => {
			const error = new Error("The operation was aborted");
			error.name = "AbortError";
			throw error;
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger, 5000);

		await assert.rejects(
			async () => await customFetch("http://test.com/api", {}),
			(error: Error) => {
				assert.strictEqual(error.message, "Request timeout after 5000ms");
				return true;
			},
		);
	});

	test("converts ECONNREFUSED to descriptive connection error", async () => {
		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			_init?: RequestInit,
		) => {
			const error = new Error("fetch failed", {
				cause: { code: "ECONNREFUSED" },
			});
			throw error;
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);

		await assert.rejects(
			async () => await customFetch("http://unreachable:9999/api", {}),
			(error: Error) => {
				assert.match(error.message, /Connection refused/);
				assert.match(error.message, /http:\/\/unreachable:9999\/api/);
				assert.match(
					error.message,
					/Please verify the server is running and accessible/,
				);
				return true;
			},
		);
	});

	test("redacts credentials and query token in ECONNREFUSED error message", async () => {
		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			_init?: RequestInit,
		) => {
			throw new Error("fetch failed", {
				cause: { code: "ECONNREFUSED" },
			});
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);

		await assert.rejects(
			async () =>
				await customFetch(
					"http://u:s3cretPw@unreachable:9999/custom?tok=qTok123",
					{},
				),
			(error: Error) => {
				assert.ok(!error.message.includes("s3cretPw"), error.message);
				assert.ok(!error.message.includes("qTok123"), error.message);
				assert.match(
					error.message,
					/http:\/\/\*\*\*@unreachable:9999\/custom\?<redacted>/,
				);
				return true;
			},
		);
	});

	test("preserves other errors unchanged", async () => {
		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		const customError = new Error("Custom network error");

		global.fetch = async (
			_input: string | URL | Request,
			_init?: RequestInit,
		) => {
			throw customError;
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);

		await assert.rejects(
			async () => await customFetch("http://test.com/api", {}),
			(error: Error) => {
				assert.strictEqual(error, customError);
				return true;
			},
		);
	});

	test("merges abort signals from init and timeout", async () => {
		let capturedSignal: AbortSignal | null | undefined;

		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			capturedSignal = init?.signal;
			return new Response("success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		const externalController = new AbortController();

		await customFetch("http://test.com/api", {
			signal: externalController.signal,
		});

		assert.ok(capturedSignal, "Signal should be captured");
		// The signal should be present (merged from both sources)
	});

	test("uses timeout signal when no external signal provided", async () => {
		let capturedSignal: AbortSignal | null | undefined;

		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			capturedSignal = init?.signal;
			return new Response("success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		await customFetch("http://test.com/api", {});

		assert.ok(capturedSignal, "Timeout signal should be present");
	});

	test("handles 401 retry with existing request headers", async () => {
		let callCount = 0;
		let firstCallHeaders: Headers | undefined;
		let secondCallHeaders: Headers | undefined;

		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({
				Authorization:
					callCount === 0 ? "Bearer expired-token" : "Bearer fresh-token",
			}),
			forceAuthRefresh: async () => {},
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			const headers = new Headers(init?.headers);

			if (callCount === 0) {
				firstCallHeaders = headers;
				callCount++;
				return new Response("Unauthorized", { status: 401 });
			}

			secondCallHeaders = headers;
			return new Response("Success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		await customFetch("http://test.com/api", {
			headers: { "Content-Type": "application/json" },
		});

		assert.ok(firstCallHeaders);
		assert.ok(secondCallHeaders);
		assert.strictEqual(
			firstCallHeaders?.get("Content-Type"),
			"application/json",
		);
		assert.strictEqual(
			secondCallHeaders?.get("Content-Type"),
			"application/json",
		);
		assert.strictEqual(
			secondCallHeaders?.get("Authorization"),
			"Bearer fresh-token",
		);
	});

	test("respects custom timeout value", async () => {
		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			init?: RequestInit,
		) => {
			// Simulate slow response - wait for abort signal
			return new Promise((resolve, reject) => {
				const timeout = setTimeout(() => {
					resolve(new Response("success", { status: 200 }));
				}, 500);

				init?.signal?.addEventListener("abort", () => {
					clearTimeout(timeout);
					const error = new Error("The operation was aborted");
					error.name = "AbortError";
					reject(error);
				});
			});
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger, 100);

		await assert.rejects(
			async () => await customFetch("http://test.com/api", {}),
			(error: Error) => {
				assert.strictEqual(error.message, "Request timeout after 100ms");
				return true;
			},
		);
	});

	test("a cancelled request refreshes no token and is no timeout", async () => {
		const calls: string[] = [];
		const client = makeMockClient({
			getAuthHeaders: async () => {
				calls.push("headers");
				return {};
			},
			forceAuthRefresh: async () => {
				calls.push("refresh");
				return undefined;
			},
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});
		const controller = new AbortController();
		global.fetch = async () => {
			calls.push("send");
			controller.abort();
			return new Response("Unauthorized", { status: 401 });
		};
		const send = createCamundaFetch(client, mockLogger);
		const init = { signal: controller.signal };
		const isAbort = { name: "AbortError" };

		// Cancelled as the 401 arrives.
		await assert.rejects(send("http://test.com/api", init), isAbort);
		assert.deepStrictEqual(calls, ["headers", "send"]);

		// Cancelled before it starts.
		calls.length = 0;
		await assert.rejects(send("http://test.com/api", init), isAbort);
		assert.deepStrictEqual(calls, []);
	});

	test("clears timeout on successful response", async () => {
		const mockCamundaClient = makeMockClient({
			getAuthHeaders: async () => ({}),
			getConfig: () => ({ restAddress: "http://localhost:8080" }),
		});

		global.fetch = async (
			_input: string | URL | Request,
			_init?: RequestInit,
		) => {
			return new Response("success", { status: 200 });
		};

		const customFetch = createCamundaFetch(mockCamundaClient, mockLogger);
		const response = await customFetch("http://test.com/api", {});

		assert.strictEqual(response.status, 200);
		// If timeout wasn't cleared, it might cause issues
		// This test mainly ensures no errors are thrown
	});
});
