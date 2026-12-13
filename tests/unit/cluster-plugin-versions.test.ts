/**
 * Unit tests for the cluster plugin: version resolution, listing, rolling and minor versions, ETag
 */

import assert from "node:assert";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	C8RUN_BINARY,
	installNetworkGuard,
	plugin,
	setFetch,
	withUnreachableDownloadCenter,
} from "../utils/cluster-plugin.ts";
import { mockProcessExit } from "../utils/mocks.ts";

installNetworkGuard();

// ---------------------------------------------------------------------------
// cluster command – version validation (invalid versions → process.exit)
// ---------------------------------------------------------------------------

describe("Cluster Plugin – version validation", () => {
	test("rejects version with path traversal (..)", () => {
		assert.throws(
			() => plugin.validateVersionSpec("../etc/passwd"),
			/Invalid version string/,
			"Should throw for path traversal version",
		);
	});

	test("rejects version with shell metacharacters", () => {
		assert.throws(
			() => plugin.validateVersionSpec("8.8; rm -rf /"),
			/Invalid version string/,
			"Should throw for version with spaces/semicolons",
		);
	});

	test("rejects version with slashes", () => {
		assert.throws(
			() => plugin.validateVersionSpec("8.8/evil"),
			/Invalid version string/,
			"Should throw for version containing slashes",
		);
	});

	test("accepts valid semver-like version strings", () => {
		const validVersions = [
			"8.8",
			"8.9.0",
			"8.9.0-alpha5",
			"8.8.1-rc1",
			"latest",
			"stable",
		];

		for (const version of validVersions) {
			assert.doesNotThrow(
				() => plugin.validateVersionSpec(version),
				`Version "${version}" should not trigger a validation error`,
			);
		}
	});
});

// ---------------------------------------------------------------------------
// readStoredETag / storeETag
// ---------------------------------------------------------------------------

describe("Cluster Plugin – readStoredETag / storeETag", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("readStoredETag returns null when no ETag file exists", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.strictEqual(plugin.readStoredETag(config), null);
	});

	test("storeETag writes and readStoredETag reads back the value", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-value-123"');
		assert.strictEqual(plugin.readStoredETag(config), '"etag-value-123"');
	});

	test("storeETag creates the cache dir if it does not exist", () => {
		const nestedDir = join(tempDir, "nested", "cache");
		const config = { cacheDir: nestedDir, version: "8.8" };
		assert.doesNotThrow(() => plugin.storeETag(config, '"etag"'));
		assert.ok(existsSync(nestedDir), "cache dir should be created");
	});

	test("readStoredETag returns null for empty file", () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		writeFileSync(join(tempDir, "c8run-8.8.etag"), "");
		assert.strictEqual(plugin.readStoredETag(config), null);
	});
});

// ---------------------------------------------------------------------------
// hasNewerVersionAvailable
// ---------------------------------------------------------------------------

