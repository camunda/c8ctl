/**
 * `c8ctl console --secret-file` run in-process through the dispatch map:
 * the secret is saved and redacted, a failed request removes the file, and
 * a secret that cannot be saved is a typed `secret-not-saved` error. The
 * public contract is pinned by the subprocess tests in
 * console-secret-file.test.ts.
 */

import assert from "node:assert";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { COMMAND_DISPATCH } from "../../src/command-dispatch.ts";
import { isC8ctlError } from "../../src/core/c8ctl-error.ts";
import type { CommandContext } from "../../src/framework/command-framework.ts";
import { createDryRun } from "../../src/framework/command-framework.ts";
import { isProtectedDirectory } from "../../src/utils/command-local/secret-file.ts";
import { listenOnLoopback } from "../utils/http-server.ts";
import {
	makeMockClient,
	makeMockLogger,
	mockProcessExit,
} from "../utils/mocks.ts";

const CONSOLE_ENV = [
	"CAMUNDA_CONSOLE_CLIENT_ID",
	"CAMUNDA_CONSOLE_CLIENT_SECRET",
	"CAMUNDA_CONSOLE_BASE_URL",
	"CAMUNDA_CONSOLE_OAUTH_URL",
	"CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS",
] as const;

const PASSWORD = "pw-in-process-41c2";

/** Whether `text` names `path`, as is or JSON-escaped (Windows backslashes). */
function mentionsPath(text: string, path: string): boolean {
	return (
		text.includes(path) || text.includes(JSON.stringify(path).slice(1, -1))
	);
}

