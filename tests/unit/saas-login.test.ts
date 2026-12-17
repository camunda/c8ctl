/**
 * The SaaS user login: PKCE and the authorize request, the cluster id of a
 * SaaS cluster URL, the token store, refresh with rotation, and which token
 * a call gets (the Hub token for Hub, each cluster its own token).
 *
 * Every token is written to a temp directory of the test only.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	authorizeUrl,
	clientFetchOf,
	createClientFromConfig,
	createPkce,
	deleteAllTokens,
	getSaasAccessToken,
	listTokens,
	parseSaasClusterUrl,
	readToken,
	type SaasLoginTarget,
	type SaasStageConfig,
	saasClusterTokenProvider,
	saasHubTokenProvider,
	saasStageConfig,
	saasUserClusterOf,
	startLoopback,
	writeToken,
} from "../../src/core/index.ts";

const CLUSTER_A = "11111111-2222-4333-8444-555555555555";
const CLUSTER_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ENV = { C8CTL_SAAS_CLIENT_ID: "test-client", CI: "1" };
const DEV: SaasStageConfig = saasStageConfig("dev", ENV);

function tokenResponse(body: Record<string, unknown>, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** A temp token directory per test. */
function useTempDir(): () => string {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "c8ctl-saas-test-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));
	return () => dir;
}

describe("PKCE and the authorize request", () => {
	test("the challenge is the S256 hash of the verifier", () => {
		const pkce = createPkce();
		assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(
			pkce.challenge,
			createHash("sha256").update(pkce.verifier).digest("base64url"),
		);
		assert.notEqual(pkce.state, createPkce().state);
	});

	const redirectUri = "http://127.0.0.1:28160/callback";

	test("a Hub login asks for the Hub audience and sends no cluster_id", () => {
		const pkce = createPkce();
		const url = new URL(
			authorizeUrl({ config: DEV, target: { kind: "hub" }, redirectUri, pkce }),
		);
		assert.equal(url.origin, "https://weblogin.cloud.dev.ultrawombat.com");
		assert.equal(url.pathname, "/authorize");
		assert.deepEqual(Object.fromEntries(url.searchParams), {
			response_type: "code",
			client_id: "test-client",
			redirect_uri: redirectUri,
			scope: "openid offline_access",
			audience: "hub.dev.ultrawombat.com",
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
			state: pkce.state,
		});
	});

	test("a cluster login asks for the cluster audience and binds the cluster id", () => {
		const url = new URL(
			authorizeUrl({
				config: DEV,
				target: { kind: "cluster", clusterId: CLUSTER_A },
				redirectUri,
				pkce: createPkce(),
			}),
		);
		assert.equal(
			url.searchParams.get("audience"),
			"orchestration.dev.ultrawombat.com",
		);
		assert.equal(url.searchParams.get("cluster_id"), CLUSTER_A);
		assert.equal(url.searchParams.get("scope"), "openid offline_access");
	});

	test("the stage gives the audiences and the login host", () => {
		const prod = saasStageConfig("prod", ENV);
		assert.equal(prod.loginHost, "weblogin.cloud.camunda.io");
		assert.equal(prod.hubAudience, "hub.camunda.io");
		assert.equal(prod.clusterAudience, "orchestration.camunda.io");
		const int = saasStageConfig("int", ENV);
		assert.equal(int.hubAudience, "hub.ultrawombat.com");
		assert.equal(int.clusterAudience, "orchestration.ultrawombat.com");
	});

	test("without a client id there is no login", () => {
		assert.throws(() => saasStageConfig("dev", {}), /C8CTL_SAAS_CLIENT_ID/);
	});
});

describe("the cluster id of a SaaS cluster URL", () => {
	test("is the first path segment, and the host gives the stage", () => {
		assert.deepEqual(
			parseSaasClusterUrl(`https://bru-2.zeebe.camunda.io/${CLUSTER_A}`),
			{ stage: "prod", clusterId: CLUSTER_A },
		);
		assert.deepEqual(
			parseSaasClusterUrl(`https://bru-3.zeebe.ultrawombat.com/${CLUSTER_A}/`),
			{ stage: "int", clusterId: CLUSTER_A },
		);
		assert.deepEqual(
			parseSaasClusterUrl(
				`https://syd-1.zeebe.dev.ultrawombat.com/${CLUSTER_A.toUpperCase()}/v2`,
			),
			{ stage: "dev", clusterId: CLUSTER_A },
		);
	});

	test("other URLs have none", () => {
		for (const url of [
			"http://localhost:8080/v2",
			`http://bru-2.zeebe.camunda.io/${CLUSTER_A}`,
			`https://bru-2.zeebe.example.com/${CLUSTER_A}`,
			"https://bru-2.zeebe.camunda.io/not-a-cluster-id",
			"https://bru-2.zeebe.camunda.io/",
			"not a url",
		]) {
			assert.equal(parseSaasClusterUrl(url), undefined, url);
		}
	});
});

