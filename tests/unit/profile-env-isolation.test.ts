/**
 * A selected profile is self-contained: CAMUNDA_* variables from the shell
 * or an SDK project's `.env` must not mix into its connection (#773).
 */

import assert from "node:assert";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	cliSdkEnv,
	createClient,
	profileSdkEnv,
	restAddressExactForProfile,
} from "../../src/core/client.ts";
import { addProfile, resolveTenantId } from "../../src/core/config.ts";
import { c8ctl } from "../../src/core/runtime.ts";
import { createClusterClient } from "../../src/services/index.ts";
import { assertIsolatedUserDataDir } from "../utils/isolate-user-data-dir.ts";

const LEAKING_ENV: Record<string, string> = {
	CAMUNDA_REST_ADDRESS: "http://env-host:8088",
	CAMUNDA_AUTH_STRATEGY: "NONE",
	CAMUNDA_CLIENT_ID: "env-id",
	CAMUNDA_CLIENT_SECRET: "env-secret",
	CAMUNDA_OAUTH_URL: "https://env-oauth/token",
	CAMUNDA_TOKEN_AUDIENCE: "env-aud",
	CAMUNDA_OAUTH_SCOPE: "env-scope",
	CAMUNDA_DEFAULT_TENANT_ID: "env-tenant",
	CAMUNDA_REST_ADDRESS_EXACT: "true",
	CAMUNDA_OAUTH_TIMEOUT_MS: "1234",
};

describe("selected profile ignores CAMUNDA_* env vars (#773)", () => {
	let saved: Record<string, string | undefined>;
	let savedProfile: string | undefined;

	beforeEach(() => {
		saved = {};
		for (const [key, value] of Object.entries(LEAKING_ENV)) {
			saved[key] = process.env[key];
			process.env[key] = value;
		}
		saved.CAMUNDA_BASE_URL = process.env.CAMUNDA_BASE_URL;
		delete process.env.CAMUNDA_BASE_URL;
		savedProfile = c8ctl.activeProfile;
		c8ctl.activeProfile = undefined;
		assertIsolatedUserDataDir();
		addProfile({
			name: "isolated",
			baseUrl: "http://profile-host:8080",
			clientId: "profile-id",
			clientSecret: "profile-secret",
		});
	});

	afterEach(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		c8ctl.activeProfile = savedProfile;
	});

	for (const [label, select] of [
		["--profile", () => "isolated"],
		[
			"session profile",
			() => {
				c8ctl.activeProfile = "isolated";
				return undefined;
			},
		],
	] as const) {
		test(`${label}: no key leaks from the environment`, () => {
			const profileFlag = select();
			const config = createClient(profileFlag).getConfig();
			assert.strictEqual(config.restAddress, "http://profile-host:8080/v2");
			assert.strictEqual(config.restAddressExact, false);
			assert.strictEqual(config.auth.strategy, "OAUTH");
			assert.strictEqual(config.oauth.clientId, "profile-id");
			assert.notStrictEqual(config.oauth.oauthUrl, "https://env-oauth/token");
			assert.notStrictEqual(config.tokenAudience, "env-aud");
			assert.notStrictEqual(config.oauth.scope, "env-scope");
			assert.notStrictEqual(config.defaultTenantId, "env-tenant");
			assert.notStrictEqual(config.oauth.timeoutMs, 1234);
			assert.strictEqual(resolveTenantId(profileFlag), "<default>");
			assert.strictEqual(restAddressExactForProfile(profileFlag), false);
			// Deploys get their env from cliSdkEnv: no CAMUNDA_* connection keys.
			const env = cliSdkEnv(profileFlag);
			assert.strictEqual(env.CAMUNDA_OAUTH_URL, undefined);
			assert.strictEqual(env.CAMUNDA_TOKEN_AUDIENCE, undefined);
		});
	}

	test("without a profile, env vars still apply", () => {
		const config = createClient().getConfig();
		assert.strictEqual(config.restAddress, "http://env-host:8088");
		assert.strictEqual(config.tokenAudience, "env-aud");
		assert.strictEqual(config.defaultTenantId, "env-tenant");
		assert.strictEqual(resolveTenantId(), "env-tenant");
	});

	test("implicit local profile ignores CAMUNDA_REST_ADDRESS_EXACT like the client", () => {
		delete process.env.CAMUNDA_REST_ADDRESS;
		assert.strictEqual(restAddressExactForProfile(), false);
		assert.strictEqual(createClient().getConfig().restAddressExact, false);
		assert.strictEqual(cliSdkEnv().CAMUNDA_OAUTH_URL, undefined);
	});

	test("without a profile, cliSdkEnv passes the env through", () => {
		assert.strictEqual(
			cliSdkEnv().CAMUNDA_OAUTH_URL,
			"https://env-oauth/token",
		);
		assert.strictEqual(restAddressExactForProfile(), true);
	});

	test("profileSdkEnv keeps CAMUNDA_SDK_LOG_LEVEL and non-CAMUNDA vars", () => {
		assert.deepStrictEqual(
			profileSdkEnv({
				CAMUNDA_SDK_LOG_LEVEL: "debug",
				CAMUNDA_OAUTH_URL: "x",
				PATH: "/bin",
			}),
			{ CAMUNDA_SDK_LOG_LEVEL: "debug", PATH: "/bin" },
		);
	});
});

describe("createClusterClient with a conflicting ctx.env (#773)", () => {
	const env = { ...LEAKING_ENV, CAMUNDA_SDK_LOG_LEVEL: "warn" };

	beforeEach(() => {
		assertIsolatedUserDataDir();
		addProfile({
			name: "isolated-service",
			baseUrl: "http://profile-host:8080",
			clientId: "profile-id",
			clientSecret: "profile-secret",
		});
	});

	test("a profile target ignores CAMUNDA_* connection keys but keeps the log level", async () => {
		const { client, defaultTenantId } = await createClusterClient(
			{ target: { profile: "isolated-service" } },
			{ env },
		);
		const config = client.getConfig();
		assert.strictEqual(config.restAddress, "http://profile-host:8080/v2");
		assert.strictEqual(config.restAddressExact, false);
		assert.strictEqual(config.auth.strategy, "OAUTH");
		assert.strictEqual(config.oauth.clientId, "profile-id");
		assert.notStrictEqual(config.oauth.oauthUrl, "https://env-oauth/token");
		assert.notStrictEqual(config.tokenAudience, "env-aud");
		assert.notStrictEqual(config.oauth.scope, "env-scope");
		assert.notStrictEqual(config.oauth.timeoutMs, 1234);
		assert.notStrictEqual(defaultTenantId, "env-tenant");
		assert.strictEqual(config.logLevel, "warn");
	});

	test("a cluster target still takes settings from ctx.env", async () => {
		const { client } = await createClusterClient(
			{ target: { cluster: { baseUrl: "http://cluster-host:8080" } } },
			{ env },
		);
		const config = client.getConfig();
		assert.strictEqual(config.tokenAudience, "env-aud");
		assert.strictEqual(config.oauth.timeoutMs, 1234);
		assert.strictEqual(config.logLevel, "warn");
	});
});
