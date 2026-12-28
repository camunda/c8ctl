/**
 * `c8ctl mcp-proxy` never prints URL credentials or query tokens from the
 * cluster address: not in the startup info line, not in connection/SDK errors,
 * and neither in text mode nor with `--json`.
 */

import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { isRecord } from "../utils/guards.ts";
import { pollUntil } from "../utils/polling.ts";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.ts");

function makeDataDir(outputMode: "text" | "json"): string {
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-mcp-redact-"));
	writeFileSync(join(dataDir, "session.json"), JSON.stringify({ outputMode }));
	return dataDir;
}

describe("mcp-proxy redacts cluster URL credentials and query tokens", () => {
	let dataDir: string | null = null;
	let server: Server | null = null;

	afterEach(async () => {
		if (server) {
			const s = server;
			server = null;
			await new Promise<void>((res) => s.close(() => res()));
		}
		if (dataDir) {
			rmSync(dataDir, { recursive: true, force: true });
			dataDir = null;
		}
	});

	for (const outputMode of ["text", "json"] as const) {
		test(`redacts password and query token on startup failure (${outputMode} mode)`, () => {
			dataDir = makeDataDir(outputMode);
			const secretPw = "s3cretClusterPass";
			const secretTok = "qTok98765";
			const args = [
				"--experimental-strip-types",
				CLI,
				"mcp-proxy",
				...(outputMode === "json" ? ["--json"] : []),
			];

			const result = spawnSync(process.execPath, args, {
				encoding: "utf-8",
				stdio: "pipe",
				timeout: DEFAULT_CLI_TIMEOUT,
				env: {
					...process.env,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_BASE_URL: undefined,
					CAMUNDA_REST_ADDRESS: `http://u:${secretPw}@127.0.0.1:59999/custom?tok=${secretTok}/v2`,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
			});

			assert.notStrictEqual(result.status, 0);
			assert.ok(!result.stdout.includes(secretPw), result.stdout);
			assert.ok(!result.stdout.includes(secretTok), result.stdout);
			assert.ok(!result.stderr.includes(secretPw), result.stderr);
			assert.ok(!result.stderr.includes(secretTok), result.stderr);
			assert.match(
				result.stderr,
				/Connecting to remote MCP server at: http:\/\/\*\*\*@127\.0\.0\.1:59999\/custom\?<redacted>/,
			);
			assert.match(result.stderr, /Failed to start MCP proxy:/);
			assert.match(result.stderr, /mcp-proxy failed:/);
		});
	}

	test("redacts query token on connection refused when no userinfo is present", () => {
		dataDir = makeDataDir("text");
		const secretTok = "qOnlyTok4321";

		const result = spawnSync(
			process.execPath,
			["--experimental-strip-types", CLI, "mcp-proxy"],
			{
				encoding: "utf-8",
				stdio: "pipe",
				timeout: DEFAULT_CLI_TIMEOUT,
				env: {
					...process.env,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_BASE_URL: undefined,
					CAMUNDA_REST_ADDRESS: `http://127.0.0.1:59999/custom?tok=${secretTok}`,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
			},
		);

		assert.strictEqual(result.error, undefined, String(result.error));
		assert.strictEqual(result.status, 1, result.stderr);
		assert.ok(!result.stdout.includes(secretTok), result.stdout);
		assert.ok(!result.stderr.includes(secretTok), result.stderr);
		assert.match(
			result.stderr,
			/Connecting to remote MCP server at: http:\/\/127\.0\.0\.1:59999\/custom\?<redacted>/,
		);
		assert.match(
			result.stderr,
			/ECONNREFUSED|connection refused|Cannot connect/i,
		);
	});

	for (const address of [
		"http://127.0.0.1:59999/custom?tok=SECRET",
		"HTTP:/127.0.0.1:59999/custom?tok=SECRET",
		"http:127.0.0.1:59999/custom?tok=SECRET",
		"http:/bad host:59999/custom?tok=SECRET",
		"HTTPS:bad host:59999/custom?tok=SECRET",
		// Scheme-less addresses
		"127.0.0.1:59999/x?tok=SECRET",
		"host.example.com/x?tok=SECRET",
		"[::1]:59999/x?tok=SECRET",
		"127.0.0.1:59999/x#tok=SECRET",
		"//u:SECRETPW@127.0.0.1:59999/x?tok=SECRET",
		"127.0.0.1:59999/x?tok=@SECRET",
		"127.0.0.1:59999/x#tok=@SECRET",
		"//u:pw SECRETPW@127.0.0.1:59999/x?tok=SECRET",
		"//u:SECRETPW?suffix@127.0.0.1:59999/x",
		"//u:SECRETPW#suffix@127.0.0.1:59999/x",
	]) {
		test(`redacts query token in constructor-time config.hydrated (${address.slice(0, 22)})`, () => {
			dataDir = makeDataDir("text");
			const secretTok = "hydratedTok5150";
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", CLI, "mcp-proxy", "--verbose"],
				{
					encoding: "utf-8",
					stdio: "pipe",
					timeout: DEFAULT_CLI_TIMEOUT,
					env: {
						...process.env,
						HOME: "/tmp/c8ctl-test-nonexistent-home",
						C8CTL_DATA_DIR: dataDir,
						CAMUNDA_BASE_URL: undefined,
						CAMUNDA_REST_ADDRESS: address
							.replace("SECRETPW", "hydratedPw4242")
							.replace("SECRET", secretTok),
						CAMUNDA_AUTH_STRATEGY: "NONE",
					},
				},
			);
			assert.strictEqual(result.error, undefined, String(result.error));
			assert.match(result.stderr, /config\.hydrated/);
			// Unparseable or ambiguous addresses are replaced whole.
			assert.match(result.stderr, /\?<redacted>|\(redacted URL\)|"<redacted>"/);
			assert.ok(!result.stdout.includes(secretTok), result.stdout);
			assert.ok(!result.stderr.includes(secretTok), result.stderr);
			assert.ok(!result.stderr.includes("hydratedPw4242"), result.stderr);
		});
	}

	for (const outputMode of ["text", "json"] as const) {
		for (const verbose of [false, true]) {
			test(`redacts OAuth URL password and query token (${outputMode}${verbose ? ", --verbose" : ""})`, () => {
				dataDir = makeDataDir(outputMode);
				const secretPw = "oauthPw31337";
				const secretTok = "oauthTok8086";
				const result = spawnSync(
					process.execPath,
					[
						"--experimental-strip-types",
						CLI,
						"mcp-proxy",
						...(outputMode === "json" ? ["--json"] : []),
						...(verbose ? ["--verbose"] : []),
					],
					{
						encoding: "utf-8",
						stdio: "pipe",
						input: "",
						timeout: DEFAULT_CLI_TIMEOUT,
						env: {
							...process.env,
							HOME: "/tmp/c8ctl-test-nonexistent-home",
							C8CTL_DATA_DIR: dataDir,
							CAMUNDA_BASE_URL: undefined,
							CAMUNDA_AUTH_STRATEGY: "OAUTH",
							CAMUNDA_CLIENT_ID: "cid",
							CAMUNDA_CLIENT_SECRET: "csecret",
							CAMUNDA_OAUTH_URL: `http://u:${secretPw}@127.0.0.1:59997/token?k=${secretTok}`,
							CAMUNDA_REST_ADDRESS: "http://127.0.0.1:59998",
						},
					},
				);
				assert.strictEqual(result.error, undefined, String(result.error));
				assert.notStrictEqual(result.status, 0);
				for (const secret of [secretPw, secretTok]) {
					assert.ok(!result.stdout.includes(secret), result.stdout);
					assert.ok(!result.stderr.includes(secret), result.stderr);
				}
			});
		}
	}

	test("redacts query token in startup info line when proxy connects successfully", async () => {
		const srv = createServer((_req, res) => {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 0,
					result: {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "mock", version: "0.0.0" },
					},
				}),
			);
		});
		server = srv;
		await new Promise<void>((res, reject) => {
			srv.once("error", reject);
			srv.listen(0, "127.0.0.1", () => res());
		});
		const addr = srv.address();
		assert.ok(isRecord(addr) && typeof addr.port === "number");

		dataDir = makeDataDir("text");
		const secretTok = "liveQueryToken777";
		const child = spawn(
			process.execPath,
			["--experimental-strip-types", CLI, "mcp-proxy"],
			{
				env: {
					...process.env,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
					CAMUNDA_BASE_URL: undefined,
					CAMUNDA_REST_ADDRESS: `http://127.0.0.1:${addr.port}/mcp/cluster?tok=${secretTok}`,
					CAMUNDA_AUTH_STRATEGY: "NONE",
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const exited = new Promise<number | null>((res) => {
			child.once("close", (code) => res(code));
		});

		try {
			const started = await pollUntil(
				async () => stderr.includes("MCP proxy started successfully"),
				DEFAULT_CLI_TIMEOUT,
				50,
			);
			assert.ok(started, `mcp-proxy did not start in time; stderr:\n${stderr}`);
		} finally {
			child.kill("SIGTERM");
			await exited;
		}

		assert.ok(!stdout.includes(secretTok), stdout);
		assert.ok(!stderr.includes(secretTok), stderr);
		assert.match(
			stderr,
			new RegExp(
				`Connecting to remote MCP server at: http://127\\.0\\.0\\.1:${addr.port}/mcp/cluster\\?<redacted>`,
			),
		);
	});

	test("redacts password, query token, and extra error properties in --verbose mode", () => {
		dataDir = makeDataDir("text");
		const secretPw = "verbosePass999";
		const secretTok = "verboseTok888";

		for (const address of [
			`http://u:${secretPw}@127.0.0.1:59999/custom?tok=${secretTok}/v2`,
			`http://u:${secretPw}@bad host:59999/custom?tok=${secretTok}`,
		]) {
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", CLI, "mcp-proxy", "--verbose"],
				{
					encoding: "utf-8",
					stdio: "pipe",
					timeout: DEFAULT_CLI_TIMEOUT,
					env: {
						...process.env,
						HOME: "/tmp/c8ctl-test-nonexistent-home",
						C8CTL_DATA_DIR: dataDir,
						CAMUNDA_BASE_URL: undefined,
						CAMUNDA_REST_ADDRESS: address,
						CAMUNDA_AUTH_STRATEGY: "NONE",
					},
				},
			);

			assert.notStrictEqual(result.status, 0);
			assert.ok(!result.stdout.includes(secretPw), result.stdout);
			assert.ok(!result.stdout.includes(secretTok), result.stdout);
			assert.ok(!result.stderr.includes(secretPw), result.stderr);
			assert.ok(!result.stderr.includes(secretTok), result.stderr);
		}
	});
});
