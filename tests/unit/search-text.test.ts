/**
 * Cross-resource search, `c8ctl search <text>` (#1674): reading the text,
 * telling it apart from a resource name, the requests it sends, and how
 * results and failures of the separate searches combine.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	getCommandDef,
	isKnownResource,
	parseVerbArgs,
	resourceFlagBucket,
} from "../../src/framework/index.ts";
import {
	BUSINESS_ID_FILTER_MIN_VERSION,
	searchText,
	searchTextRequests,
} from "../../src/services/index.ts";
import {
	isKeyText,
	moreResultsCommands,
	resolveSearchText,
	shellQuote,
	suggestResourceName,
	TEXT_SEARCH_MAX_LIMIT,
} from "../../src/utils/index.ts";
import { c8 } from "../utils/cli.ts";
import { makeMockClient } from "../utils/mocks.ts";

const searchDef = getCommandDef("search");
assert.ok(searchDef);

describe("search <text>: telling the forms apart", () => {
	test("a resource name or alias always selects that resource", () => {
		for (const resource of [
			"pi",
			"process-instance",
			"process-instances",
			"vars",
			"variables",
			"jobs",
			"users",
			"ws",
			"cluster-variables",
		]) {
			assert.strictEqual(
				isKnownResource(searchDef, resource),
				true,
				`${resource} is a search resource`,
			);
			assert.notStrictEqual(
				resourceFlagBucket(searchDef, resource),
				searchDef.resourceFlags?.[""],
				`${resource} keeps its own flags`,
			);
		}
	});

	test("any other positional is a search text with the text flags", () => {
		for (const text of ["order-4711", "2251799813685249", "pix", ""]) {
			assert.strictEqual(isKnownResource(searchDef, text), false);
			assert.strictEqual(
				resourceFlagBucket(searchDef, text),
				searchDef.resourceFlags?.[""],
			);
		}
	});

	test("the parser reads --text and --limit for a search text", () => {
		const parsed = parseVerbArgs({
			rawVerb: "search",
			rest: ["order-4711", "--limit", "3"],
		});
		assert.strictEqual(parsed.resource, "order-4711");
		assert.strictEqual(parsed.values.limit, "3");

		const flag = parseVerbArgs({
			rawVerb: "search",
			rest: ["--text", "pi"],
		});
		assert.strictEqual(flag.resource, "");
		assert.strictEqual(flag.values.text, "pi");
	});

	test("an existing search keeps its flags and does not take --text", () => {
		const parsed = parseVerbArgs({
			rawVerb: "search",
			rest: ["vars", "--name", "orderId"],
		});
		assert.strictEqual(parsed.normalizedResource, "variable");
		assert.strictEqual(parsed.values.name, "orderId");
		const bucket = resourceFlagBucket(searchDef, "variable");
		assert.ok(bucket && !("text" in bucket));
	});
});

describe("resolveSearchText", () => {
	test("takes the positional or --text", () => {
		assert.deepStrictEqual(
			resolveSearchText({ positional: "order-1", extra: [], text: undefined }),
			{ text: "order-1" },
		);
		assert.deepStrictEqual(
			resolveSearchText({ positional: "", extra: [], text: "pi" }),
			{ text: "pi" },
		);
	});

	test("rejects both forms, several words and an empty text", () => {
		assert.ok(
			"error" in resolveSearchText({ positional: "a", extra: [], text: "b" }),
		);
		const words = resolveSearchText({
			positional: "order",
			extra: ["4711"],
			text: undefined,
		});
		assert.ok("error" in words && words.error.includes("'order 4711'"));
		assert.ok(
			"error" in resolveSearchText({ positional: "", extra: [], text: " " }),
		);
	});
});

describe("helpers", () => {
	test("isKeyText accepts digits only, up to 19", () => {
		assert.strictEqual(isKeyText("2251799813685249"), true);
		assert.strictEqual(isKeyText("12a"), false);
		assert.strictEqual(isKeyText("-1"), false);
		assert.strictEqual(isKeyText("1".repeat(20)), false);
	});

	test("suggestResourceName finds a likely typo only", () => {
		const names = ["inc", "incident", "pi", "process-instance", "vars"];
		assert.strictEqual(suggestResourceName("incidnet", names), "incident");
		assert.strictEqual(suggestResourceName("PI", names), "pi");
		assert.strictEqual(suggestResourceName("order-4711", names), undefined);
	});

	test("shellQuote quotes only when needed", () => {
		assert.strictEqual(shellQuote("order-4711"), "order-4711");
		assert.strictEqual(shellQuote('"a b"'), `'"a b"'`);
		assert.strictEqual(shellQuote("it's"), `'it'\\''s'`);
	});
});

describe("searchTextRequests", () => {
	test("a text searches business ID and variable value only", () => {
		const requests = searchTextRequests({ text: "order-4711" }, "t1");
		assert.deepStrictEqual(
			requests.map((r) => [r.resource, r.by, r.body.filter]),
			[
				[
					"processInstances",
					"businessId",
					{ businessId: "order-4711", tenantId: "t1" },
				],
				["variables", "value", { value: '"order-4711"', tenantId: "t1" }],
			],
		);
	});

	test("a key also searches every resource by key", () => {
		const requests = searchTextRequests({ text: "42" }, undefined);
		assert.deepStrictEqual(
			requests.map((r) => [r.operation, r.body.filter]),
			[
				["searchProcessInstances", { businessId: "42" }],
				["searchProcessInstances", { processInstanceKey: "42" }],
				["searchVariables", { value: { $in: ['"42"', "42"] } }],
				["searchUserTasks", { userTaskKey: "42" }],
				["searchIncidents", { incidentKey: "42" }],
				["searchJobs", { jobKey: "42" }],
				["searchProcessDefinitions", { processDefinitionKey: "42" }],
				["searchElementInstances", { elementInstanceKey: "42" }],
			],
		);
	});

	test("leaves out the business ID search when it is not supported", () => {
		const requests = searchTextRequests({ text: "x" }, undefined, {
			businessId: false,
		});
		assert.deepStrictEqual(
			requests.map((r) => r.by),
			["value"],
		);
	});
});

/** A page answer of `items`. */
function page(items: unknown[]) {
	return async () => ({ items, page: { totalItems: items.length } });
}

