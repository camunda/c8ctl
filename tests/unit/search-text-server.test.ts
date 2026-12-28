/**
 * CLI behavioural tests for `search <text>` (#1674) against a local server:
 * how the command's exit code, stdout and stderr report a search that failed
 * among several, and every search failing.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { buildVerbHelp } from "../../src/framework/ui/help-levels.ts";
import { c8, c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

/** Which searches the server rejects: none, process instances only, or all. */
let failing: "none" | "process-instances" | "all" = "none";
let server: Server;
let baseUrl = "";

function forbidden(res: import("node:http").ServerResponse) {
	res.statusCode = 403;
	res.setHeader("content-type", "application/problem+json");
	res.end(
		JSON.stringify({
			type: "about:blank",
			title: "FORBIDDEN",
			status: 403,
			detail: "not allowed",
		}),
	);
}

before(async () => {
	server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			const url = (req.url ?? "").split("?")[0];
			res.setHeader("content-type", "application/json");
			if (url.endsWith("/topology")) {
				res.end(JSON.stringify({ gatewayVersion: "8.10.0", brokers: [] }));
				return;
			}
			if (!url.endsWith("/search")) {
				res.statusCode = 404;
				res.end("{}");
				return;
			}
			if (
				failing === "all" ||
				(failing === "process-instances" &&
					url.endsWith("/process-instances/search"))
			) {
				forbidden(res);
				return;
			}
			const items = url.endsWith("/variables/search")
				? [
						{
							variableKey: "2251799813685101",
							name: "orderRef",
							value: '"order-4711"',
							processInstanceKey: "2251799813685001",
							scopeKey: "2251799813685001",
							tenantId: "<default>",
							isTruncated: false,
						},
					]
				: [];
			res.end(
				JSON.stringify({
					items,
					page: { totalItems: items.length, endCursor: null },
				}),
			);
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
	failing = "none";
});

function run(...args: string[]) {
	return c8WithEnv(
		{
			CAMUNDA_BASE_URL: baseUrl,
			CAMUNDA_AUTH_STRATEGY: "NONE",
			C8CTL_OUTPUT_MODE: "text",
		},
		"search",
		"order-4711",
		...args,
	);
}

describe("search <text> against a server", () => {
	test("one failed search: exit 0, the other results, a warning on stderr", async () => {
		failing = "process-instances";
		const result = await run();

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(result.stdout, /orderRef/);
		assert.doesNotMatch(result.stdout, /search failed/);
		assert.match(result.stderr, /Process instances by .*search failed/i);
	});

	test("one failed search: --json lists the failure in errors", async () => {
		failing = "process-instances";
		const result = await run("--json");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const data = JSON.parse(result.stdout);
		assert.strictEqual(data.variables.length, 1);
		assert.strictEqual(data.variables[0].name, "orderRef");
		assert.strictEqual(data.errors.length, 1);
		assert.strictEqual(data.errors[0].resource, "processInstances");
		assert.strictEqual(data.errors[0].by, "businessId");
	});

	test("every search failing: exit 1, JSON errors on stdout, the message on stderr", async () => {
		failing = "all";
		const result = await run("--json");

		assert.strictEqual(result.status, 1);
		const data = JSON.parse(result.stdout);
		assert.ok(data.errors.length >= 2, result.stdout);
		assert.match(result.stderr, /Every search for 'order-4711' failed/);
		assert.doesNotMatch(result.stdout, /Every search for/);
	});

	test("every search failing: exit 1 and the message on stderr in text mode", async () => {
		failing = "all";
		const result = await run();

		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /Every search for 'order-4711' failed/);
		assert.doesNotMatch(result.stdout, /Every search for/);
	});
});

describe("search <text>: help", () => {
	test("c8ctl help search shows the text forms and their flags", () => {
		// The text `c8ctl help search` prints (the c8() helper runs in JSON mode).
		const text = buildVerbHelp("search")?.text ?? "";
		const result = { stdout: text };

		assert.match(result.stdout, /Usage: c8ctl search <resource> \[flags\]/);
		assert.match(result.stdout, /c8ctl search <text> \[flags\]/);
		assert.match(result.stdout, /c8ctl search --text=<text> \[flags\]/);
		const section = result.stdout.split("Flags of the text search:")[1];
		assert.ok(section, result.stdout);
		for (const flag of ["--text", "--limit", "--sortBy", "--profile"]) {
			assert.ok(section.includes(flag), `${flag} in ${section}`);
		}
		assert.ok(!section.split("\n\n")[0].includes("--between"));
	});

	test("c8ctl help search --json lists the text forms and their flags", async () => {
		const result = await c8("help", "search", "--json");

		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		const data = JSON.parse(result.stdout);
		assert.strictEqual(data.usage, "c8ctl search <resource> [flags]");
		const forms: { usage: string; flags: { name: string }[] }[] = data.forms;
		assert.deepStrictEqual(
			forms.map((f) => f.usage),
			["c8ctl search <text> [flags]", "c8ctl search --text=<text> [flags]"],
		);
		for (const form of forms) {
			const names = form.flags.map((f) => f.name);
			for (const flag of ["--text", "--limit", "--sortBy", "--profile"]) {
				assert.ok(names.includes(flag), `${flag} in ${names}`);
			}
			assert.ok(!names.includes("--between"));
			assert.ok(!names.includes("--dateField"));
		}
	});
});
