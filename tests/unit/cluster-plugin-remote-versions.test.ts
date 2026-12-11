/** Unit tests for the cluster plugin (default-plugins/cluster) */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import { plugin } from "../utils/cluster-plugin-test-helpers.ts";
import { mockProcessExit } from "../utils/mocks.ts";

// ---------------------------------------------------------------------------
// listRemoteVersions
// ---------------------------------------------------------------------------

describe("Cluster Plugin – listRemoteVersions", () => {
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		captured = [];
		originalLog = console.log;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		console.log = originalLog;
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("lists versions from remote HTML listing", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				text: async () => `
          <a href="8.6/">8.6</a>
          <a href="8.7/">8.7</a>
          <a href="8.8/">8.8</a>
          <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
          <a href="8.9/">8.9</a>
        `,
			}),
			writable: true,
			configurable: true,
		});

		await plugin.listRemoteVersions();
		const output = captured.join("\n");
		assert.ok(output.includes("8.6"), "Should list version 8.6");
		assert.ok(output.includes("8.8"), "Should list version 8.8");
		assert.ok(output.includes("8.9.0-alpha1"), "Should list alpha version");
		assert.ok(output.includes("Available versions"), "Should have a header");
	});

	test("sorts versions numerically (8.9 before 8.10, alpha2 before alpha10)", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				text: async () => `
          <a href="8.10/">8.10</a>
          <a href="8.9/">8.9</a>
          <a href="8.9.0-alpha10/">8.9.0-alpha10</a>
          <a href="8.9.0-alpha2/">8.9.0-alpha2</a>
        `,
			}),
			writable: true,
			configurable: true,
		});

		await plugin.listRemoteVersions();
		const output = captured.join("\n");
		const alpha2Idx = output.indexOf("8.9.0-alpha2");
		const alpha10Idx = output.indexOf("8.9.0-alpha10");
		const v9Idx =
			output.indexOf("8.9\n") >= 0
				? output.indexOf("8.9\n")
				: output.indexOf("  8.9");
		const v10Idx = output.indexOf("8.10");
		assert.ok(alpha2Idx < alpha10Idx, "alpha2 should appear before alpha10");
		assert.ok(v9Idx < v10Idx, "8.9 should appear before 8.10");
	});

	test("exits with error when network fails", async () => {
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new Error("Network error");
			},
			writable: true,
			configurable: true,
		});

		let exitCalled = false;
		const restoreExit = mockProcessExit(() => {
			exitCalled = true;
		});

		try {
			await assert.rejects(() => plugin.listRemoteVersions(), /exit/);
			assert.ok(exitCalled, "Should exit on network error");
		} finally {
			restoreExit();
		}
	});
});