describe("the token store", () => {
	const dir = useTempDir();
	const token = (n: number) => ({
		access_token: `access-${n}`,
		refresh_token: `refresh-${n}`,
		expires_at: 4_000_000_000,
	});

	test("keeps one token for Hub and one per cluster", () => {
		writeToken(dir(), "dev", { kind: "hub" }, token(1));
		writeToken(
			dir(),
			"dev",
			{ kind: "cluster", clusterId: CLUSTER_A },
			token(2),
		);
		writeToken(
			dir(),
			"prod",
			{ kind: "cluster", clusterId: CLUSTER_B },
			token(3),
		);
		assert.deepEqual(readToken(dir(), "dev", { kind: "hub" }), token(1));
		assert.deepEqual(
			readToken(dir(), "dev", { kind: "cluster", clusterId: CLUSTER_A }),
			token(2),
		);
		assert.equal(
			readToken(dir(), "dev", { kind: "cluster", clusterId: CLUSTER_B }),
			undefined,
		);
	});

	test("lists the stored tokens without their contents", () => {
		writeToken(dir(), "dev", { kind: "hub" }, token(1));
		writeToken(
			dir(),
			"dev",
			{ kind: "cluster", clusterId: CLUSTER_A },
			token(2),
		);
		const listed = listTokens(dir());
		assert.deepEqual(listed, [
			{ stage: "dev", kind: "hub", expiresAt: 4_000_000_000 },
			{
				stage: "dev",
				kind: "cluster",
				clusterId: CLUSTER_A,
				expiresAt: 4_000_000_000,
			},
		]);
		assert.doesNotMatch(JSON.stringify(listed), /access-|refresh-/);
	});

	test("logout removes every token", () => {
		writeToken(dir(), "dev", { kind: "hub" }, token(1));
		writeToken(
			dir(),
			"int",
			{ kind: "cluster", clusterId: CLUSTER_A },
			token(2),
		);
		deleteAllTokens(dir());
		assert.deepEqual(listTokens(dir()), []);
	});

	test("token files are readable by the owner only", {
		skip: process.platform === "win32",
	}, () => {
		writeToken(
			dir(),
			"dev",
			{ kind: "cluster", clusterId: CLUSTER_A },
			token(1),
		);
		const file = join(dir(), "dev", "clusters", `${CLUSTER_A}.json`);
		assert.equal(statSync(file).mode & 0o777, 0o600);
	});

	test("a cluster id that is not a uuid never becomes a path", () => {
		assert.throws(
			() =>
				writeToken(
					dir(),
					"dev",
					{ kind: "cluster", clusterId: "../hub" },
					token(1),
				),
			/not a cluster id/,
		);
	});
});

describe("refresh with rotation", () => {
	const dir = useTempDir();
	const target: SaasLoginTarget = { kind: "cluster", clusterId: CLUSTER_A };
	const now = () => 1_000;

	test("a valid token is used as it is", async () => {
		writeToken(dir(), "dev", target, {
			access_token: "a1",
			refresh_token: "r1",
			expires_at: 2_000,
		});
		const access = await getSaasAccessToken({
			dir: dir(),
			config: DEV,
			target,
			now,
			fetch: () => assert.fail("no request expected"),
		});
		assert.equal(access, "a1");
	});

	test("an expired token is refreshed once and the new refresh token is stored", async () => {
		writeToken(dir(), "dev", target, {
			access_token: "a1",
			refresh_token: "r1",
			expires_at: 1_030,
		});
		const forms: URLSearchParams[] = [];
		const fetchImpl: typeof fetch = async (_url, init) => {
			forms.push(new URLSearchParams(String(init?.body)));
			return tokenResponse({
				access_token: "a2",
				refresh_token: "r2",
				expires_in: 900,
			});
		};
		const results = await Promise.all(
			[1, 2, 3].map(() =>
				getSaasAccessToken({
					dir: dir(),
					config: DEV,
					target,
					now,
					fetch: fetchImpl,
				}),
			),
		);
		assert.deepEqual(results, ["a2", "a2", "a2"]);
		assert.equal(forms.length, 1, "one refresh for concurrent callers");
		assert.equal(forms[0].get("grant_type"), "refresh_token");
		assert.equal(forms[0].get("refresh_token"), "r1");
		assert.equal(forms[0].get("client_id"), "test-client");
		assert.deepEqual(readToken(dir(), "dev", target), {
			access_token: "a2",
			refresh_token: "r2",
			expires_at: 1_900,
		});
	});

	test("a revoked refresh token is dropped and asks for a login", async () => {
		writeToken(dir(), "dev", target, {
			access_token: "a1",
			refresh_token: "r1",
			expires_at: 0,
		});
		const fetchImpl: typeof fetch = async () =>
			tokenResponse({ error: "invalid_grant" }, 403);
		await assert.rejects(
			getSaasAccessToken({
				dir: dir(),
				config: DEV,
				target,
				now,
				fetch: fetchImpl,
			}),
			/No SaaS user token for cluster/,
		);
		assert.equal(readToken(dir(), "dev", target), undefined);
	});

	test("without a token, the login runs and its token is stored", async () => {
		const access = await getSaasAccessToken({
			dir: dir(),
			config: DEV,
			target,
			now,
			login: async () => ({
				access_token: "a9",
				refresh_token: "r9",
				expires_at: 1_900,
			}),
		});
		assert.equal(access, "a9");
		assert.equal(readToken(dir(), "dev", target)?.refresh_token, "r9");
	});
});