describe("searchText", () => {
	test("groups results, dedupes a process instance, flags full pages", async () => {
		const pageSizes: unknown[] = [];
		const pi = { processInstanceKey: "42", businessId: "42" };
		const client = makeMockClient({
			getTopology: async () => ({ gatewayVersion: "8.10.0" }),
			searchProcessInstances: page([pi]),
			searchVariables: async (filter: { page?: { limit?: number } }) => {
				pageSizes.push(filter.page?.limit);
				return {
					items: [{ name: "a" }, { name: "b" }, { name: "c" }],
					page: { totalItems: 30 },
				};
			},
			searchUserTasks: page([]),
			searchIncidents: page([]),
			searchJobs: page([{ jobKey: "42" }]),
			searchProcessDefinitions: page([]),
			searchElementInstances: page([]),
		});

		const result = await searchText(
			{ text: "42", limit: 2, target: { client } },
			{},
		);

		assert.deepStrictEqual(result.results.processInstances, [pi]);
		assert.deepStrictEqual(result.results.variables, [
			{ name: "a" },
			{ name: "b" },
		]);
		assert.deepStrictEqual(result.results.jobs, [{ jobKey: "42" }]);
		assert.deepStrictEqual(result.results.userTasks, []);
		assert.deepStrictEqual(result.more, ["variables"]);
		assert.deepStrictEqual(result.errors, []);
		assert.strictEqual(result.sent, 8);
		// One page of limit + 1, to tell whether there are more.
		assert.deepStrictEqual(pageSizes, [3]);
	});

	test("a failed search is listed; the others are returned", async () => {
		const client = makeMockClient({
			getTopology: async () => ({ gatewayVersion: "8.9.0" }),
			searchProcessInstances: async () => {
				throw Object.assign(new Error("Forbidden"), { status: 403 });
			},
			searchVariables: page([{ name: "orderRef" }]),
		});

		const result = await searchText(
			{ text: "order-4711", target: { client } },
			{},
		);

		assert.deepStrictEqual(result.results, {
			variables: [{ name: "orderRef" }],
		});
		assert.strictEqual(result.errors.length, 1);
		assert.strictEqual(result.errors[0].resource, "processInstances");
		assert.strictEqual(result.errors[0].by, "businessId");
		assert.notStrictEqual(result.errors[0].code, "not-available");
	});

	test("an older cluster is not sent the business ID filter", async () => {
		let piSearches = 0;
		const client = makeMockClient({
			getTopology: async () => ({ gatewayVersion: "8.8.3" }),
			searchProcessInstances: async () => {
				piSearches++;
				return { items: [], page: { totalItems: 0 } };
			},
			searchVariables: page([]),
		});

		const result = await searchText(
			{ text: "order-4711", target: { client } },
			{},
		);

		assert.strictEqual(piSearches, 0);
		assert.strictEqual(result.sent, 1);
		assert.deepStrictEqual(
			result.errors.map((e) => [e.resource, e.by, e.code]),
			[["processInstances", "businessId", "not-available"]],
		);
		assert.ok(
			result.errors[0].message.includes(BUSINESS_ID_FILTER_MIN_VERSION),
		);
	});

	test("an unknown cluster version still sends the business ID search", async () => {
		let piSearches = 0;
		const client = makeMockClient({
			getTopology: async () => {
				throw new Error("down");
			},
			searchProcessInstances: async () => {
				piSearches++;
				return { items: [], page: { totalItems: 0 } };
			},
			searchVariables: page([]),
		});
		await searchText({ text: "x", target: { client } }, {});
		assert.strictEqual(piSearches, 1);
	});

	test("rejects an invalid limit and an empty text", async () => {
		const client = makeMockClient({});
		await assert.rejects(
			searchText({ text: "x", limit: 0, target: { client } }, {}),
			{ code: "invalid-input", field: "limit" },
		);
		await assert.rejects(searchText({ text: " ", target: { client } }, {}), {
			code: "invalid-input",
			field: "text",
		});
	});

	test("a cancelled search fails as cancelled", async () => {
		const controller = new AbortController();
		const client = makeMockClient({
			getTopology: async () => ({ gatewayVersion: "8.10.0" }),
			searchProcessInstances: async () => {
				controller.abort();
				return { items: [], page: { totalItems: 0 } };
			},
			searchVariables: page([]),
		});
		await assert.rejects(
			searchText(
				{ text: "x", target: { client } },
				{ signal: controller.signal },
			),
			{ code: "cancelled" },
		);
	});
});

