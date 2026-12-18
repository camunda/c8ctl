/**
 * Golden output of `get incident` and `resolve incident`.
 *
 * Both commands are generated operations declared in the registry
 * (`resourceOperations`). Their text, `--json` and `--dry-run` output, and
 * the request they send, must stay byte-identical to the hand-written
 * commands they replaced. The expected strings below were recorded from
 * those commands against the same stub server.
 */

import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const KEY = "2251799813685001";
const INCIDENT = {
	incidentKey: KEY,
	processDefinitionId: "order",
	processDefinitionKey: "2251799813685000",
	processInstanceKey: "2251799813685002",
	errorType: "JOB_NO_RETRIES",
	errorMessage: "boom",
	elementId: "task",
	elementInstanceKey: "2251799813685003",
	creationTime: "2026-01-01T00:00:00.000Z",
	state: "ACTIVE",
	jobKey: "2251799813685004",
	tenantId: "<default>",
};

let server: Server;
let baseUrl = "";
let requests: string[] = [];

before(async () => {
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const url = req.url ?? "";
			requests.push(`${req.method} ${url} ${raw}`);
			if (url.endsWith("/resolution")) {
				res.statusCode = 204;
				res.end();
				return;
			}
			if (url.endsWith("/incidents/404")) {
				res.statusCode = 404;
				res.setHeader("content-type", "application/problem+json");
				res.end(
					JSON.stringify({
						type: "about:blank",
						title: "NOT_FOUND",
						status: 404,
						detail: "Incident with key '404' not found",
					}),
				);
				return;
			}
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(INCIDENT));
		});
	});
	const port = await listenOnLoopback(server);
	baseUrl = `http://127.0.0.1:${port}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
	requests = [];
});

function dataDir(outputMode: "text" | "json"): string {
	const dir = mkdtempSync(join(tmpdir(), `c8ctl-golden-${outputMode}-`));
	writeFileSync(join(dir, "session.json"), JSON.stringify({ outputMode }));
	return dir;
}

const TEXT_DIR = dataDir("text");
const JSON_DIR = dataDir("json");

function run(mode: "text" | "json", ...args: string[]) {
	return c8WithOptions(
		{
			env: {
				CAMUNDA_BASE_URL: baseUrl,
				CAMUNDA_AUTH_STRATEGY: "NONE",
				C8CTL_DATA_DIR: mode === "text" ? TEXT_DIR : JSON_DIR,
				// The env var overrides the session's output mode; clear it so
				// these cases exercise the saved session mode.
				C8CTL_OUTPUT_MODE: undefined,
			},
		},
		...args,
	);
}

const INCIDENT_PRETTY = `${JSON.stringify(INCIDENT, null, 2)}\n`;
const INCIDENT_LINE = `${JSON.stringify(INCIDENT)}\n`;

describe("golden: get incident", () => {
	test("text output", async () => {
		const result = await run("text", "get", "incident", KEY);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(result.stdout, INCIDENT_PRETTY);
		assert.deepStrictEqual(requests, [`GET /v2/incidents/${KEY} `]);
	});

	test("--json output", async () => {
		const result = await run("text", "get", "inc", KEY, "--json");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(result.stdout, INCIDENT_LINE);
	});

	test("--dry-run output (text and json mode)", async () => {
		const text = await run("text", "get", "incident", KEY, "--dry-run");
		assert.strictEqual(text.status, 0, `stderr: ${text.stderr}`);
		assert.strictEqual(
			text.stdout,
			`{\n  "dryRun": true,\n  "command": "get incident",\n  "method": "GET",\n  "url": "${baseUrl}/incidents/${KEY}"\n}\n`,
		);
		const json = await run("json", "get", "incident", KEY, "--dry-run");
		assert.strictEqual(
			json.stdout,
			`{"dryRun":true,"command":"get incident","method":"GET","url":"${baseUrl}/incidents/${KEY}"}\n`,
		);
		assert.deepStrictEqual(requests, []);
	});

	test("a not-found incident fails with the same message", async () => {
		const result = await run("text", "get", "incident", "404");
		assert.notStrictEqual(result.status, 0);
		assert.match(
			result.stderr,
			/✗ Failed to get incident\n {2}NOT_FOUND .*: Incident with key '404' not found\n/,
		);
	});
});

describe("golden: resolve incident", () => {
	test("text output", async () => {
		const result = await run("text", "resolve", "incident", KEY);
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(result.stdout, `✓ Incident ${KEY} resolved\n`);
		assert.deepStrictEqual(requests, [`POST /v2/incidents/${KEY}/resolution `]);
	});

	test("--json output", async () => {
		const result = await run("text", "resolve", "inc", KEY, "--json");
		// `--json` prints status messages to stderr, keeping stdout for data.
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.strictEqual(result.stdout, "");
		assert.strictEqual(
			result.stderr,
			`{"status":"success","message":"Incident ${KEY} resolved"}\n`,
		);
	});

	test("--dry-run output (text and json mode)", async () => {
		const text = await run("text", "resolve", "incident", KEY, "--dry-run");
		assert.strictEqual(text.status, 0, `stderr: ${text.stderr}`);
		assert.strictEqual(
			text.stdout,
			`{\n  "dryRun": true,\n  "command": "resolve incident",\n  "method": "POST",\n  "url": "${baseUrl}/incidents/${KEY}/resolution",\n  "body": {}\n}\n`,
		);
		const json = await run("json", "resolve", "incident", KEY, "--dry-run");
		assert.strictEqual(
			json.stdout,
			`{"dryRun":true,"command":"resolve incident","method":"POST","url":"${baseUrl}/incidents/${KEY}/resolution","body":{}}\n`,
		);
		assert.deepStrictEqual(requests, []);
	});
});
