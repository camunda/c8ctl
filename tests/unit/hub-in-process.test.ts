/**
 * `c8ctl hub` run in-process through the dispatch map: the command creates
 * its Hub client once (asynchronously), previews `--dry-run` with the
 * client's address and sends the request through the generated Hub service.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { COMMAND_DISPATCH } from "../../src/command-dispatch.ts";
import type { CommandContext } from "../../src/framework/command-framework.ts";
import { createDryRun } from "../../src/framework/command-framework.ts";
import { listenOnLoopback } from "../utils/http-server.ts";
import { makeMockClient, makeMockLogger } from "../utils/mocks.ts";

const HUB_ENV = [
	"CAMUNDA_HUB_ADDRESS",
	"CAMUNDA_AUTH_STRATEGY",
	"CAMUNDA_HUB_TOKEN",
	"CAMUNDA_CLIENT_ID",
	"CAMUNDA_CLIENT_SECRET",
	"CAMUNDA_CONSOLE_CLIENT_ID",
	"CAMUNDA_CONSOLE_CLIENT_SECRET",
] as const;

describe("hub command in-process", () => {
	const requests: string[] = [];
	const saved = new Map<string, string | undefined>();
	let server: Server;
	let address: string;

	before(async () => {
		server = createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ items: [], page: { totalItems: 0 } }));
		});
		address = `http://127.0.0.1:${await listenOnLoopback(server)}/api/v2`;
		for (const name of HUB_ENV) {
			saved.set(name, process.env[name]);
			delete process.env[name];
		}
		process.env.CAMUNDA_HUB_ADDRESS = address;
		process.env.CAMUNDA_AUTH_STRATEGY = "NONE";
	});

	after(() => {
		server.close();
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	function context(isDryRun: boolean, logged: string[]): CommandContext {
		const record = (message: unknown) => {
			logged.push(
				typeof message === "string" ? message : JSON.stringify(message),
			);
		};
		return {
			client: makeMockClient(),
			logger: makeMockLogger({
				info: record,
				warn: record,
				json: record,
				output: record,
			}),
			tenantId: undefined,
			resource: "workspaces",
			positionals: ["search"],
			sortOrder: "asc",
			sortBy: undefined,
			limit: undefined,
			all: undefined,
			between: undefined,
			dateField: undefined,
			version: undefined,
			isDryRun,
			dryRun: createDryRun(isDryRun),
			verbose: true,
			quiet: false,
			profile: undefined,
			yes: false,
		};
	}

	async function hub() {
		const load = COMMAND_DISPATCH.get("hub:");
		assert.ok(load, "no hub command in the dispatch map");
		return load();
	}

	test("--dry-run previews the request at the Hub address", async () => {
		const logged: string[] = [];
		await (await hub()).execute(context(true, logged), {}, []);

		assert.ok(
			logged.some((line) => line.startsWith("Hub credentials:")),
			logged.join("\n"),
		);
		assert.ok(
			logged.some((line) => line.includes(`${address}/workspaces/search`)),
			logged.join("\n"),
		);
		assert.deepStrictEqual(requests, []);
	});

	test("the request is sent to Hub", async () => {
		const logged: string[] = [];
		await (await hub()).execute(context(false, logged), {}, []);

		assert.deepStrictEqual(requests, ["POST /api/v2/workspaces/search"]);
	});
});
