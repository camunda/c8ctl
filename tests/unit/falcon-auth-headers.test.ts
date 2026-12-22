/**
 * The Falcon job-stream socket authenticates with the client's
 * `getAuthHeaders()`, not through the REST fetch, so a profile's custom
 * headers must be part of `getAuthHeaders()` for Falcon to authenticate
 * like REST does.
 */

import assert from "node:assert";
import { before, describe, test } from "node:test";
import {
	createClientFromConfig,
	loadClusterSdk,
} from "../../src/core/client.ts";

describe("custom profile headers reach getAuthHeaders (Falcon)", () => {
	// core/client.ts does not import the SDK itself (#1651).
	before(() => loadClusterSdk());

	test("includes custom headers", async () => {
		const client = createClientFromConfig(
			{
				baseUrl: "http://localhost:8080/v2",
				headers: { "X-Api-Key": "k1", "X-Tenant-Route": "blue" },
			},
			{ env: {} },
		);
		const headers = await client.getAuthHeaders();
		assert.strictEqual(headers["X-Api-Key"], "k1");
		assert.strictEqual(headers["X-Tenant-Route"], "blue");
	});

	test("custom headers replace Authorization case-insensitively", async () => {
		const client = createClientFromConfig(
			{
				baseUrl: "http://localhost:8080/v2",
				username: "demo",
				password: "demo",
				headers: { authorization: "Gateway abc" },
			},
			{ env: {} },
		);
		const headers = await client.getAuthHeaders();
		const auth = Object.entries(headers).filter(
			([k]) => k.toLowerCase() === "authorization",
		);
		assert.deepStrictEqual(auth, [["authorization", "Gateway abc"]]);
	});

	test("a profile without custom headers keeps the SDK's headers", async () => {
		const client = createClientFromConfig(
			{ baseUrl: "http://localhost:8080/v2", username: "u", password: "p" },
			{ env: {} },
		);
		const headers = await client.getAuthHeaders();
		assert.match(String(headers.Authorization), /^Basic /);
	});
});
