/**
 * Cluster requests of a profile with a user login: which credential
 * they send, and that nothing is sent when the login gives no token.
 */

import assert from "node:assert";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
	authHeadersForConfig,
	type C8ctlContext,
	C8ctlError,
	createClientFromConfig,
	type FetchFn,
	isRecord,
	loadClusterSdk,
} from "../../src/core/index.ts";
import { createTargetClient, resolveTarget } from "../../src/core/target.ts";
import {
	addProfile,
	authLogin,
	authLogout,
	callOperation,
	rawRequest,
	trustAuthHost,
	updateProfile,
} from "../../src/services/index.ts";
import { withClientFetch } from "../../src/services/operations.ts";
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

/** A profile with machine credentials, which a stored login must replace. */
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
			env: {
				C8CTL_DATA_DIR: dataDir,
				HOME: dir,
				USERPROFILE: dir,
				C8CTL_CHAT_BASE_URL: idp.url,
				C8CTL_CHAT_MODEL: "test",
			},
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
		const isFailedRetry = (error: unknown) => {
			assert.ok(error instanceof C8ctlError);
			assert.match(error.message, /\(401\), so the request was not sent again/);
			return isLoginRequired(error);
		};
		await assert.rejects(topology("p"), isFailedRetry);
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

	test("a login file or directory that is a dangling link sends nothing", async () => {
		await saveProfile("p");
		await login("p");
		const auth = join(dataDir, "auth");
		const file = readdirSync(auth).find((name) => name.endsWith(".json"));
		assert.ok(file);
		for (const path of [join(auth, file), auth]) {
			rmSync(path, { recursive: true });
			// A junction needs no privilege on Windows, and is a link to lstat.
			symlinkSync(join(dir, "missing"), path, "junction");
			await assert.rejects(topology("p"), { code: "auth-storage-failed" });
			assert.deepStrictEqual(sent(), [], path);
		}
	});

	test("a SaaS profile with a zeebe host sends the token to the api host", async () => {
		await saveProfile("p");
		await login("p");
		await updateProfile(
			{
				name: "p",
				profile: { baseUrl: "https://bru-2.zeebe.camunda.io/cluster-id" },
			},
			ctx,
		);
		await trustAuthHost(
			{ issuer: idp.url, host: "bru-2.api.camunda.io:443" },
			ctx,
		);
		const requests: string[] = [];
		const saas: C8ctlContext = {
			...ctx,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				requests.push(request.url);
				assert.match(request.headers.get("authorization") ?? "", /^Bearer ey/);
				return Response.json({});
			},
		};
		const { config } = resolveTarget({ profile: "p" }, saas);
		await createTargetClient(config, saas).getTopology();
		await rawRequest(
			{ method: "GET", url: `${config.baseUrl}/v2/x`, auth: config },
			saas,
		);
		assert.deepStrictEqual(requests, [
			"https://bru-2.api.camunda.io/cluster-id/v2/topology",
			"https://bru-2.api.camunda.io/cluster-id/v2/x",
		]);

		// Without the login, the profile's own URL stays.
		await authLogout({ profile: "p" }, ctx);
		assert.strictEqual(
			resolveTarget({ profile: "p" }, ctx).config.baseUrl,
			"https://bru-2.zeebe.camunda.io/cluster-id",
		);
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

	test("a client's own fetch also refreshes the token", async () => {
		await loadClusterSdk();
		await saveProfile("p");
		await login("p");
		const { config } = resolveTarget({ profile: "p" }, ctx);
		for (const option of ["fetch", "additionalSdkConfig"]) {
			const paths: string[] = [];
			const own: FetchFn = (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				paths.push(new URL(url).pathname);
				return fetch(input, init);
			};
			const client = createClientFromConfig(config, {
				env: {},
				...(option === "fetch"
					? { fetch: own }
					: { additionalSdkConfig: { fetch: own } }),
			});
			idp.requests.length = 0;
			await client.getTopology();
			idp.rejected.add(sent()[0] ?? "");
			paths.length = 0;
			await client.getTopology();
			assert.ok(paths.includes("/token"), `${option}: ${paths}`);
		}
	});

	test("a cancelled request does not go on to refresh the token", async () => {
		await loadClusterSdk();
		await saveProfile("p");
		await login("p");
		const target = { profile: "p" };
		const { config } = resolveTarget(target, ctx);
		const isCancelled = { code: "cancelled" };
		const count = (path: string, paths: string[]) =>
			paths.filter((p) => p === path).length;
		/** A fetch that cancels once `path` answered. */
		const cancelAfter = (path: string) => {
			const controller = new AbortController();
			const paths: string[] = [];
			const own: FetchFn = async (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				const { pathname } = new URL(url);
				paths.push(pathname);
				const response = await fetch(input, init);
				if (pathname !== path) return response;
				controller.abort();
				// Read it first: the abort must not reach a body still in flight.
				const body = await response
					.clone()
					.text()
					.catch(() => "");
				return new Response(body, response);
			};
			return { own, paths, signal: controller.signal };
		};

		// Cancelled during the refresh: no token is returned, and the login
		// keeps the refreshed tokens.
		const during = cancelAfter("/token");
		await assert.rejects(
			authHeadersForConfig(config, during.own, during.signal, {
				forceRefresh: true,
			}),
			isCancelled,
		);
		assert.strictEqual(count("/token", during.paths), 1);
		await topology("p");

		// Cancelled before the refresh after a 401: none is sent.
		idp.rejected.add(sent()[0] ?? "");
		const before = cancelAfter("/v2/topology");
		const client = createTargetClient(config, {
			...ctx,
			fetch: before.own,
		});
		const send = withClientFetch(client, ctx).fetch;
		assert.ok(send);
		await assert.rejects(
			send(`${idp.url}/v2/topology`, {
				headers: await client.getAuthHeaders(),
				signal: before.signal,
			}),
			isCancelled,
		);
		assert.strictEqual(count("/token", before.paths), 0);

		// The same for mcp-proxy, whose requests do not go through the above.
		const mcp = cancelAfter("/v2/topology");
		const mcpClient = createTargetClient(config, { ...ctx, fetch: mcp.own });
		const sendMcp = createCamundaFetch(mcpClient, makeMockLogger());
		await assert.rejects(
			sendMcp(`${idp.url}/v2/topology`, { signal: mcp.signal }),
			{ name: "AbortError" },
		);
		assert.deepStrictEqual(mcp.paths, ["/v2/topology"]);

		// Cancelled while mcp-proxy refreshes: the request is not sent again.
		const mid = cancelAfter("/token");
		const midClient = createTargetClient(config, { ...ctx, fetch: mid.own });
		await assert.rejects(
			createCamundaFetch(midClient, makeMockLogger())(
				`${idp.url}/v2/topology`,
				{ signal: mid.signal },
			),
			isCancelled,
		);
		assert.strictEqual(count("/v2/topology", mid.paths), 1);
	});

	test("a 401 with an unread clone is still sent once more", async () => {
		await loadClusterSdk();
		await saveProfile("p");
		await login("p");
		const { config } = resolveTarget({ profile: "p" }, ctx);
		const kept: Response[] = [];
		const paths: string[] = [];
		/** Like a host's logging fetch: keeps a clone of each 401 unread. */
		const cloning: FetchFn = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			paths.push(new URL(url).pathname);
			const response = await fetch(input, init);
			if (response.status === 401) kept.push(response.clone());
			return response;
		};
		const bounded = <T>(promise: Promise<T>) =>
			Promise.race([
				promise,
				setTimeout(5000).then(() => {
					throw new Error("the request hung after a 401");
				}),
			]);
		const count = () => paths.filter((p) => p === "/v2/topology").length;

		await topology("p");
		idp.rejected.add(sent()[0] ?? "");
		await bounded(
			rawRequest(
				{ method: "GET", url: `${idp.url}/v2/topology`, auth: config },
				{ ...ctx, fetch: cloning },
			),
		);
		assert.strictEqual(count(), 2);

		idp.requests.length = 0;
		await topology("p");
		idp.rejected.add(sent()[0] ?? "");
		paths.length = 0;
		const client = createTargetClient(config, { ...ctx, fetch: cloning });
		const send = withClientFetch(client, ctx).fetch;
		assert.ok(send);
		const again = await bounded(
			send(`${idp.url}/v2/topology`, {
				headers: await client.getAuthHeaders(),
			}),
		);
		assert.strictEqual(again.status, 200);
		assert.strictEqual(count(), 2);
		assert.ok(kept.length >= 2);
		await Promise.all(kept.map((r) => r.body?.cancel()));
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

	test("feel and chat report why the login gave no token, with its code", async () => {
		await saveProfile("p");
		await login("p");
		const hosts = join(dataDir, "auth-hosts.json");
		const trusted = readFileSync(hosts, "utf-8");
		const feel = ["feel", "evaluate", "=1", "--profile", "p"];
		const chat = ["chat", "--prompt", "hi", "--profile", "p"];
		const fails = async (args: string[], code: string, message: RegExp) => {
			const json = await cli(...args, "--json");
			assert.strictEqual(json.status, 1);
			const line = json.stderr
				.split("\n")
				.find((l) => l.startsWith(`{"status":"error"`));
			const error: unknown = JSON.parse(line ?? "");
			assert.ok(isRecord(error), json.stderr);
			assert.strictEqual(error.code, code, json.stderr);
			assert.match(String(error.message), message);
			const text = await cli(...args);
			assert.strictEqual(text.stderr.split("The login of profile").length, 2);
			assert.match(text.stderr, message);
		};
		for (const args of [feel, chat]) {
			writeFileSync(hosts, "{");
			await fails(args, "invalid-config", /auth-hosts\.json is not valid/);
			writeFileSync(hosts, JSON.stringify({ allowedHosts: {} }));
			await fails(args, "host-not-allowed", /auth-hosts\.json/);
			writeFileSync(hosts, trusted);
			assert.deepStrictEqual(sent(), []);
		}
		// After a 401, the SDK passes on only a copy of the error.
		await topology("p");
		idp.rejected.add(sent()[0] ?? "");
		idp.refuseRefresh = true;
		for (const args of [feel, chat]) {
			await fails(args, "login-required", /was not sent again.*auth login/s);
			idp.requests.length = 0;
		}
	});

	test("every kind of cluster command reports the login that gave no token, and nothing else", async () => {
		await saveProfile("p");
		await login("p");
		const hosts = join(dataDir, "auth-hosts.json");
		const trusted = readFileSync(hosts, "utf-8");
		const bpmn = "tests/fixtures/simple.bpmn";
		const commands = [
			["get", "topology"],
			["list", "process-definitions"],
			["run", bpmn],
			["deploy", bpmn],
			// Skips the version check, so the deployment request itself fails
			["deploy", bpmn, "--force"],
			// The version check at startup fails, so neither starts to watch;
			// --force only continues after failed deployments
			["watch", bpmn],
			["watch", bpmn, "--force"],
		];
		const fails = async (code: string, message: RegExp) => {
			for (const args of commands) {
				const label = args.join(" ");
				idp.requests.length = 0;
				const json = await cli(...args, "--profile", "p", "--json");
				assert.strictEqual(json.status, 1, label);
				const errors = json.stderr
					.split("\n")
					.filter((l) => l.startsWith(`{"status":"error"`))
					.map((l): unknown => JSON.parse(l));
				assert.strictEqual(errors.length, 1, `${label}: ${json.stderr}`);
				assert.ok(isRecord(errors[0]), label);
				assert.strictEqual(errors[0].code, code, label);
				const text = await cli(...args, "--profile", "p");
				assert.match(text.stderr, message, label);
				assert.strictEqual(
					text.stderr.split("The login of profile").length,
					2,
					`${label}: ${text.stderr}`,
				);
				// No advice about the server or the files: nothing was sent
				assert.doesNotMatch(
					text.stderr,
					/fix the resource files|server is not yet ready/,
					label,
				);
				assert.deepStrictEqual(sent(), [], label);
			}
		};
		writeFileSync(hosts, JSON.stringify({ allowedHosts: {} }));
		await fails("host-not-allowed", /auth-hosts\.json/);
		writeFileSync(hosts, trusted);
		await authLogout({ profile: "p" }, ctx);
		await expiredLogin("p");
		await fails("login-required", /c8ctl auth login --profile "p"/);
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