describe("the loopback redirect", () => {
	test("takes the code of the callback with the right state only", async () => {
		const loopback = await startLoopback({ state: "s1", timeoutMs: 5_000 });
		try {
			assert.match(
				loopback.redirectUri,
				/^http:\/\/127\.0\.0\.1:2816\d\/callback$/,
			);
			const wrong = await fetch(`${loopback.redirectUri}?code=x&state=other`);
			assert.equal(wrong.status, 404);
			const right = await fetch(`${loopback.redirectUri}?code=c1&state=s1`);
			assert.equal(right.status, 200);
			assert.equal(await loopback.code, "c1");
		} finally {
			loopback.close();
		}
	});

	test("an error redirect fails the login", async () => {
		const loopback = await startLoopback({ state: "s2", timeoutMs: 5_000 });
		try {
			const failed = assert.rejects(loopback.code, /denied/);
			await fetch(
				`${loopback.redirectUri}?error=access_denied&error_description=denied&state=s2`,
			);
			await failed;
		} finally {
			loopback.close();
		}
	});
});

describe("which token a call gets", () => {
	const dir = useTempDir();
	const saasUrl = (id: string) =>
		`https://bru-2.zeebe.dev.ultrawombat.com/${id}`;

	function store(target: SaasLoginTarget, access: string) {
		writeToken(dir(), "dev", target, {
			access_token: access,
			refresh_token: `refresh-${access}`,
			expires_at: 4_000_000_000,
		});
	}

	test("a SaaS profile without credentials uses the user login", () => {
		assert.deepEqual(saasUserClusterOf({ baseUrl: saasUrl(CLUSTER_A) }), {
			stage: "dev",
			clusterId: CLUSTER_A,
		});
		for (const own of [
			{ clientId: "id", clientSecret: "secret" },
			{ username: "u", password: "p" },
			{ authStrategy: "NONE" as const },
		]) {
			assert.equal(
				saasUserClusterOf({ baseUrl: saasUrl(CLUSTER_A), ...own }),
				undefined,
			);
		}
		assert.equal(
			saasUserClusterOf({ baseUrl: "http://localhost:8080" }),
			undefined,
		);
	});

	test("each cluster gets its own token, and Hub the Hub token", async () => {
		store({ kind: "hub" }, "hub-token");
		store({ kind: "cluster", clusterId: CLUSTER_A }, "token-a");
		store({ kind: "cluster", clusterId: CLUSTER_B }, "token-b");

		const a = saasClusterTokenProvider(
			{ baseUrl: saasUrl(CLUSTER_A) },
			ENV,
			dir(),
		);
		const b = saasClusterTokenProvider(
			{ baseUrl: saasUrl(CLUSTER_B) },
			ENV,
			dir(),
		);
		assert.equal(await a?.(), "token-a");
		assert.equal(await b?.(), "token-b");

		const hub = saasHubTokenProvider(
			{ ...ENV, CAMUNDA_HUB_ADDRESS: "https://hub.dev.ultrawombat.com" },
			dir(),
		);
		assert.equal(await hub?.(), "hub-token");
		assert.equal(
			saasHubTokenProvider(
				{ ...ENV, CAMUNDA_HUB_ADDRESS: "https://hub.camunda.io" },
				dir(),
			),
			undefined,
			"no Hub login on prod",
		);
	});

	test("a cluster without its own token does not get the Hub token", async () => {
		store({ kind: "hub" }, "hub-token");
		const provider = saasClusterTokenProvider(
			{ baseUrl: saasUrl(CLUSTER_A) },
			ENV,
			dir(),
		);
		await assert.rejects(
			async () => provider?.(),
			/No SaaS user token for cluster/,
		);
	});

	test("the cluster client sends the cluster token as Bearer", async () => {
		store({ kind: "cluster", clusterId: CLUSTER_A }, "token-a");
		const config = { baseUrl: saasUrl(CLUSTER_A) };
		const sent: string[] = [];
		const client = createClientFromConfig(config, {
			env: {},
			tokenProvider: saasClusterTokenProvider(config, ENV, dir()),
			fetch: async (input, init) => {
				sent.push(new Request(input, init).headers.get("authorization") ?? "");
				return new Response("{}");
			},
		});
		await clientFetchOf(client)?.(`${saasUrl(CLUSTER_A)}/v2/topology`);
		assert.deepEqual(sent, ["Bearer token-a"]);
	});
});
