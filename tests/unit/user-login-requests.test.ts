/**
 * Cluster requests of a profile with a user login (#997): which credential
 * they send, and that nothing is sent when the login gives no token.
 */

import assert from "node:assert";
import {
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { type C8ctlContext, C8ctlError } from "../../src/core/index.ts";
import { createTargetClient, resolveTarget } from "../../src/core/target.ts";
import {
	addProfile,
	authLogin,
	authLogout,
	callOperation,
	rawRequest,
	trustAuthHost,
} from "../../src/services/index.ts";
import { createCamundaFetch } from "../../src/utils/command-local/mcp-proxy-helpers.ts";
import { c8WithOptions } from "../utils/cli.ts";
import { type FakeIdp, startFakeIdp } from "../utils/fake-idp.ts";
import { makeMockLogger } from "../utils/mocks.ts";

// The login client refuses a directory that the group can write to.
process.umask(0o022);

let dir: string;
let dataDir: string;
let idp: FakeIdp;
let ctx: C8ctlContext;

const BASIC = `Basic ${Buffer.from("machine:pw").toString("base64")}`;

beforeEach(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "c8ctl-user-login-")));
	dataDir = join(dir, "data");
	idp = await startFakeIdp();
	ctx = {
		dataDir,
		modelerDir: join(dir, "modeler"),
		openUrl: (url) => {
			void idp.browse(url);
		},
	};
});

afterEach(async () => {
	await idp.close();
	rmSync(dir, { recursive: true, force: true });
});

/** A profile with machine credentials, as in the regression case of #997. */
async function saveProfile(name: string, baseUrl = idp.url) {
	await addProfile(
		{ profile: { name, baseUrl, username: "machine", password: "pw" } },
		ctx,
	);
}

async function login(name: string) {
	await trustAuthHost({ issuer: idp.url, host: idp.host }, ctx);
	await authLogin({ profile: name }, ctx);
	idp.requests.length = 0;
}

/** A login whose access token expired and whose refresh is refused. */
async function expiredLogin(name: string) {
	idp.tokenLifetime = 1;
	await login(name);
	idp.refuseRefresh = true;
	await setTimeout(1100);
}

const topology = (profile: string) =>
	callOperation(
		{ target: { profile }, operation: "getTopology", input: {} },
		ctx,
	);

const sent = () => idp.requests.map((r) => r.authorization);

const cli = (...args: string[]) =>
	c8WithOptions(
		{
			isolatedEnv: true,
			env: { C8CTL_DATA_DIR: dataDir, HOME: dir, USERPROFILE: dir },
		},
		...args,
	);

const isLoginRequired = (error: unknown) => {
	assert.ok(error instanceof C8ctlError);
	assert.strictEqual(error.code, "login-required");
	assert.match(error.message, /c8ctl auth login --profile "p"/);
	return true;
};

describe("requests of a profile with a user login", () => {
	test("the login wins over machine credentials, until the logout", async () => {
		await saveProfile("p");
		await topology("p");
		assert.deepStrictEqual(sent(), [BASIC]);

		await login("p");
		await topology("p");
		assert.strictEqual(sent().length, 1);
		assert.match(sent()[0] ?? "", /^Bearer ey/);

		await authLogout({ profile: "p" }, ctx);
		idp.requests.length = 0;
		await topology("p");
		assert.deepStrictEqual(sent(), [BASIC]);
	});

	test("a login that gives no token sends nothing: no fallback", async () => {
		await saveProfile("p");
		await expiredLogin("p");
		await assert.rejects(topology("p"), isLoginRequired);
		await assert.rejects(
			rawRequest(
				{
					method: "GET",
					url: `${idp.url}/x`,
					auth: resolveTarget({ profile: "p" }, ctx).config,
				},
				ctx,
			),
			isLoginRequired,
		);
		assert.deepStrictEqual(sent(), []);
	});

	test("a refused refresh after a 401 fails without another request", async () => {
		await saveProfile("p");
		await login("p");
		await topology("p");
		const token = sent()[0] ?? "";
		idp.requests.length = 0;
		idp.rejected.add(token);
		idp.refuseRefresh = true;
		await assert.rejects(topology("p"), isLoginRequired);
		assert.deepStrictEqual(sent(), [token]);
	});

	test("an untrusted host and a damaged login file send nothing", async () => {
		await saveProfile("p");
		await login("p");
		writeFileSync(
			join(dataDir, "auth-hosts.json"),
			JSON.stringify({ allowedHosts: {} }),
		);
		await assert.rejects(topology("p"), (error) => {
			assert.ok(error instanceof C8ctlError);
			assert.strictEqual(error.code, "host-not-allowed");
			return true;
		});
		await trustAuthHost({ issuer: idp.url, host: idp.host }, ctx);
		for (const file of readdirSync(join(dataDir, "auth"))) {
			if (file.endsWith(".json")) {
				writeFileSync(join(dataDir, "auth", file), "{");
			}
		}
		await assert.rejects(topology("p"), C8ctlError);
		assert.deepStrictEqual(sent(), []);
	});

	test("a 401 refreshes the token and sends the request once more", async () => {
		await saveProfile("p");
		await login("p");
		const client = createTargetClient(
			resolveTarget({ profile: "p" }, ctx).config,
			ctx,
		);
		const ways: Record<string, () => Promise<unknown>> = {
			sdk: () => topology("p"),
			raw: () =>
				rawRequest(
					{
						method: "GET",
						url: `${idp.url}/v2/topology`,
						auth: resolveTarget({ profile: "p" }, ctx).config,
					},
					ctx,
				),
			"mcp-proxy": () =>
				createCamundaFetch(client, makeMockLogger())(
					`${idp.url}/v2/topology`,
					{},
				),
		};
		for (const [name, send] of Object.entries(ways)) {
			idp.requests.length = 0;
			await send();
			const [token = ""] = sent();
			idp.rejected.add(token);
			idp.requests.length = 0;
			await send();
			assert.strictEqual(sent().length, 2, name);
			assert.strictEqual(sent()[0], token, name);
			assert.match(sent()[1] ?? "", /^Bearer ey/, name);
			assert.notStrictEqual(sent()[1], token, name);
		}
	});

	test("each physical tenant uses its own login, others keep theirs", async () => {
		await saveProfile("a", `${idp.url}/physical-tenants/a`);
		await saveProfile("b", `${idp.url}/physical-tenants/b`);
		await saveProfile("c", `${idp.url}/physical-tenants/c`);
		await login("a");
		await login("b");
		for (const name of ["a", "b", "c"]) await topology(name);
		assert.deepStrictEqual(
			idp.requests.map((r) => r.path),
			["a", "b", "c"].map((t) => `/physical-tenants/${t}/v2/topology`),
		);
		const [a, b, c] = sent();
		assert.match(a ?? "", /^Bearer ey/);
		assert.match(b ?? "", /^Bearer ey/);
		assert.notStrictEqual(a, b);
		assert.strictEqual(c, BASIC);
	});
});

