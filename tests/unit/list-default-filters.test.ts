/**
 * Default filters of the `list` commands: `list inc` lists active
 * incidents, `list jobs` created and failed jobs, `list pd` the latest version
 * of each process definition. One line names an applied default; it is never
 * on stdout in JSON mode. The deprecated `search` forms have no defaults.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import {
	defaultStateCriteria,
	stateOrDefault,
} from "../../src/utils/command-local/search-helpers.ts";
import { c8WithEnv } from "../utils/cli.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

interface SearchBody {
	filter?: Record<string, unknown>;
	sort?: unknown;
	page?: { after?: string };
}

let requests: { url: string; body: SearchBody }[] = [];
let server: Server;
let baseUrl = "";

const key = (n: number) => `225179981368500${n}`;

const DEFINITIONS = [1, 3, 2].map((version, i) => ({
	processDefinitionKey: key(i),
	processDefinitionId: `process-${i}`,
	name: "Order",
	version,
	tenantId: "<default>",
}));

const INCIDENTS = ["RESOLVED", "ACTIVE", "ACTIVE"].map((state, i) => ({
	incidentKey: key(i),
	errorType: "JOB_NO_RETRIES",
	errorMessage: "boom",
	state,
	processInstanceKey: key(9),
	processDefinitionId: "order",
	tenantId: "<default>",
}));

/** One item per page; each page reports its own size as the total. */
function definitionPage(body: SearchBody) {
	const index = Number(body.page?.after ?? 0);
	const items = DEFINITIONS.slice(index, index + 1);
	return {
		items,
		page: {
			totalItems: items.length,
			...(items.length ? { endCursor: String(index + 1) } : {}),
		},
	};
}

before(async () => {
	server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => {
			text += chunk;
		});
		req.on("end", () => {
			const url = req.url ?? "";
			const body: SearchBody = text ? JSON.parse(text) : {};
			requests.push({ url, body });
			const items = url.includes("incidents") ? INCIDENTS : [];
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify(
					url.includes("process-definitions")
						? definitionPage(body)
						: { items, page: { totalItems: items.length } },
				),
			);
		});
	});
	baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/v2`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
	requests = [];
});

async function run(...args: string[]) {
	const result = await c8WithEnv(
		{
			CAMUNDA_BASE_URL: baseUrl,
			CAMUNDA_AUTH_STRATEGY: "NONE",
			C8CTL_OUTPUT_MODE: "text",
		},
		...args,
	);
	assert.strictEqual(result.status, 0, result.stderr);
	return result;
}

const keysOf = (stdout: string): string[] =>
	JSON.parse(stdout).map((row: { Key: string }) => row.Key);

describe("list pd lists the latest versions", () => {
	test("reads every page although the total is the page size", async () => {
		const { stdout } = await run("--json", "list", "pd");
		assert.deepStrictEqual(keysOf(stdout), [key(0), key(1), key(2)]);
		assert.strictEqual(requests[0].body.filter?.isLatestVersion, true);
	});

	test("--newest sorts here, then applies --limit, and sends no sort", async () => {
		const { stdout } = await run(
			...["--json", "list", "pd", "--newest", "--limit=2"],
		);
		assert.deepStrictEqual(keysOf(stdout), [key(1), key(2)]);
		for (const { body } of requests) assert.strictEqual(body.sort, undefined);
	});

	test("--allVersions, --version and --key remove the filter and the line", async () => {
		for (const flag of ["--allVersions", "--version=1", `--key=${key(0)}`]) {
			requests = [];
			const { stdout, stderr } = await run("list", "pd", flag);
			assert.ok(!("isLatestVersion" in (requests[0].body.filter ?? {})), flag);
			assert.doesNotMatch(stdout + stderr, /\(default, use/, flag);
		}
	});
});

describe("list inc --includeCalled", () => {
	const args = ["inc", `--processInstanceKey=${key(9)}`, "--includeCalled"];

	test("applies the default state to the results, before --limit", async () => {
		const { stdout } = await run("--json", "list", ...args, "--limit=2");
		assert.deepStrictEqual(keysOf(stdout), [key(1), key(2)]);
		assert.ok(!("state" in (requests[0].body.filter ?? {})));
	});

	test("--state=any and search inc keep every state", async () => {
		for (const command of [
			["list", ...args, "--state=any"],
			["search", ...args],
		]) {
			const { stdout } = await run("--json", ...command);
			assert.strictEqual(keysOf(stdout).length, 3, command.join(" "));
		}
	});
});

describe("the line naming the default filter", () => {
	const LINES: [string, RegExp][] = [
		["pi", /where 'state' = "ACTIVE" \(default, use --state=any/],
		["ut", /where 'state' = "CREATED" \(default, use --state=any/],
		["inc", /where 'state' = "ACTIVE" \(default, use --state=any/],
		[
			"jobs",
			/where 'state' = "CREATED" or "FAILED" or "RETRIES_UPDATED" or "TIMED_OUT" \(default, use --state=/,
		],
		["pd", /where 'version' is the latest \(default, use --allVersions/],
	];
	for (const [resource, line] of LINES) {
		test(`list ${resource} prints it, on stderr only with --json`, async () => {
			assert.match((await run("list", resource)).stdout, line);

			const json = await run("--json", "list", resource);
			assert.doesNotMatch(json.stdout, /\(default, use/);
			// An empty result prints nothing on stdout.
			if (json.stdout) assert.ok(Array.isArray(JSON.parse(json.stdout)));
			const messages = json.stderr
				.split("\n")
				.filter((text) => text.startsWith("{"))
				.map((text) => String(JSON.parse(text).message));
			assert.ok(
				messages.some((message) => line.test(message)),
				json.stderr,
			);
		});

		test(`search ${resource} does not print it`, async () => {
			const { stdout, stderr } = await run("search", resource);
			assert.doesNotMatch(stdout + stderr, /\(default, use/);
		});
	}

	test("an explicit --state removes it", async () => {
		for (const resource of ["pi", "ut", "inc", "jobs"]) {
			const { stdout } = await run("list", resource, "--state=any");
			assert.doesNotMatch(stdout, /\(default, use/, resource);
		}
	});
});

describe("default state helpers", () => {
	test("stateOrDefault: a state wins, any removes the filter", () => {
		assert.strictEqual(stateOrDefault(undefined, "ACTIVE"), "ACTIVE");
		assert.strictEqual(stateOrDefault("", "ACTIVE"), "ACTIVE");
		assert.strictEqual(stateOrDefault("RESOLVED", "ACTIVE"), "RESOLVED");
		assert.strictEqual(stateOrDefault("any", "ACTIVE"), undefined);
		assert.strictEqual(stateOrDefault("ANY", "ACTIVE"), undefined);
	});

	test("defaultStateCriteria: names every default state, or nothing", () => {
		assert.strictEqual(
			defaultStateCriteria("Jobs", undefined, ["CREATED", "FAILED"]),
			'Listing Jobs where \'state\' = "CREATED" or "FAILED" (default, use --state=any for every state)',
		);
		assert.strictEqual(
			defaultStateCriteria("Incidents", "RESOLVED", "ACTIVE"),
			undefined,
		);
	});
});