describe("Cluster Plugin – hasNewerVersionAvailable", () => {
	let tempDir: string;
	let originalFetch: typeof globalThis.fetch;

	// Minimal stub type matching only what the plugin uses
	type FetchStub = (
		url: string,
		init?: RequestInit,
	) => Promise<{ ok: boolean; headers: { get: (h: string) => string | null } }>;

	function stubFetch(impl: FetchStub) {
		// We must replace globalThis.fetch which is typed as readonly in strict TS;
		// Object.defineProperty allows the replacement without an unsafe cast.
		Object.defineProperty(globalThis, "fetch", {
			value: impl,
			writable: true,
			configurable: true,
		});
	}

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		originalFetch = globalThis.fetch;
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		Object.defineProperty(globalThis, "fetch", {
			value: originalFetch,
			writable: true,
			configurable: true,
		});
	});

	test("returns false and records ETag when no ETag is stored (upgrade scenario)", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		assert.strictEqual(
			plugin.readStoredETag(config),
			null,
			"no ETag stored initially",
		);

		stubFetch(async () => ({
			ok: true,
			headers: { get: (h: string) => (h === "etag" ? '"etag-initial"' : null) },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"should not trigger re-download on first check",
		);
		assert.strictEqual(
			plugin.readStoredETag(config),
			'"etag-initial"',
			"should record the remote ETag for future checks",
		);
	});

	test("returns false when stored ETag matches remote ETag", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => ({
			ok: true,
			headers: { get: (h: string) => (h === "etag" ? '"etag-abc"' : null) },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(result, false, "same ETag means no new version");
	});

	test("asks for the identity encoding, like the download whose ETag was stored", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		// A server with Vary: Accept-Encoding gives the gzip variant another ETag.
		stubFetch(async (_url, init) => {
			const identity =
				new Headers(init?.headers).get("accept-encoding") === "identity";
			return {
				ok: true,
				headers: {
					get: (h: string) =>
						h === "etag"
							? identity
								? '"etag-abc"'
								: 'W/"etag-abc-gzip"'
							: null,
				},
			};
		});

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"the unchanged archive must not be re-downloaded",
		);
	});

	test("returns true when stored ETag differs from remote ETag", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-old"');

		stubFetch(async () => ({
			ok: true,
			headers: { get: (h: string) => (h === "etag" ? '"etag-new"' : null) },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			true,
			"different ETag means new version available",
		);
	});

	test("returns false when network request fails", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => {
			throw new Error("Network error");
		});

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"network failure should not force a re-download",
		);
	});

	test("returns false when server responds with non-OK status", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => ({ ok: false, headers: { get: () => null } }));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"server error should not force a re-download",
		);
	});

	test("returns false when server provides no ETag or Last-Modified", async () => {
		const config = { cacheDir: tempDir, version: "8.8" };
		plugin.storeETag(config, '"etag-abc"');

		stubFetch(async () => ({
			ok: true,
			headers: { get: () => null },
		}));

		const result = await plugin.hasNewerVersionAvailable(config);
		assert.strictEqual(
			result,
			false,
			"no version signal from server should not force re-download",
		);
	});
});

// ---------------------------------------------------------------------------
// parseVersionsFromHtml – dynamic version discovery
// ---------------------------------------------------------------------------

