import assert from "node:assert";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
	checkCommandVersion,
	checkHostReachability,
	checkNodeVersion,
	checkPlatform,
	checkWritableDirectory,
	GLOBAL_NPM_INSTALL_PERMISSION_HINT,
	runEnvironmentCommand,
} from "../../src/core/environment.ts";

describe("environment checks", () => {
	test("checks the Node.js version and supported platform", () => {
		assert.equal(
			checkNodeVersion({ version: "22.20.0", range: ">=22.20.0" }).status,
			"pass",
		);
		assert.equal(
			checkNodeVersion({ version: "22.19.0", range: ">=22.20.0" }).status,
			"fail",
		);
		assert.equal(
			checkPlatform({
				platform: "win32",
				arch: "arm64",
				product: "test installer",
				supportedPlatforms: { win32: ["x64"] },
				fix: "Use a supported platform.",
			}).status,
			"fail",
		);
	});

	test("checks a writable parent when the target directory does not exist", () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-environment-"));
		try {
			const target = join(root, "new", "config");
			const probed: string[] = [];
			const result = checkWritableDirectory({
				id: "config",
				title: "Configuration directory",
				path: target,
				writeProbe: (directory) => probed.push(directory),
			});
			assert.equal(result.status, "pass");
			assert.deepEqual(probed, [root]);

			const denied = checkWritableDirectory({
				id: "cache",
				title: "Cache directory",
				path: target,
				writeProbe: () => {
					throw Object.assign(new Error("denied"), { code: "EACCES" });
				},
			});
			assert.equal(denied.status, "fail");
			assert.match(denied.detail, /EACCES/);
			assert.ok(denied.fix);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects a dangling symlink as a writable directory target", () => {
		const root = mkdtempSync(join(tmpdir(), "c8ctl-environment-symlink-"));
		const target = join(root, "dangling-directory");
		try {
			symlinkSync(join(root, "missing-directory"), target, "dir");
			const result = checkWritableDirectory({
				id: "config",
				title: "Configuration directory",
				path: target,
			});
			assert.equal(result.status, "fail");
			assert.match(result.detail, /not a directory/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("treats any HTTP response as reachable and checks with HEAD", async () => {
		const requests: { url: string; method: string }[] = [];
		const result = await checkHostReachability({
			id: "github",
			title: "GitHub",
			url: "https://api.github.com/",
			env: {},
			fetch: async (url, init) => {
				requests.push({ url, method: init.method });
				return new Response(null, { status: 403 });
			},
		});
		assert.equal(result.status, "pass");
		assert.deepEqual(requests, [
			{ url: "https://api.github.com/", method: "HEAD" },
		]);
	});

	test("adds caller-specific remediation without hiding proxy guidance", async () => {
		const result = await checkHostReachability({
			id: "mirror",
			title: "Download mirror",
			url: "https://mirror.example/",
			env: { HTTPS_PROXY: "http://proxy.example:3128" },
			additionalFix: "Check the configured download mirror.",
			fetch: async () => {
				throw Object.assign(new Error("connection failed"), {
					code: "ECONNREFUSED",
				});
			},
		});
		assert.equal(result.status, "fail");
		assert.match(result.fix ?? "", /HTTPS_PROXY is set/);
		assert.match(result.fix ?? "", /Check the configured download mirror/);
	});

	test("redacts credentials from invalid host URLs", async () => {
		let requested = false;
		const result = await checkHostReachability({
			id: "mirror",
			title: "Download mirror",
			url: "https://user:secret@example.com/",
			env: {},
			fetch: async () => {
				requested = true;
				return new Response(null, { status: 200 });
			},
		});
		assert.equal(result.status, "fail");
		assert.equal(requested, false);
		assert.doesNotMatch(`${result.detail} ${result.fix}`, /secret/);
	});

	test("checks command versions without exposing command output", () => {
		const options = {
			id: "github-cli",
			title: "GitHub CLI",
			command: "gh",
			args: ["--version"],
			minimumVersion: "2.95.0",
			fix: "Install GitHub CLI 2.95.0 or later.",
		};
		const current = checkCommandVersion({
			...options,
			runner: () => ({
				status: 0,
				stdout: "gh version 2.95.1 (2026-01-01)\n",
				stderr: "",
			}),
		});
		assert.equal(current.status, "pass");

		const outdated = checkCommandVersion({
			...options,
			runner: () => ({
				status: 0,
				stdout: "gh version 2.94.0 (2025-01-01)\n",
				stderr: "",
			}),
		});
		assert.equal(outdated.status, "fail");
		assert.match(outdated.detail, /2\.94\.0/);
		assert.match(outdated.fix ?? "", /2\.95\.0/);

		const prerelease = checkCommandVersion({
			...options,
			runner: () => ({
				status: 0,
				stdout: "gh version 2.95.0-rc.1 (2026-01-01)\n",
				stderr: "",
			}),
		});
		assert.equal(prerelease.status, "fail");
		assert.match(prerelease.detail, /2\.95\.0-rc\.1/);

		const missing = checkCommandVersion({
			...options,
			runner: () => ({
				status: 127,
				stdout: "",
				stderr: "",
				error: Object.assign(new Error("spawn gh ENOENT"), {
					code: "ENOENT",
				}),
			}),
		});
		assert.equal(missing.status, "fail");
		assert.match(missing.detail, /not found/);
		assert.doesNotMatch(missing.detail, /spawn gh/);
	});

	test("bounds a stalled command in every output mode", () => {
		for (const outputMode of [
			{},
			{ ignoreOutput: true },
			{ inheritStderr: true },
		]) {
			const result = runEnvironmentCommand({
				command: process.execPath,
				args: ["-e", "setTimeout(() => {}, 60000)"],
				timeoutMs: 25,
				...outputMode,
			});
			assert.equal(result.status, null);
			assert.match(result.error?.message ?? "", /ETIMEDOUT/);
		}
	});

	test("provides an actionable, portable npm global-install permission hint", () => {
		assert.match(GLOBAL_NPM_INSTALL_PERMISSION_HINT, /EACCES/);
		assert.match(
			GLOBAL_NPM_INSTALL_PERMISSION_HINT,
			/user-writable npm prefix/,
		);
	});
});
