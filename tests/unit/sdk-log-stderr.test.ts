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