describe("Cluster Plugin – parseVersionsFromHtml", () => {
	test("extracts stable and alpha from a realistic listing", () => {
		// Real-world pattern: 8.7 and 8.8 went GA (have both alpha dirs and X.Y.0/), 8.9 is current alpha
		// Stable = highest minor NOT in the alpha train (8.7/8.8 graduated, 8.9 is alpha-only → stable is 8.8)
		const html = `
      <a href="8.6/">8.6</a>
      <a href="8.6.11/">8.6.11</a>
      <a href="8.7/">8.7</a>
      <a href="8.7.0-alpha5/">8.7.0-alpha5</a>
      <a href="8.7.0/">8.7.0</a>
      <a href="8.8.0-alpha2/">8.8.0-alpha2</a>
      <a href="8.8.0-alpha3/">8.8.0-alpha3</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.8/">8.8</a>
      <a href="8.8.1/">8.8.1</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0-alpha5/">8.9.0-alpha5</a>
      <a href="8.9/">8.9</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.8",
			"stable should be highest minor below the alpha train",
		);
		assert.strictEqual(
			result.alpha,
			"8.9",
			"alpha should be highest minor overall",
		);
	});

	test("when no alphas exist, stable and alpha are the same", () => {
		const html = `
      <a href="8.6/">8.6</a>
      <a href="8.7/">8.7</a>
      <a href="8.8/">8.8</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(result.stable, "8.8");
		assert.strictEqual(result.alpha, "8.8");
	});

	test("handles future major versions correctly", () => {
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.9/">8.9</a>
      <a href="9.0.0-alpha1/">9.0.0-alpha1</a>
      <a href="9.0/">9.0</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.9",
			"stable is highest without alpha dirs",
		);
		assert.strictEqual(result.alpha, "9.0", "alpha is highest overall");
	});

	test("returns null for empty or no-match HTML", () => {
		assert.strictEqual(plugin.parseVersionsFromHtml(""), null);
		assert.strictEqual(
			plugin.parseVersionsFromHtml("<html>no versions</html>"),
			null,
		);
	});

	test("deduplicates minor versions", () => {
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.8/">8.8</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0-alpha2/">8.9.0-alpha2</a>
      <a href="8.9/">8.9</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result);
		assert.strictEqual(result.stable, "8.8");
		assert.strictEqual(result.alpha, "8.9");
	});

	test("graduated alpha: minor with both alphas and GA release is not the alpha train", () => {
		// 8.9 went GA (8.9.0/ exists), so its alpha dirs are historical.
		// With no new alpha train above 8.9, stable = alpha = 8.9.
		const html = `
      <a href="8.6/">8.6</a>
      <a href="8.7/">8.7</a>
      <a href="8.7.0-alpha5/">8.7.0-alpha5</a>
      <a href="8.7.0/">8.7.0</a>
      <a href="8.8/">8.8</a>
      <a href="8.8.0-alpha2/">8.8.0-alpha2</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.8.1/">8.8.1</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0-alpha5/">8.9.0-alpha5</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="8.9/">8.9</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.9",
			"stable should be 8.9 since it has gone GA",
		);
		assert.strictEqual(
			result.alpha,
			"8.9",
			"alpha should be 8.9 (highest minor)",
		);
	});

	test("graduated minor without an X.Y.0 directory is not the alpha train", () => {
		// 8.10 has historical alpha dirs and a published patch release (8.10.4/),
		// but no 8.10.0/ directory. A shipped patch release proves the minor is GA,
		// so stable must resolve to 8.10 rather than falling back to 8.9.
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="8.9.5/">8.9.5</a>
      <a href="8.10/">8.10</a>
      <a href="8.10.0-alpha1/">8.10.0-alpha1</a>
      <a href="8.10.0-alpha2/">8.10.0-alpha2</a>
      <a href="8.10.4/">8.10.4</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.10",
			"stable should be 8.10 since a patch release has shipped",
		);
		assert.strictEqual(result.alpha, "8.10");
	});

	test("alpha-only minor with no release directories stays in the alpha train across two-digit minors", () => {
		// 8.10 only has alpha dirs: it is still the alpha train, and 8.9 (numerically
		// lower, lexically higher) must remain stable.
		const html = `
      <a href="8.9/">8.9</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="8.10/">8.10</a>
      <a href="8.10.0-alpha1/">8.10.0-alpha1</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(result.stable, "8.9");
		assert.strictEqual(result.alpha, "8.10");
	});

	test("graduated alpha with new alpha train above", () => {
		// 8.9 went GA, and 9.0 alphas have started
		const html = `
      <a href="8.8/">8.8</a>
      <a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a>
      <a href="8.9.0-alpha1/">8.9.0-alpha1</a>
      <a href="8.9.0/">8.9.0</a>
      <a href="9.0.0-alpha1/">9.0.0-alpha1</a>
      <a href="9.0/">9.0</a>
    `;
		const result = plugin.parseVersionsFromHtml(html);
		assert.ok(result, "should return a result");
		assert.strictEqual(
			result.stable,
			"8.9",
			"stable should be 8.9 (GA, below alpha train)",
		);
		assert.strictEqual(
			result.alpha,
			"9.0",
			"alpha should be 9.0 (highest minor)",
		);
	});
});

// ---------------------------------------------------------------------------
// resolveVersion – alias resolution with preferLocal and background freshness
// ---------------------------------------------------------------------------

