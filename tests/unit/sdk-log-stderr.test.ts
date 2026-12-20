/**
 * Camunda SDK log lines must never reach stdout. stdout is reserved for
 * command results so `--json` output stays a single parseable document.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { c8WithEnv } from "../utils/cli.ts";

describe("SDK logging is routed to stderr", () => {
	for (const [label, extraArgs, env] of [
		["--verbose (trace)", ["--verbose"], {}],
		["CAMUNDA_SDK_LOG_LEVEL=debug", [], { CAMUNDA_SDK_LOG_LEVEL: "debug" }],
		["C8CTL_DEBUG=1", [], { C8CTL_DEBUG: "1" }],
	] as const) {
		test(`${label}: stdout has no SDK log lines in --json mode`, async () => {
			const result = await c8WithEnv(
				{ ...env, CAMUNDA_BASE_URL: "http://127.0.0.1:1/v2" },
				"--json",
				...extraArgs,
				"list",
				"pi",
			);
			assert.doesNotMatch(result.stdout, /\[camunda-sdk\]/);
			assert.match(result.stderr, /\[camunda-sdk\]\[debug\]/);
		});
	}

	test("SDK logging is silent by default", async () => {
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: "http://127.0.0.1:1/v2" },
			"--json",
			"list",
			"pi",
		);
		assert.doesNotMatch(result.stdout, /\[camunda-sdk\]/);
		assert.doesNotMatch(result.stderr, /\[camunda-sdk\]/);
	});

	test("hub: CAMUNDA_SDK_LOG_LEVEL=debug logs to stderr, not --json stdout", async () => {
		const result = await c8WithEnv(
			{
				CAMUNDA_SDK_LOG_LEVEL: "debug",
				CAMUNDA_HUB_ADDRESS: "http://127.0.0.1:1",
				CAMUNDA_AUTH_STRATEGY: "NONE",
			},
			"--json",
			"hub",
			"info",
			"get",
		);
		assert.doesNotMatch(result.stdout, /\[camunda-sdk\]/);
		assert.match(result.stderr, /\[camunda-sdk\]\[debug\]/);
	});
});

// --verbose must not print query tokens or scheme-less passwords.
describe("SDK log lines are redacted", () => {
	const TOKEN_A = "tokAAAAsecret";
	const TOKEN_B = "tokBBBBsecret";
	const PASSWORD = "pwSecret";

	test("config dump masks the query of the REST address and OAuth URL", async () => {
		const result = await c8WithEnv(
			{
				CAMUNDA_BASE_URL: "",
				CAMUNDA_REST_ADDRESS: `http://127.0.0.1:1/core?access_token=${TOKEN_A}`,
				CAMUNDA_OAUTH_URL: `http://127.0.0.1:1/auth/token?client_assertion=${TOKEN_B}`,
				CAMUNDA_CLIENT_ID: "client",
				CAMUNDA_CLIENT_SECRET: "s3cr3t-",
			},
			"--verbose",
			"get",
			"topology",
		);
		assert.match(result.stderr, /config\.hydrated/);
		assert.doesNotMatch(result.stderr, new RegExp(TOKEN_A));
		assert.doesNotMatch(result.stderr, new RegExp(TOKEN_B));
	});

	test("CAMUNDA_BASE_URL with a query token is masked", async () => {
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: `http://127.0.0.1:1/core?access_token=${TOKEN_A}` },
			"--verbose",
			"get",
			"topology",
		);
		assert.match(result.stderr, /\[camunda-sdk\]/);
		assert.doesNotMatch(result.stderr, new RegExp(TOKEN_A));
	});

	test("telemetry lines mask the password of a scheme-less address", async () => {
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: `user:${PASSWORD}@127.0.0.1:1` },
			"--verbose",
			"get",
			"topology",
		);
		assert.match(result.stderr, /\[camunda-sdk\]/);
		assert.doesNotMatch(result.stderr, new RegExp(PASSWORD));
	});

	test("scheme-less OAuth address with userinfo and a query is masked", async () => {
		const result = await c8WithEnv(
			{
				CAMUNDA_BASE_URL: "http://127.0.0.1:1/v2",
				CAMUNDA_OAUTH_URL: `user:${PASSWORD}@127.0.0.1:1/auth?client_assertion=${TOKEN_B}`,
				CAMUNDA_CLIENT_ID: "client",
				CAMUNDA_CLIENT_SECRET: "client-credential",
			},
			"--verbose",
			"get",
			"topology",
		);
		assert.match(result.stderr, /\[camunda-sdk\]/);
		assert.doesNotMatch(result.stderr, new RegExp(TOKEN_B));
		assert.doesNotMatch(result.stderr, new RegExp(PASSWORD));
	});

	test("terminal control sequences are stripped before redaction", async () => {
		const result = await c8WithEnv(
			{
				CAMUNDA_BASE_URL: `http://127.0.0.1:1/core?access_\u001b[31mtoken=${TOKEN_A}`,
			},
			"--verbose",
			"get",
			"topology",
		);
		assert.doesNotMatch(result.stderr, new RegExp(TOKEN_A));
		assert.ok(!result.stderr.includes("\u001b[31m"));
	});
});