describe("commands of a profile with a user login", () => {
	test("a command and the feel plugin send the token, or fail", async () => {
		await saveProfile("p");
		await login("p");
		const commands = [
			["get", "topology", "--profile", "p"],
			["list", "process-definitions", "--profile", "p"],
			["deploy", "tests/fixtures/simple.bpmn", "--profile", "p"],
			["feel", "evaluate", "=1", "--engine", "cluster", "--profile", "p"],
		];
		for (const args of commands) {
			idp.requests.length = 0;
			const result = await cli(...args);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.ok(sent().length > 0);
			for (const value of sent()) assert.match(value ?? "", /^Bearer ey/);
		}
		await authLogout({ profile: "p" }, ctx);
		await expiredLogin("p");
		for (const args of commands) {
			idp.requests.length = 0;
			const result = await cli(...args);
			assert.notStrictEqual(result.status, 0);
			assert.match(result.stderr, /c8ctl auth login --profile "p"/);
			assert.deepStrictEqual(sent(), []);
		}
	});

	test("mcp-proxy sends the token, only to an allowed host", async () => {
		await saveProfile("p");
		await login("p");
		// The fake cluster has no MCP endpoint, so the proxy gives up.
		await cli("mcp-proxy", "--profile", "p");
		assert.strictEqual(idp.requests[0]?.path, "/mcp/cluster");
		for (const value of sent()) assert.match(value ?? "", /^Bearer ey/);

		// A host the user did not approve gets nothing.
		idp.requests.length = 0;
		writeFileSync(
			join(dataDir, "auth-hosts.json"),
			JSON.stringify({ allowedHosts: {} }),
		);
		const result = await cli("mcp-proxy", "--profile", "p");
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr, /gave no token.*auth-hosts\.json/s);
		assert.deepStrictEqual(sent(), []);
	});

	test("environment variables only: a stored login is not used", async () => {
		await saveProfile("p");
		await login("p");
		const result = await c8WithOptions(
			{
				isolatedEnv: true,
				env: {
					C8CTL_DATA_DIR: dataDir,
					HOME: dir,
					USERPROFILE: dir,
					CAMUNDA_BASE_URL: idp.url,
					CAMUNDA_USERNAME: "machine",
					CAMUNDA_PASSWORD: "pw",
				},
			},
			"get",
			"topology",
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(sent(), [BASIC]);
	});

	test("the login client is loaded only for a profile with a login", async () => {
		await saveProfile("p");
		const hook = `import { registerHooks } from "node:module";
			registerHooks({ resolve(specifier, context, next) {
				if (specifier.includes("security-client")) console.error("LOADED");
				return next(specifier, context);
			} });`;
		const loads = async () => {
			const result = await c8WithOptions(
				{
					isolatedEnv: true,
					env: { C8CTL_DATA_DIR: dataDir, HOME: dir, USERPROFILE: dir },
					nodeArgs: [
						"--import",
						`data:text/javascript,${encodeURIComponent(hook)}`,
					],
				},
				"get",
				"topology",
				"--profile",
				"p",
			);
			assert.strictEqual(result.status, 0, result.stderr);
			return result.stderr.includes("LOADED");
		};
		assert.strictEqual(await loads(), false);
		await login("p");
		assert.strictEqual(await loads(), true);
	});
});