describe("Cluster Plugin – resolveVersion", () => {
	let tempDir: string;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-resolve-"));
		originalFetch = globalThis.fetch;
		plugin._resetDynamicAliasCache();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		plugin._resetDynamicAliasCache();
		rmSync(tempDir, { recursive: true, force: true });
	});

	function seedInstalledVersion(cacheDir: string, version: string) {
		// Create a fake c8run installation so readLocalAliasMapping considers the alias valid
		const installDir = join(cacheDir, `c8run-${version}`, `c8run-${version}`);
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(installDir, C8RUN_BINARY), "fake");
	}

	function mockFetchWithVersions(html: string) {
		// @ts-expect-error — mock fetch for testing
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => html,
		});
	}

	function mockFetchOffline() {
		globalThis.fetch = async () => {
			throw new Error("offline");
		};
	}

	test("preferLocal returns cached alias when version is installed", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

		// Remote says stable is 8.9, but preferLocal should return 8.8
		mockFetchWithVersions(`
      <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
    `);

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.8", "should use cached alias, not remote");
	});

	test("offline resolves an alias from the local mapping without any request", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

		let resolved: unknown;
		const fetchCalls = await withUnreachableDownloadCenter(async () => {
			resolved = await plugin.resolveVersion("stable", {
				offline: true,
				cacheDir: tempDir,
			});
		});
		assert.strictEqual(resolved, "8.8");
		assert.strictEqual(fetchCalls, 0, "offline must not query the network");
	});

	test("offline falls back to the bundled alias without any request when nothing is installed", async () => {
		let resolved: unknown;
		const fetchCalls = await withUnreachableDownloadCenter(async () => {
			resolved = await plugin.resolveVersion("stable", {
				offline: true,
				cacheDir: tempDir,
			});
		});
		assert.match(String(resolved), /^\d+\.\d+/);
		assert.strictEqual(fetchCalls, 0, "offline must not query the network");
	});

	test("offline leaves a minor version unchanged", async () => {
		const fetchCalls = await withUnreachableDownloadCenter(async () => {
			assert.strictEqual(
				await plugin.resolveVersion("8.10", {
					offline: true,
					cacheDir: tempDir,
				}),
				"8.10",
			);
		});
		assert.strictEqual(fetchCalls, 0);
	});

	test("without preferLocal, remote takes precedence", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

		mockFetchWithVersions(`
      <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
    `);

		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.9", "should use remote resolution");

		// Cache should also be updated
		const cached = readFileSync(
			join(tempDir, "alias-stable.resolved"),
			"utf-8",
		).trim();
		assert.strictEqual(cached, "8.9", "should update cached alias");
	});

	test("offline with preferLocal falls back to cached alias", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.8", "should use cached alias when offline");
	});

	test("offline without preferLocal falls back to cached alias", async () => {
		seedInstalledVersion(tempDir, "8.8");
		plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.8",
			"should fall back to cached alias when offline",
		);
	});

	test("offline without a persisted alias uses the package fallback", async () => {
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.10",
			"should use the package fallback when offline without a cached alias",
		);
	});

	test("offline with preferLocal and no persisted alias uses the package fallback", async () => {
		mockFetchOffline();

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.10",
			"should use the package fallback when starting offline without a cached alias",
		);
	});

	test("non-alias version specs pass through unchanged", async () => {
		const resolved = await plugin.resolveVersion("8.8.5", {
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.8.5", "non-alias should pass through");
	});

	test("preferLocal uses an installed patch of the remote minor when no alias is cached yet (#323)", async () => {
		// Fresh machine: `cluster install 8.9.1`, then `cluster start` — no alias file exists.
		seedInstalledVersion(tempDir, "8.9.1");
		mockFetchWithVersions(`
      <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
      <a href="8.9/">8.9</a><a href="8.9.1/">8.9.1</a>
    `);

		const resolved = await plugin.resolveVersion("stable", {
			preferLocal: true,
			cacheDir: tempDir,
		});
		assert.strictEqual(
			resolved,
			"8.9.1",
			"should start installed 8.9.1, not download 8.9",
		);
	});

	test("without preferLocal, an installed patch does not replace the remote minor", async () => {
		seedInstalledVersion(tempDir, "8.9.1");
		mockFetchWithVersions(`<a href="8.9/">8.9</a><a href="8.9.1/">8.9.1</a>`);
		const resolved = await plugin.resolveVersion("stable", {
			cacheDir: tempDir,
		});
		assert.strictEqual(resolved, "8.9");
	});

	test("preferLocal matches installed minor prefix when alias resolves to rolling version (#431)", async () => {
		// Simulate: alias "stable" → "8.9" (minor/rolling), but installed version is "8.9.5".
		// The cache dir has c8run-8.9.5, NOT c8run-8.9.
		// Current bug: readLocalAliasMapping does an exact match on "8.9" → not found → re-downloads.
		// Fix: should find c8run-8.9.5 because it starts with "8.9."
		const cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		try {
			// Simulate installed version 8.9.5 (full semver directory)
			const installDir = join(cacheDir, "c8run-8.9.5", "c8run-8.9.5");
			mkdirSync(installDir, { recursive: true });
			writeFileSync(join(installDir, C8RUN_BINARY), "fake");

			// Simulate the alias cache: stable → 8.9 (minor version pattern)
			plugin.storeLocalAliasMapping(cacheDir, "stable", "8.9");

			// Remote is unreachable — preferLocal should still find the installed version
			mockFetchOffline();

			const resolved = await plugin.resolveVersion("stable", {
				preferLocal: true,
				cacheDir,
			});
			assert.strictEqual(
				resolved,
				"8.9.5",
				"should find installed 8.9.5 when alias maps to rolling 8.9",
			);
		} finally {
			rmSync(cacheDir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// checkBackgroundAliasFreshness
// ---------------------------------------------------------------------------

describe("Cluster Plugin – checkBackgroundAliasFreshness", () => {
	let originalFetch: typeof globalThis.fetch;
	let loggedMessages: string[];
	let originalC8ctl: typeof globalThis.c8ctl;

	beforeEach(() => {
		originalFetch = globalThis.fetch;
		originalC8ctl = globalThis.c8ctl;
		loggedMessages = [];
		globalThis.c8ctl = {
			// @ts-expect-error — partial Logger mock for testing
			getLogger: () => ({
				info: (msg: string) => loggedMessages.push(msg),
				warn: () => {},
				error: () => {},
				debug: () => {},
			}),
		};
		plugin._resetDynamicAliasCache();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		globalThis.c8ctl = originalC8ctl;
		plugin._resetDynamicAliasCache();
	});

	test("prints hint when remote alias differs from resolved version", async () => {
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => `
        <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
        <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
      `,
		});

		await plugin.checkBackgroundAliasFreshness("stable", "8.8");

		assert.ok(
			loggedMessages.some(
				(m: string) =>
					m.includes("newer") &&
					m.includes("8.9") &&
					m.includes("cluster install"),
			),
			`Should print upgrade hint, got: ${loggedMessages.join("; ")}`,
		);
	});

	test("does not print hint when resolved version is a concrete pin in the same minor (#434)", async () => {
		// Remote alpha train: 8.10 has alpha dirs but no GA yet → alpha alias = 8.10.
		// Local alpha resolved to the concrete pin 8.10.0-alpha1 (same minor line).
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => `
        <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
        <a href="8.10/">8.10</a><a href="8.10.0-alpha1/">8.10.0-alpha1</a>
      `,
		});

		await plugin.checkBackgroundAliasFreshness("alpha", "8.10.0-alpha1");

		assert.strictEqual(
			loggedMessages.filter((m: string) => m.includes("newer")).length,
			0,
			"Should not print upgrade hint when the resolved pin is in the same minor line",
		);
	});

	test("does not print hint when remote alias matches resolved version", async () => {
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({
			ok: true,
			text: async () => `
        <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
      `,
		});

		await plugin.checkBackgroundAliasFreshness("stable", "8.9");

		assert.strictEqual(
			loggedMessages.filter((m: string) => m.includes("newer")).length,
			0,
			"Should not print upgrade hint when versions match",
		);
	});

	test("advances alias mapping when the newer version is already installed", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
		try {
			plugin.storeLocalAliasMapping(tempDir, "stable", "8.9");
			// 8.10 installed explicitly (e.g. `cluster install 8.10`) as a pinned patch
			const binaryDir = join(tempDir, "c8run-8.10.4", "c8run-8.10.4");
			mkdirSync(binaryDir, { recursive: true });
			writeFileSync(join(binaryDir, C8RUN_BINARY), "");

			// @ts-expect-error — mock fetch: remote says stable is 8.10
			globalThis.fetch = async () => ({
				ok: true,
				text: async () => `
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
          <a href="8.10/">8.10</a><a href="8.10.4/">8.10.4</a>
        `,
			});

			await plugin.checkBackgroundAliasFreshness("stable", "8.9", tempDir);

			const cached = readFileSync(
				join(tempDir, "alias-stable.resolved"),
				"utf-8",
			).trim();
			assert.strictEqual(cached, "8.10");
			assert.ok(
				loggedMessages.some(
					(m: string) =>
						m.includes("8.10") &&
						m.includes("already installed") &&
						m.includes('"c8ctl cluster start stable"') &&
						!m.includes("cluster install"),
				),
				`Should report the promotion, got: ${loggedMessages.join("; ")}`,
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	for (const { layout, dir, alphaResolves } of [
		{
			layout: "pinned",
			dir: ["c8run-8.10.0-alpha1", "c8run-8.10.0-alpha1"],
			alphaResolves: "8.10.0-alpha1",
		},
		{
			// `install alpha` while 8.10 was the alpha train fills the rolling dir with an alpha build
			layout: "rolling dir holding an alpha build",
			dir: ["c8run-8.10", "c8run-8.10.0-alpha1"],
			alphaResolves: "8.10",
		},
	]) {
		test(`stable never advances to or resolves a prerelease install (${layout})`, async () => {
			const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
			const listing = (stableMinor: string) => `
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
          <a href="8.10/">8.10</a><a href="8.10.0-alpha1/">8.10.0-alpha1</a>
          ${stableMinor === "8.10" ? '<a href="8.10.4/">8.10.4</a>' : ""}
        `;
			try {
				plugin.storeLocalAliasMapping(tempDir, "stable", "8.9");
				for (const segments of [["c8run-8.9", "c8run-8.9.29"], dir]) {
					const binaryDir = join(tempDir, ...segments);
					mkdirSync(binaryDir, { recursive: true });
					writeFileSync(join(binaryDir, C8RUN_BINARY), "");
				}

				// @ts-expect-error — mock fetch: remote says stable is 8.10
				globalThis.fetch = async () => ({
					ok: true,
					text: async () => listing("8.10"),
				});
				await plugin.checkBackgroundAliasFreshness("stable", "8.9", tempDir);
				assert.strictEqual(
					readFileSync(join(tempDir, "alias-stable.resolved"), "utf-8").trim(),
					"8.9",
					"only an alpha build of 8.10 is installed",
				);

				// A stable mapping already at 8.10 must not be satisfied by the alpha
				// build either: resolution falls through to remote (stable = 8.9 here).
				plugin.storeLocalAliasMapping(tempDir, "stable", "8.10");
				plugin.storeLocalAliasMapping(tempDir, "alpha", "8.10");
				// @ts-expect-error — mock fetch: 8.10 still alpha-only
				globalThis.fetch = async () => ({
					ok: true,
					text: async () => listing("8.9"),
				});
				plugin._resetDynamicAliasCache();
				assert.strictEqual(
					await plugin.resolveVersion("stable", {
						preferLocal: true,
						cacheDir: tempDir,
					}),
					"8.9",
				);
				// alpha keeps accepting prerelease builds of its minor.
				assert.strictEqual(
					await plugin.resolveVersion("alpha", {
						preferLocal: true,
						cacheDir: tempDir,
					}),
					alphaResolves,
				);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
	}

	test("reports, rather than claims, a promotion it could not persist", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
		try {
			const binaryDir = join(tempDir, "c8run-8.10.4", "c8run-8.10.4");
			mkdirSync(binaryDir, { recursive: true });
			writeFileSync(join(binaryDir, C8RUN_BINARY), "");
			// A directory in place of the alias file makes the write fail.
			mkdirSync(join(tempDir, "alias-stable.resolved"));

			// @ts-expect-error — mock fetch: remote says stable is 8.10
			globalThis.fetch = async () => ({
				ok: true,
				text: async () => `
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
          <a href="8.10/">8.10</a><a href="8.10.4/">8.10.4</a>
        `,
			});

			await plugin.checkBackgroundAliasFreshness("stable", "8.9", tempDir);

			assert.ok(
				loggedMessages.some(
					(m: string) =>
						m.includes("could not be updated") &&
						/cluster start 8\.10\.4$/.test(m),
				),
				`got: ${loggedMessages.join("; ")}`,
			);
			assert.ok(!loggedMessages.some((m: string) => m.includes("will use it")));
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("does not persist alias mapping when the newer version is not installed", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-bg-"));
		try {
			// Seed a cached alias file pointing to 8.8
			plugin.storeLocalAliasMapping(tempDir, "stable", "8.8");

			// @ts-expect-error — mock fetch: remote says stable is 8.9
			globalThis.fetch = async () => ({
				ok: true,
				text: async () => `
          <a href="8.8/">8.8</a><a href="8.8.0/">8.8.0</a>
          <a href="8.9/">8.9</a><a href="8.9.0/">8.9.0</a>
        `,
			});

			await plugin.checkBackgroundAliasFreshness("stable", "8.8", tempDir);

			// The alias file should still point to 8.8 — not overwritten to 8.9
			const cached = readFileSync(
				join(tempDir, "alias-stable.resolved"),
				"utf-8",
			).trim();
			assert.strictEqual(
				cached,
				"8.8",
				"background check must not update persisted alias",
			);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("stays silent when offline (fetch throws)", async () => {
		globalThis.fetch = async () => {
			throw new Error("Network unreachable");
		};

		await assert.doesNotReject(
			() => plugin.checkBackgroundAliasFreshness("stable", "8.8"),
			"should swallow network errors",
		);

		assert.strictEqual(
			loggedMessages.length,
			0,
			"should not log anything when offline",
		);
	});

	test("stays silent when server returns non-OK", async () => {
		// @ts-expect-error — mock fetch
		globalThis.fetch = async () => ({ ok: false, text: async () => "" });

		await plugin.checkBackgroundAliasFreshness("stable", "8.8");

		assert.strictEqual(
			loggedMessages.length,
			0,
			"should not log anything on non-OK response",
		);
	});
});

// ---------------------------------------------------------------------------
// listInstalledVersions
// ---------------------------------------------------------------------------

describe("Cluster Plugin – listInstalledVersions", () => {
	let tempDir: string;
	let captured: string[];
	let originalLog: typeof console.log;
	let originalFetch: typeof globalThis.fetch;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
		captured = [];
		originalFetch = globalThis.fetch;
		// Alias discovery runs even with nothing installed; keep it offline.
		setFetch(async () => {
			throw new TypeError("fetch failed");
		});
		plugin._resetDynamicAliasCache();
		originalLog = console.log;
		console.log = (...args: unknown[]) => {
			captured.push(args.map(String).join(" "));
		};
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		console.log = originalLog;
		setFetch(originalFetch);
		plugin._resetDynamicAliasCache();
	});

	test("reports no versions when cache dir is empty", async () => {
		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("No versions installed"),
			"Should report no versions",
		);
	});

	test("reports no versions when cache dir does not exist", async () => {
		await plugin.listInstalledVersions(join(tempDir, "nonexistent"));
		const output = captured.join("\n");
		assert.ok(
			output.includes("No versions installed"),
			"Should report no versions for missing dir",
		);
	});

	test("lists installed version directories", async () => {
		mkdirSync(join(tempDir, "c8run-8.8"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.9"), { recursive: true });

		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		assert.ok(output.includes("8.8"), "Should list installed version 8.8");
		assert.ok(output.includes("8.9"), "Should list installed version 8.9");
	});

	test("sorts versions numerically (8.9 before 8.10)", async () => {
		mkdirSync(join(tempDir, "c8run-8.10"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.9"), { recursive: true });
		mkdirSync(join(tempDir, "c8run-8.6"), { recursive: true });

		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		const idx6 = output.indexOf("8.6");
		const idx9 = output.indexOf("8.9");
		const idx10 = output.indexOf("8.10");
		assert.ok(idx6 < idx9, "8.6 should appear before 8.9");
		assert.ok(idx9 < idx10, "8.9 should appear before 8.10");
	});

	test("always shows version aliases section", async () => {
		await plugin.listInstalledVersions(tempDir);
		const output = captured.join("\n");
		assert.ok(
			output.includes("Version aliases"),
			"Should show version aliases section",
		);
		assert.ok(/alpha\s+→/.test(output), "Should show alpha alias");
		assert.ok(/stable\s+→/.test(output), "Should show stable alias");
	});
});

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

// ---------------------------------------------------------------------------
// isMinorVersionPattern / isRollingVersion
// ---------------------------------------------------------------------------

describe("Cluster Plugin – isMinorVersionPattern", () => {
	test("recognizes major.minor patterns", () => {
		assert.strictEqual(plugin.isMinorVersionPattern("8.8"), true);
		assert.strictEqual(plugin.isMinorVersionPattern("8.9"), true);
		assert.strictEqual(plugin.isMinorVersionPattern("9.0"), true);
		assert.strictEqual(plugin.isMinorVersionPattern("10.1"), true);
	});

	test("rejects non major.minor patterns", () => {
		assert.strictEqual(plugin.isMinorVersionPattern("stable"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("alpha"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("8.9.0-alpha5"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("8.8.1"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("8"), false);
		assert.strictEqual(plugin.isMinorVersionPattern("latest"), false);
	});
});

describe("Cluster Plugin – isRollingVersion", () => {
	test("returns true for named aliases", () => {
		assert.strictEqual(plugin.isRollingVersion("stable"), true);
		assert.strictEqual(plugin.isRollingVersion("alpha"), true);
	});

	test("returns true for major.minor patterns", () => {
		assert.strictEqual(plugin.isRollingVersion("8.8"), true);
		assert.strictEqual(plugin.isRollingVersion("8.9"), true);
	});

	test("returns false for pinned versions", () => {
		assert.strictEqual(plugin.isRollingVersion("8.9.0-alpha5"), false);
		assert.strictEqual(plugin.isRollingVersion("8.8.1"), false);
		assert.strictEqual(plugin.isRollingVersion("latest"), false);
	});
});

describe("Cluster Plugin – formatC8RunOutput", () => {
	test("reformats c8run log records into plain messages", () => {
		assert.strictEqual(
			plugin.formatC8RunOutput(
				"6:11AM ERR tenant not found\n9:57AM WRN slow\n9:57AM INF hello",
			),
			"Error: tenant not found\nWarning: slow\nhello",
		);
	});

	test("strips ANSI colours and keeps other lines unchanged", () => {
		assert.strictEqual(
			plugin.formatC8RunOutput(
				"\u001b[90m6:11AM\u001b[0m \u001b[31mERR\u001b[0m boom\nplain line",
			),
			"Error: boom\nplain line",
		);
	});
});

describe("Cluster Plugin – physicalTenantsUnsupportedHint", () => {
	test("explains the required build and how to refresh the cached rolling version", () => {
		const hint = plugin.physicalTenantsUnsupportedHint(
			"8.10",
			"--physical-tenants",
		);
		assert.match(hint, /does not support --physical-tenants/);
		assert.match(hint, /Camunda 8\.10 or later/);
		assert.match(hint, /c8ctl cluster install 8\.10/);
		assert.match(hint, /not been released yet/);
	});
});

describe("Cluster Plugin – quiet 'already installed' on start", () => {
	const run = async (extra: Record<string, unknown>) => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-624-"));
		const binaryDir = join(dir, "c8run-8.8.1", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		const lines: string[] = [];
		const g: Record<string, unknown> = globalThis;
		const previous = g.c8ctl;
		const log = (m: unknown) => lines.push(String(m));
		g.c8ctl = {
			getLogger: () => ({ info: log, warn: log, error: log, debug: log }),
		};
		try {
			await plugin.ensureC8RunInstalled({
				cacheDir: dir,
				version: "8.8.1",
				checkForUpdates: false,
				...extra,
			});
		} finally {
			g.c8ctl = previous;
			rmSync(dir, { recursive: true, force: true });
		}
		return lines.join("\n");
	};

	test("start hides the notice without --verbose", async () => {
		assert.doesNotMatch(
			await run({ quietIfInstalled: true }),
			/already installed/,
		);
	});

	test("start shows the notice with --verbose", async () => {
		assert.match(
			await run({ quietIfInstalled: true, verbose: true }),
			/already installed/,
		);
	});
});

describe("Cluster Plugin – isRemoteMinorNewer", () => {
	test("true when remote minor is strictly newer", () => {
		assert.strictEqual(plugin.isRemoteMinorNewer("8.9", "8.8"), true);
		assert.strictEqual(plugin.isRemoteMinorNewer("8.10", "8.9"), true);
		assert.strictEqual(plugin.isRemoteMinorNewer("9.0", "8.99"), true);
	});

	test("false when remote minor matches resolved minor line (#434)", () => {
		assert.strictEqual(
			plugin.isRemoteMinorNewer("8.10", "8.10.0-alpha1"),
			false,
		);
		assert.strictEqual(plugin.isRemoteMinorNewer("8.9", "8.9"), false);
		assert.strictEqual(plugin.isRemoteMinorNewer("8.9", "8.9.0"), false);
	});

	test("false when remote minor is older", () => {
		assert.strictEqual(plugin.isRemoteMinorNewer("8.8", "8.9"), false);
		assert.strictEqual(
			plugin.isRemoteMinorNewer("8.9", "8.10.0-alpha1"),
			false,
		);
	});
});
