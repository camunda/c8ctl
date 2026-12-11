/** Unit tests for the cluster plugin (default-plugins/cluster) */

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
	plugin,
	withUnreachableDownloadCenter,
} from "../utils/cluster-plugin-test-helpers.ts";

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
// ensureC8RunInstalled
// ---------------------------------------------------------------------------

describe("Cluster Plugin – ensureC8RunInstalled", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	test("returns without error when exact version is already installed", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8.1",
			isRolling: false,
			checkForUpdates: false,
		};
		const binaryDir = join(tempDir, "c8run-8.8.1", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		await assert.doesNotReject(() => plugin.ensureC8RunInstalled(config));
	});

	test("does not purge exact version when already installed (never re-download)", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8.1",
			isRolling: false,
			checkForUpdates: false,
		};
		const installDir = join(tempDir, "c8run-8.8.1");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		await assert.doesNotReject(() => plugin.ensureC8RunInstalled(config));

		assert.strictEqual(
			existsSync(installDir),
			true,
			"exact version install dir should NOT be purged",
		);
	});

	test("does not purge alias install when remote ETag matches stored ETag", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: true,
		};
		const installDir = join(tempDir, "c8run-8.8");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-current"');

		const originalFetch = globalThis.fetch;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				headers: {
					get: (h: string) => (h === "etag" ? '"etag-current"' : null),
				},
			}),
			writable: true,
			configurable: true,
		});

		try {
			await assert.doesNotReject(() => plugin.ensureC8RunInstalled(config));
			assert.strictEqual(
				existsSync(installDir),
				true,
				"install dir should NOT be purged when ETag matches",
			);
		} finally {
			Object.defineProperty(globalThis, "fetch", {
				value: originalFetch,
				writable: true,
				configurable: true,
			});
		}
	});

	test("purgeInstalledVersion removes install dir and ETag file", async () => {
		const config = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: true,
		};
		const installDir = join(tempDir, "c8run-8.8");
		const binaryDir = join(installDir, "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-old"');

		assert.strictEqual(
			plugin.isC8RunInstalled(config),
			true,
			"should be installed before test",
		);

		plugin.purgeInstalledVersion(config);

		assert.strictEqual(
			existsSync(installDir),
			false,
			"install dir should be removed",
		);
		assert.strictEqual(
			plugin.readStoredETag(config),
			null,
			"ETag file should be removed",
		);
		assert.strictEqual(
			plugin.isC8RunInstalled(config),
			false,
			"should not be installed after purge",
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
// flushStartHints
// ---------------------------------------------------------------------------

describe("Cluster Plugin – flushStartHints", () => {
	test("waits for pending start hints before a failed start exits", async () => {
		const printed: string[] = [];
		const config = {
			_aliasHintPromise: new Promise<void>((resolve) =>
				setTimeout(() => {
					printed.push("alias hint");
					resolve();
				}, 20),
			),
			_hintPromise: Promise.resolve().then(() => {
				printed.push("rolling hint");
			}),
		};

		await plugin.flushStartHints(config, 1000);

		assert.deepStrictEqual(printed.sort(), ["alias hint", "rolling hint"]);
	});

	test("gives up after the timeout when a hint never settles", async () => {
		const config = { _aliasHintPromise: new Promise(() => {}) };
		const started = Date.now();

		await plugin.flushStartHints(config, 50);

		assert.ok(
			Date.now() - started < 1000,
			"must not block the failed start beyond the timeout",
		);
	});
});

// ---------------------------------------------------------------------------
// ensureC8RunInstalled – start vs install update behavior
// ---------------------------------------------------------------------------

describe("Cluster Plugin – ensureC8RunInstalled start vs install behavior", () => {
	let tempDir: string;
	let originalFetch: typeof globalThis.fetch;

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

	test("start (checkForUpdateHint=true) does not block or re-download, but checks remote for hint", async () => {
		// Simulate: 8.8 is installed locally with an old ETag, remote has a new ETag
		const config: {
			cacheDir: string;
			version: string;
			isRolling: boolean;
			checkForUpdates: boolean;
			checkForUpdateHint: boolean;
			_hintPromise?: Promise<unknown>;
		} = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: false,
			checkForUpdateHint: true,
		};
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-old"');

		let fetchCalled = false;
		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				fetchCalled = true;
				return { ok: true, headers: { get: () => '"etag-new"' } };
			},
			writable: true,
			configurable: true,
		});

		await plugin.ensureC8RunInstalled(config);

		// Await the hint promise (stored on config by ensureC8RunInstalled)
		await config._hintPromise;

		// start DOES fire a remote check for the hint
		assert.strictEqual(
			fetchCalled,
			true,
			"start should check remote for update hint",
		);
		// But it should NOT purge or re-download — install dir stays
		assert.ok(
			existsSync(join(tempDir, "c8run-8.8")),
			"should not purge the install",
		);
	});

	test("install (checkForUpdates=true) checks remote ETag for rolling versions", async () => {
		// Simulate: 8.8 is installed locally, remote ETag matches
		const config = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: true,
		};
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");
		plugin.storeETag(config, '"etag-current"');

		Object.defineProperty(globalThis, "fetch", {
			value: async () => ({
				ok: true,
				headers: {
					get: (h: string) => (h === "etag" ? '"etag-current"' : null),
				},
			}),
			writable: true,
			configurable: true,
		});

		await plugin.ensureC8RunInstalled(config);

		// Should still be installed (ETag matches, no update needed)
		assert.ok(
			existsSync(join(tempDir, "c8run-8.8")),
			"should keep install when ETag matches",
		);
	});

	test("start with minor version succeeds offline (hint check swallows error)", async () => {
		const config: {
			cacheDir: string;
			version: string;
			isRolling: boolean;
			checkForUpdates: boolean;
			checkForUpdateHint: boolean;
			_hintPromise?: Promise<unknown>;
		} = {
			cacheDir: tempDir,
			version: "8.8",
			isRolling: true,
			checkForUpdates: false,
			checkForUpdateHint: true,
		};
		const binaryDir = join(tempDir, "c8run-8.8", "c8run-8.8.1");
		mkdirSync(binaryDir, { recursive: true });
		writeFileSync(join(binaryDir, C8RUN_BINARY), "");

		Object.defineProperty(globalThis, "fetch", {
			value: async () => {
				throw new Error("Network unreachable");
			},
			writable: true,
			configurable: true,
		});

		await assert.doesNotReject(
			() => plugin.ensureC8RunInstalled(config),
			"start with local minor version should succeed even when network fails",
		);

		// Await the hint promise — it should resolve (swallowing the error) without throwing
		await assert.doesNotReject(
			() => config._hintPromise ?? Promise.resolve(),
			"hint check should swallow network errors",
		);

		// Install should still be there
		assert.ok(
			existsSync(join(tempDir, "c8run-8.8")),
			"should not purge the install",
		);
	});
});
