/**
 * Golden output of the curated commands that are generated operations
 * declared in the registry (`resourceOperations`, #1406).
 *
 * For each command: the text, `--json` and `--dry-run` output (text and
 * json mode) and the requests it sends must stay byte-identical to the
 * hand-written commands they replaced. The expected values in
 * `tests/fixtures/golden/pass-throughs.json` were recorded from those
 * commands against this stub server (`C8CTL_GOLDEN_RECORD=1` rewrites
 * the file).
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

const FIXTURE = resolve(
	import.meta.dirname,
	"../fixtures/golden/pass-throughs.json",
);
const RECORD = process.env.C8CTL_GOLDEN_RECORD === "1";

const KEY = "2251799813685001";

/** The commands, as CLI arguments. */
const CASES: Record<string, string[]> = {
	"cancel process-instance": ["cancel", "pi", KEY],
	"suspend process-instance": ["suspend", "pi", KEY],
	"resume process-instance": ["resume", "pi", KEY],
	"get topology": ["get", "topology"],
	"complete user-task": ["complete", "ut", KEY],
	"complete user-task --variables": [
		"complete",
		"ut",
		KEY,
		"--variables",
		'{"a":1,"b":"x"}',
	],
	"complete job": ["complete", "job", KEY],
	"complete job --variables": [
		"complete",
		"job",
		KEY,
		"--variables",
		'{"a":1}',
	],
	"fail job": ["fail", "job", KEY],
	"fail job --retries --errorMessage": [
		"fail",
		"job",
		KEY,
		"--retries",
		"2",
		"--errorMessage",
		"no luck",
	],
	"delete resource": ["delete", "resource", KEY],
	"delete resource --deleteHistory": [
		"delete",
		"resource",
		KEY,
		"--deleteHistory",
	],
	"publish message": ["publish", "message", "order-paid"],
	"publish message --all flags": [
		"publish",
		"message",
		"order-paid",
		"--correlationKey",
		"order-1",
		"--variables",
		'{"paid":true}',
		"--timeToLive",
		"60000",
	],
	"get user": ["get", "user", "alice"],
	"delete user": ["delete", "user", "alice"],
	"get role": ["get", "role", "admin"],
	"delete role": ["delete", "role", "admin"],
	"get group": ["get", "group", "team"],
	"delete group": ["delete", "group", "team"],
	"get tenant": ["get", "tenant", "acme"],
	"delete tenant": ["delete", "tenant", "acme"],
	"get mapping-rule": ["get", "mapping-rule", "rule-1"],
	"delete mapping-rule": ["delete", "mapping-rule", "rule-1"],
	"get authorization": ["get", "authorization", KEY],
	"delete authorization": ["delete", "authorization", KEY],
};

/** One recorded run: exit status, stdout, stderr and the requests sent. */
interface Run {
	status: number | null;
	stdout: string;
	stderr: string;
	requests: string[];
}

type Golden = Record<string, Record<string, Run>>;

/** A stub cluster that records the requests it receives. */
function stubCluster(requests: string[]): Server {
	return createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const url = (req.url ?? "").replace(/^\/v2/, "");
			requests.push(`${req.method} ${url} ${raw}`);
			if (req.method === "GET") {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ path: url, name: "stub" }));
				return;
			}
			if (url === "/messages/publication") {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ messageKey: KEY, tenantId: "<default>" }));
				return;
			}
			if (url.endsWith("/deletion") && raw.includes("deleteHistory")) {
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						resourceKey: KEY,
						batchOperation: { batchOperationKey: "42" },
					}),
				);
				return;
			}
			res.statusCode = 204;
			res.end();
		});
	});
}

function dataDir(outputMode: "text" | "json"): string {
	const dir = mkdtempSync(join(tmpdir(), `c8ctl-golden-${outputMode}-`));
	writeFileSync(join(dir, "session.json"), JSON.stringify({ outputMode }));
	return dir;
}

const DIRS = { text: dataDir("text"), json: dataDir("json") };

/** The variants of each case: session mode and extra flags. */
const VARIANTS: Record<string, ["text" | "json", string[]]> = {
	text: ["text", []],
	"--json": ["text", ["--json"]],
	"--dry-run": ["text", ["--dry-run"]],
	"--dry-run (json mode)": ["json", ["--dry-run"]],
};

/** Run the CLI against its own stub cluster, so runs can overlap. */
async function run(mode: "text" | "json", args: string[]): Promise<Run> {
	const requests: string[] = [];
	const server = stubCluster(requests);
	const port = await listenOnLoopback(server);
	const baseUrl = `http://127.0.0.1:${port}/v2`;
	try {
		const result = await c8WithOptions(
			{
				env: {
					CAMUNDA_BASE_URL: baseUrl,
					CAMUNDA_AUTH_STRATEGY: "NONE",
					C8CTL_DATA_DIR: DIRS[mode],
					C8CTL_OUTPUT_MODE: undefined,
				},
			},
			...args,
		);
		// The stub's port changes per run; pin it so the fixture is stable.
		const pin = (s: string) => s.split(baseUrl).join("http://stub/v2");
		return {
			status: result.status,
			stdout: pin(result.stdout),
			stderr: pin(result.stderr),
			requests,
		};
	} finally {
		await new Promise<void>((done) => server.close(() => done()));
	}
}

const golden: Golden = RECORD ? {} : JSON.parse(readFileSync(FIXTURE, "utf8"));

after(() => {
	if (!RECORD) return;
	// Write in case and variant order, so a re-record diffs cleanly.
	const ordered = Object.fromEntries(
		Object.keys(CASES).map((name) => [
			name,
			Object.fromEntries(
				Object.keys(VARIANTS).map((variant) => [
					variant,
					golden[name]?.[variant],
				]),
			),
		]),
	);
	writeFileSync(FIXTURE, `${JSON.stringify(ordered, null, "\t")}\n`);
});

describe("golden: pass-through commands", { concurrency: 8 }, () => {
	for (const [name, args] of Object.entries(CASES)) {
		describe(name, { concurrency: true }, () => {
			for (const [variant, [mode, extra]] of Object.entries(VARIANTS)) {
				test(variant, async () => {
					const actual = await run(mode, [...args, ...extra]);
					if (RECORD) {
						golden[name] = { ...golden[name], [variant]: actual };
						return;
					}
					assert.deepStrictEqual(actual, golden[name]?.[variant]);
				});
			}
		});
	}
});
