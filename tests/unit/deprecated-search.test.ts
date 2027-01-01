/**
 * Deprecated `search` forms: `search pi|pd|ut|inc|jobs|users`
 * print one deprecation notice on stderr naming their `list` replacement,
 * and send the same request as that replacement.
 *
 * All tests run the CLI as a subprocess via c8() — no source imports.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { c8 } from "../utils/cli.ts";
import { asyncSpawn } from "../utils/spawn.ts";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.ts");

/** Run the CLI in JSON mode against a server answering every request with `body`. */
async function c8AgainstServer(body: unknown, ...args: string[]) {
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const addr = server.address();
	const port = addr && typeof addr === "object" ? addr.port : 0;
	const dataDir = mkdtempSync(join(tmpdir(), "c8ctl-deprecated-search-"));
	writeFileSync(
		join(dataDir, "session.json"),
		JSON.stringify({ outputMode: "json" }),
	);
	try {
		return await asyncSpawn(
			"node",
			["--experimental-strip-types", CLI, ...args],
			{
				env: {
					PATH: process.env.PATH,
					CAMUNDA_BASE_URL: `http://127.0.0.1:${port}/v2`,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: dataDir,
				},
			},
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
		await new Promise<void>((done) => server.close(() => done()));
	}
}

const INCIDENT_INSTANCE = {
	items: [
		{
			processInstanceKey: "2251799813685249",
			processDefinitionId: "order",
			processDefinitionVersion: 1,
			state: "ACTIVE",
			hasIncident: true,
			tenantId: "<default>",
		},
	],
	page: { totalItems: 1 },
};

/** Each deprecated form, its flags, and the command its notice names. */
const PAIRS: { search: string[]; list: string[]; notice: string }[] = [
	{
		search: ["search", "pi", "--id=order*", "--version=2"],
		list: ["list", "pi", "--state=any", "--id=order*", "--version=2"],
		notice: "c8ctl list pi --state=any",
	},
	{
		search: ["search", "pi", "--state=COMPLETED"],
		list: ["list", "pi", "--state=any", "--state=COMPLETED"],
		notice: "c8ctl list pi --state=any",
	},
	{
		search: ["search", "pd", "--name=*main*"],
		list: ["list", "pd", "--newest", "--allVersions", "--name=*main*"],
		notice: "c8ctl list pd --newest --allVersions",
	},
	{
		search: ["search", "ut", "--assignee=john"],
		list: ["list", "ut", "--state=any", "--assignee=john"],
		notice: "c8ctl list ut --state=any",
	},
	{
		search: ["search", "inc", "--processInstanceKey=1"],
		list: ["list", "inc", "--state=any", "--processInstanceKey=1"],
		notice: "c8ctl list inc --state=any",
	},
	{
		search: ["search", "jobs", "--type=*service*"],
		list: ["list", "jobs", "--state=any", "--type=*service*"],
		notice: "c8ctl list jobs --state=any",
	},
	{
		search: ["search", "users", "--username=john"],
		list: ["list", "users", "--username=john"],
		notice: "c8ctl list users",
	},
];

function request(stdout: string) {
	const { method, url, body } = JSON.parse(stdout);
	return { method, url, body };
}

describe("deprecated search forms", () => {
	for (const pair of PAIRS) {
		const label = pair.search.join(" ");

		test(`${label} sends the same request as ${pair.list.join(" ")}`, async () => {
			const search = await c8(...pair.search, "--dry-run");
			const list = await c8(...pair.list, "--dry-run");
			assert.strictEqual(search.status, 0, `stderr: ${search.stderr}`);
			assert.strictEqual(list.status, 0, `stderr: ${list.stderr}`);
			assert.deepStrictEqual(request(search.stdout), request(list.stdout));
		});

		test(`${label} prints one notice on stderr naming ${pair.notice}`, async () => {
			const search = await c8(...pair.search, "--dry-run");
			const notices = search.stderr
				.split("\n")
				.filter((line) => line.includes("deprecated"));
			assert.strictEqual(notices.length, 1, search.stderr);
			assert.ok(notices[0].includes(`'${pair.notice}'`), notices[0]);
			assert.doesNotMatch(search.stdout, /deprecated/);

			const list = await c8(...pair.list, "--dry-run");
			assert.doesNotMatch(list.stderr, /deprecated/);
		});
	}

	test("--json keeps the notice out of stdout", async () => {
		const result = await c8("--json", "search", "pi", "--dry-run");
		assert.strictEqual(result.status, 0, `stderr: ${result.stderr}`);
		assert.doesNotMatch(result.stdout, /deprecated/);
		assert.strictEqual(JSON.parse(result.stdout).dryRun, true);
		assert.match(result.stderr, /"status":"warning".*deprecated/);
	});

	test("search pi keeps every state, list pi keeps ACTIVE by default", async () => {
		const search = request((await c8("search", "pi", "--dry-run")).stdout);
		const list = request((await c8("list", "pi", "--dry-run")).stdout);
		assert.strictEqual(search.body.filter.state, undefined);
		assert.strictEqual(list.body.filter.state, "ACTIVE");
	});

	test("search with an empty --state keeps every state", async () => {
		for (const resource of ["pi", "ut", "inc", "jobs"]) {
			const { stdout } = await c8("search", resource, "--state=", "--dry-run");
			assert.strictEqual(request(stdout).body.filter.state, undefined);
		}
	});

	test("list --all keeps the default state filter, --state=any removes it", async () => {
		for (const [resource, state] of [
			["pi", "ACTIVE"],
			["ut", "CREATED"],
			["inc", "ACTIVE"],
			["jobs", { $in: ["CREATED", "FAILED", "RETRIES_UPDATED", "TIMED_OUT"] }],
		] as const) {
			const filterOf = async (...flags: string[]) =>
				request((await c8("list", resource, ...flags, "--dry-run")).stdout).body
					.filter;
			assert.deepStrictEqual((await filterOf("--all")).state, state);
			assert.strictEqual(
				(await filterOf("--all", "--state=COMPLETED")).state,
				"COMPLETED",
			);
			assert.strictEqual(
				(await filterOf("--all", "--state=any")).state,
				undefined,
			);
		}
	});

	test("list pd sends no sort, search pd and list pd --newest --allVersions sort newest first", async () => {
		const newestFirst = [
			{ field: "version", order: "DESC" },
			{ field: "processDefinitionKey", order: "DESC" },
		];
		for (const extra of [[], ["--limit=5"]]) {
			const list = request(
				(await c8("list", "pd", ...extra, "--dry-run")).stdout,
			);
			assert.deepStrictEqual(list.body, {
				filter: { tenantId: "<default>", isLatestVersion: true },
			});
			for (const args of [
				["search", "pd"],
				["list", "pd", "--newest", "--allVersions"],
			]) {
				const sorted = request(
					(await c8(...args, ...extra, "--dry-run")).stdout,
				);
				assert.deepStrictEqual(sorted.body, {
					filter: { tenantId: "<default>" },
					sort: newestFirst,
				});
			}
		}
	});

	test("search pi keeps the plain key of an instance with an incident", async () => {
		const search = await c8AgainstServer(INCIDENT_INSTANCE, "search", "pi");
		assert.strictEqual(search.status, 0, search.stderr);
		assert.ok(search.stdout.includes('"2251799813685249"'), search.stdout);
		assert.ok(!search.stdout.includes("⚠"), search.stdout);

		const list = await c8AgainstServer(
			INCIDENT_INSTANCE,
			"list",
			"pi",
			"--state=any",
		);
		assert.strictEqual(list.status, 0, list.stderr);
		assert.ok(list.stdout.includes("⚠ 2251799813685249"), list.stdout);
	});

	test("search for other resources prints no notice", async () => {
		for (const resource of ["vars", "ei", "ws", "message-subscriptions"]) {
			const result = await c8("search", resource, "--dry-run");
			assert.doesNotMatch(result.stderr, /deprecated/, resource);
		}
	});

	test("help marks the deprecated forms", async () => {
		const verb = await c8("--json", "help", "search");
		const help = JSON.parse(verb.stdout);
		const description = (name: string): string =>
			help.children.find((c: { name: string }) => c.name === name).description;
		assert.match(
			description("pi"),
			/deprecated: use c8ctl list pi --state=any/,
		);
		assert.match(description("users"), /deprecated: use c8ctl list users/);
		assert.doesNotMatch(description("vars"), /deprecated/);
		assert.doesNotMatch(description("roles"), /deprecated/);
	});
});