describe("search <text>: review fixes", () => {
	test("follow-up commands cover every branch a key-like text matched", () => {
		assert.deepStrictEqual(moreResultsCommands("variables", "42"), [
			`c8ctl search vars --value='"42"'`,
			"c8ctl search vars --value=42",
		]);
		assert.deepStrictEqual(moreResultsCommands("processInstances", "42"), [
			"c8ctl list pi --state=any --businessId=42",
			"c8ctl get pi 42",
		]);
		assert.deepStrictEqual(moreResultsCommands("variables", "order"), [
			`c8ctl search vars --value='"order"'`,
		]);
		assert.deepStrictEqual(moreResultsCommands("jobs", "42"), []);
	});

	test("follow-up commands keep an explicit --profile", () => {
		assert.deepStrictEqual(
			moreResultsCommands("processInstances", "42", "staging"),
			[
				"c8ctl list pi --state=any --businessId=42 --profile=staging",
				"c8ctl get pi 42 --profile=staging",
			],
		);
		assert.deepStrictEqual(
			moreResultsCommands("variables", "order", "my prod"),
			[`c8ctl search vars --value='"order"' --profile='my prod'`],
		);
	});

	test("follow-up commands carry no --profile when none was passed", () => {
		for (const c of [
			...moreResultsCommands("processInstances", "42"),
			...moreResultsCommands("variables", "42"),
		]) {
			assert.doesNotMatch(c, /--profile/);
		}
	});

	test("a limit above the API page maximum is rejected before sending", async () => {
		const over = TEXT_SEARCH_MAX_LIMIT + 1;
		assert.throws(
			() => searchTextRequests({ text: "x", limit: over }, undefined),
			{
				code: "invalid-input",
				field: "limit",
			},
		);
		const client = makeMockClient({});
		await assert.rejects(
			searchText({ text: "x", limit: over, target: { client } }, {}),
			{ code: "invalid-input", field: "limit" },
		);
		// The largest allowed limit asks for a page the API accepts.
		const sizes: unknown[] = [];
		const ok = makeMockClient({
			getTopology: async () => ({ gatewayVersion: "8.10.0" }),
			searchProcessInstances: async (f: { page?: { limit?: number } }) => {
				sizes.push(f.page?.limit);
				return { items: [], page: { totalItems: 0 } };
			},
			searchVariables: page([]),
		});
		await searchText(
			{ text: "x", limit: TEXT_SEARCH_MAX_LIMIT, target: { client: ok } },
			{},
		);
		assert.deepStrictEqual(sizes, [10000]);
	});

	test("process instances overflowing only once merged are flagged as more", async () => {
		const client = makeMockClient({
			getTopology: async () => ({ gatewayVersion: "8.10.0" }),
			searchProcessInstances: async (f: {
				filter?: Record<string, unknown>;
			}) =>
				f.filter && "businessId" in f.filter
					? { items: [{ processInstanceKey: "100" }], page: { totalItems: 1 } }
					: { items: [{ processInstanceKey: "42" }], page: { totalItems: 1 } },
			searchVariables: page([]),
			searchUserTasks: page([]),
			searchIncidents: page([]),
			searchJobs: page([]),
			searchProcessDefinitions: page([]),
			searchElementInstances: page([]),
		});
		const result = await searchText(
			{ text: "42", limit: 1, target: { client } },
			{},
		);
		assert.strictEqual(result.results.processInstances?.length, 1);
		assert.deepStrictEqual(result.more, ["processInstances"]);
	});

	test("an alias is searched as typed, not as its resource name", async () => {
		for (const text of ["msg", "profiles", "plugins"]) {
			const r = await c8("search", text, "--dry-run");
			assert.strictEqual(r.status, 0, r.stderr);
			const preview = JSON.parse(r.stdout);
			assert.deepStrictEqual(preview.requests[0].body.filter.businessId, text);
		}
	});

	test("date filters are rejected for the free-text form", async () => {
		for (const args of [
			["search", "order-4711", "--between=2024-01-01..2024-01-02"],
			["search", "--text", "x", "--dateField=startDate"],
		]) {
			const r = await c8(...args, "--dry-run");
			assert.strictEqual(r.status, 1);
			assert.match(r.stderr, /is not supported for 'search <text>'/);
		}
	});

	test("follow-ups are left out for a text holding wildcard characters", () => {
		for (const text of ["order-*", "order-?"]) {
			assert.deepStrictEqual(moreResultsCommands("processInstances", text), []);
			assert.deepStrictEqual(moreResultsCommands("variables", text), []);
		}
	});

	test("every previewed request carries the page the limit asks for", () => {
		for (const limit of [2, 20]) {
			const requests = searchTextRequests({ text: "42", limit }, undefined);
			assert.ok(requests.length > 0);
			for (const request of requests) {
				assert.deepStrictEqual(request.body.page, { limit: limit + 1 });
			}
		}
	});
});
