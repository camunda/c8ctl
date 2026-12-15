/**
 * A base URL with userinfo must not leak its password through deploy
 * errors, the network-error URL suffix, or `list profiles` (#1332).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

const SECRET = "CANARYpw42";
const BPMN = join(import.meta.dirname, "..", "fixtures", "simple.bpmn");

function withDataDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-redact-"));
	return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function run(dir: string, baseUrl: string, ...args: string[]) {
	return c8WithOptions(
		{
			env: {
				C8CTL_DATA_DIR: dir,
				CAMUNDA_BASE_URL: baseUrl,
				CAMUNDA_AUTH_STRATEGY: "NONE",
			},
		},
		...args,
	);
}

describe("deploy errors do not print the base URL password", () => {
	for (const json of [true, false]) {
		test(`userinfo in CAMUNDA_BASE_URL (${json ? "--json" : "text"})`, () =>
			withDataDir(async (dir) => {
				const result = await run(
					dir,
					`http://user:${SECRET}@127.0.0.1:9`,
					"deploy",
					BPMN,
					...(json ? ["--json"] : []),
				);
				assert.notEqual(result.status, 0);
				assert.ok(
					!(result.stdout + result.stderr).includes(SECRET),
					result.stdout + result.stderr,
				);
			}));
	}

	describe("a rejection whose problem detail quotes a URL with credentials", () => {
		let server: Server;
		let port = 0;
		before(async () => {
			server = createServer((_req, res) => {
				res.writeHead(400, { "content-type": "application/problem+json" });
				res.end(
					JSON.stringify({
						type: "about:blank",
						title: "INVALID_ARGUMENT",
						status: 400,
						detail: `Connector failed for https://u:${SECRET}@host/x`,
						instance: `https://u:${SECRET}@host/i`,
					}),
				);
			});
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			const address = server.address();
			assert.ok(address && typeof address === "object");
			port = address.port;
		});
		after(() => new Promise<void>((r) => server.close(() => r())));

		for (const json of [true, false]) {
			test(json ? "--json" : "text", () =>
				withDataDir(async (dir) => {
					const result = await run(
						dir,
						`http://127.0.0.1:${port}`,
						"deploy",
						BPMN,
						"--force",
						...(json ? ["--json"] : []),
					);
					const out = result.stdout + result.stderr;
					assert.notEqual(result.status, 0, out);
					assert.match(out, /INVALID_ARGUMENT/);
					assert.ok(!out.includes(SECRET), out);
				}),
			);
		}
	});
});

describe("the network-error URL suffix does not print the password", () => {
	for (const baseUrl of [
		`user:${SECRET}@127.0.0.1:9`,
		`http://user:${SECRET}#x@127.0.0.1:9`,
		`http://user:${SECRET}?x@127.0.0.1:9`,
		`http://user:${SECRET}/x@127.0.0.1:9`,
	]) {
		for (const json of [true, false]) {
			test(`${baseUrl.replace(SECRET, "***")} (${json ? "--json" : "text"})`, () =>
				withDataDir(async (dir) => {
					const result = await run(
						dir,
						baseUrl,
						"list",
						"process-instances",
						"--limit",
						"1",
						...(json ? ["--json"] : []),
					);
					const out = result.stdout + result.stderr;
					assert.notEqual(result.status, 0, out);
					assert.ok(!out.includes(SECRET), out);
				}));
		}
	}
});

describe("profiles do not print the base URL password", () => {
	test("add profile and list profiles", () =>
		withDataDir(async (dir) => {
			const env = { C8CTL_DATA_DIR: dir };
			const added = await c8WithOptions(
				{ env },
				"add",
				"profile",
				"leak",
				"--baseUrl",
				`http://user:${SECRET}@127.0.0.1:9`,
			);
			assert.equal(added.status, 0, added.stdout + added.stderr);
			const listed = await c8WithOptions({ env }, "list", "profiles");
			const out = listed.stdout + listed.stderr;
			assert.equal(listed.status, 0, out);
			assert.match(out, /leak/);
			assert.ok(!out.includes(SECRET), out);
		}));
});

describe("profile imports do not echo the base URL password", () => {
	const baseUrl = `http://user:${SECRET}@127.0.0.1:9`;
	for (const mode of ["--from-env", "--from-file"]) {
		for (const json of [true, false]) {
			test(`${mode} (${json ? "--json" : "text"})`, () =>
				withDataDir(async (dir) => {
					const envFile = join(dir, "cluster.env");
					writeFileSync(envFile, `CAMUNDA_BASE_URL=${baseUrl}\n`);
					const result = await c8WithOptions(
						{
							env: {
								C8CTL_DATA_DIR: dir,
								...(mode === "--from-env" ? { CAMUNDA_BASE_URL: baseUrl } : {}),
							},
						},
						"add",
						"profile",
						"leak",
						...(mode === "--from-env" ? [mode] : [mode, envFile]),
						...(json ? ["--json"] : []),
					);
					const out = result.stdout + result.stderr;
					assert.equal(result.status, 0, out);
					assert.match(out, /leak/);
					assert.ok(!out.includes(SECRET), out);
				}));
		}
	}
});
