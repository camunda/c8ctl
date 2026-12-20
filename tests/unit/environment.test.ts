import assert from "node:assert";
import {
	chmodSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	checkCommandVersion,
	checkHostReachability,
	checkWritableDirectory,
} from "../../src/core/environment.ts";

describe("checkWritableDirectory", () => {
	let root = "";
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "c8ctl-environment-"));
	});
	afterEach(() => {
		chmodSync(root, 0o700);
		rmSync(root, { recursive: true, force: true });
	});
	const check = (path: string) =>
		checkWritableDirectory({ id: "dir", title: "Dir", path, fix: "Fix it." });

	test("passes for a directory that can be created under a writable ancestor", () => {
		const result = check(join(root, "missing", "nested"));
		assert.strictEqual(result.status, "pass", result.detail);
	});

	test("fails with the fix when an ancestor is a file", () => {
		writeFileSync(join(root, "file"), "");
		const result = check(join(root, "file", "nested"));
		assert.strictEqual(result.status, "fail");
		assert.match(result.detail, /is not a directory/);
		assert.strictEqual(result.fix, "Fix it.");
	});

	test("fails with the fix for a dangling symlink instead of probing its parent", {
		skip: process.platform === "win32" ? "symlinks need privileges" : false,
	}, () => {
		const link = join(root, "dangling");
		symlinkSync(join(root, "missing-target"), link);
		const result = check(link);
		assert.strictEqual(result.status, "fail", result.detail);
		assert.match(result.detail, /dangling.*ENOENT/);
		assert.strictEqual(result.fix, "Fix it.");
	});

	test("fails for a read-only directory", {
		skip:
			process.platform === "win32" || process.getuid?.() === 0
				? "POSIX permission bits do not restrict Windows or root"
				: false,
	}, () => {
		chmodSync(root, 0o500);
		const result = check(join(root, "nested"));
		assert.strictEqual(result.status, "fail");
		assert.match(result.detail, /Cannot write to .* \(EACCES\)/);
	});
});

describe("checkHostReachability", () => {
	const check = (fetch: () => Promise<unknown>, env = {}) =>
		checkHostReachability({
			id: "host",
			title: "Host",
			url: "https://example.test/",
			fetch,
			env,
			timeoutMs: 1_000,
		});
	const failWith = (code: string) => () =>
		Promise.reject(new TypeError("fetch failed", { cause: { code } }));

	test("any HTTP response is reachable", async () => {
		const result = await check(() =>
			Promise.resolve(new Response(null, { status: 403 })),
		);
		assert.strictEqual(result.status, "pass");
	});

	test("a TLS failure suggests NODE_EXTRA_CA_CERTS", async () => {
		const result = await check(failWith("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"));
		assert.strictEqual(result.status, "fail");
		assert.match(result.detail, /UNABLE_TO_GET_ISSUER_CERT_LOCALLY/);
		assert.match(result.fix ?? "", /NODE_EXTRA_CA_CERTS/);
	});

	test("HTTPS_PROXY without NODE_USE_ENV_PROXY says so", async () => {
		const result = await check(failWith("ENOTFOUND"), {
			HTTPS_PROXY: "http://proxy.test:3128",
		});
		assert.match(result.fix ?? "", /NODE_USE_ENV_PROXY=1/);
	});

	test("redacts credentials and query strings from the URL", async () => {
		const result = await checkHostReachability({
			id: "host",
			title: "Host",
			url: "https://user:secret@mirror.test/path?token=abc",
			fetch: failWith("ECONNREFUSED"),
			env: {},
		});
		assert.doesNotMatch(result.detail, /secret|abc/);
		assert.match(
			result.detail,
			/https:\/\/\*\*\*@mirror\.test\/path\?<redacted>/,
		);
	});

	test("reports a timeout", async () => {
		const timeout = new DOMException("timed out", "TimeoutError");
		const result = await check(() => Promise.reject(timeout));
		assert.match(result.detail, /timed out after 1s/);
		assert.match(result.fix ?? "", /HTTPS_PROXY/);
	});
});

describe("checkCommandVersion", () => {
	const check = (result: {
		status: number | null;
		stdout: string;
		error?: Error;
	}) =>
		checkCommandVersion({
			id: "gh",
			title: "GitHub CLI",
			command: "gh",
			minimumVersion: "2.95.0",
			fix: "Install gh.",
			run: () => result,
		});

	test("runs the real command by default", () => {
		const result = checkCommandVersion({
			id: "node",
			title: "Node.js",
			command: process.execPath,
			minimumVersion: "1.0.0",
			fix: "Install Node.js.",
		});
		assert.strictEqual(result.status, "pass", result.detail);
		assert.ok(result.detail.includes(process.versions.node), result.detail);
	});

	test("passes for a new enough version", () => {
		const result = check({ status: 0, stdout: "gh version 2.95.1 (x)\n" });
		assert.strictEqual(result.status, "pass");
	});

	test("fails for an old version", () => {
		const result = check({ status: 0, stdout: "gh version 2.94.0 (x)\n" });
		assert.strictEqual(result.status, "fail");
		assert.match(result.detail, /2\.94\.0 is installed; 2\.95\.0 or later/);
		assert.strictEqual(result.fix, "Install gh.");
	});

	test("fails when the command is missing", () => {
		const error = Object.assign(new Error("spawn gh ENOENT"), {
			code: "ENOENT",
		});
		const result = check({ status: null, stdout: "", error });
		assert.match(result.detail, /not found on PATH/);
	});

	test("fails when --version exits non-zero", () => {
		const result = check({ status: 2, stdout: "" });
		assert.match(result.detail, /exit code 2/);
	});
});