describe("console --secret-file in-process", () => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-console-inproc-"));
	const saved = new Map<string, string | undefined>();
	let server: Server;
	let respond: (res: ServerResponse) => void;
	let onRequest: () => void = () => {};
	let requests = 0;

	before(async () => {
		server = createServer((req, res) => {
			req.resume();
			req.on("end", () => {
				res.setHeader("content-type", "application/json");
				if (req.url === "/oauth/token") {
					res.end(
						JSON.stringify({
							access_token: "t",
							token_type: "Bearer",
							expires_in: 3600,
						}),
					);
					return;
				}
				requests++;
				onRequest();
				respond(res);
			});
		});
		const base = `http://127.0.0.1:${await listenOnLoopback(server)}`;
		for (const name of CONSOLE_ENV) saved.set(name, process.env[name]);
		process.env.CAMUNDA_CONSOLE_CLIENT_ID = "id";
		process.env.CAMUNDA_CONSOLE_CLIENT_SECRET = "console-credential";
		process.env.CAMUNDA_CONSOLE_BASE_URL = base;
		process.env.CAMUNDA_CONSOLE_OAUTH_URL = `${base}/oauth/token`;
		process.env.CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS = "1";
	});

	beforeEach(() => {
		requests = 0;
		onRequest = () => {};
		respond = (res) =>
			res.end(JSON.stringify({ uuid: "m1", name: "m", password: PASSWORD }));
		process.exitCode = undefined;
	});

	after(() => {
		server.close();
		rmSync(dir, { recursive: true, force: true });
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		process.exitCode = undefined;
	});

	function context(out: string[], errors: unknown[][]): CommandContext {
		const record = (message: unknown) => {
			out.push(typeof message === "string" ? message : JSON.stringify(message));
		};
		return {
			client: makeMockClient(),
			logger: makeMockLogger({
				info: record,
				warn: record,
				json: record,
				output: record,
				table: record,
				error: (...args: unknown[]) => {
					errors.push(args);
				},
			}),
			tenantId: undefined,
			resource: "monitoring-client-password",
			positionals: ["rotate", "c1", "m1"],
			sortOrder: "asc",
			sortBy: undefined,
			limit: undefined,
			all: undefined,
			between: undefined,
			dateField: undefined,
			version: undefined,
			isDryRun: false,
			dryRun: createDryRun(false),
			verbose: false,
			quiet: false,
			profile: undefined,
			yes: false,
		};
	}

	async function run(path: string, out: string[], errors: unknown[][]) {
		const load = COMMAND_DISPATCH.get("console:");
		assert.ok(load, "no console command in the dispatch map");
		const command = await load();
		return command.execute(context(out, errors), { "secret-file": path }, [
			"monitoring-client-password",
			"rotate",
			"c1",
			"m1",
		]);
	}

	test("secrets get prints the secret names, never their values", async () => {
		const value = "connector-value-9f3e";
		respond = (res) => res.end(JSON.stringify({ MY_TOKEN: value }));
		const out: string[] = [];
		const errors: unknown[][] = [];
		const load = COMMAND_DISPATCH.get("console:");
		assert.ok(load);
		const command = await load();
		await command.execute(
			{
				...context(out, errors),
				resource: "secrets",
				positionals: ["get", "c1"],
			},
			{},
			["secrets", "get", "c1"],
		);
		assert.strictEqual(requests, 1);
		assert.deepStrictEqual(errors, []);
		const text = out.join("\n");
		assert.ok(!text.includes(value), text);
		assert.ok(text.includes("MY_TOKEN"), text);
	});

	test("saves the secret and prints it redacted with the file", async () => {
		const out: string[] = [];
		const errors: unknown[][] = [];
		const path = join(dir, "ok");
		await run(path, out, errors);
		assert.strictEqual(requests, 1);
		assert.strictEqual(readFileSync(path, "utf8"), PASSWORD);
		assert.deepStrictEqual(errors, []);
		assert.ok(!out.join("\n").includes(PASSWORD));
		assert.ok(mentionsPath(out.join("\n"), path), out.join("\n"));
	});

	test("a failed request removes the file", async () => {
		respond = (res) => {
			res.statusCode = 500;
			res.end(JSON.stringify({ title: "boom" }));
		};
		const path = join(dir, "failed");
		let code: unknown;
		const restore = mockProcessExit((c) => {
			code = c;
		});
		try {
			await assert.rejects(run(path, [], []), /exit/);
		} finally {
			restore();
		}
		assert.strictEqual(code, 1);
		assert.strictEqual(requests, 1);
		// Cleanup removes the reservation only where its directory is protected.
		assert.strictEqual(existsSync(path), !isProtectedDirectory(path));
	});

	test("an empty secret in the response is reported as not saved", async () => {
		respond = (res) =>
			res.end(JSON.stringify({ uuid: "m1", name: "m", password: "" }));
		const out: string[] = [];
		const errors: unknown[][] = [];
		const path = join(dir, "empty");
		await run(path, out, errors);
		assert.strictEqual(requests, 1);
		assert.strictEqual(process.exitCode, 1);
		assert.strictEqual(errors.length, 1);
		assert.match(String(errors[0][0]), /NOT saved/);
		assert.ok(!out.join("\n").includes("secretFile"), out.join("\n"));
		process.exitCode = undefined;
	});

	test("a path replaced during the request is kept and reported as not saved", async () => {
		const path = join(dir, "replaced");
		onRequest = () => {
			unlinkSync(path);
			writeFileSync(path, "not ours");
		};
		const out: string[] = [];
		const errors: unknown[][] = [];
		await run(path, out, errors);
		assert.strictEqual(readFileSync(path, "utf8"), "not ours");
		assert.strictEqual(errors.length, 1);
		const [message, error] = errors[0] ?? [];
		assert.match(String(message), /NOT saved/);
		assert.ok(isC8ctlError(error));
		assert.strictEqual(error.code, "secret-not-saved");
		assert.strictEqual(error.field, "secret-file");
		assert.ok(!JSON.stringify(errors).includes(PASSWORD));
		assert.ok(!out.join("\n").includes(PASSWORD));
		assert.strictEqual(process.exitCode, 1);
	});
});
