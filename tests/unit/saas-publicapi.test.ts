/**
 * Unit tests for the saas plugin's Hub Public API v2 client (user token through
 * @camunda8/hub-api with auth strategy NONE).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import type { FetchFn } from "../../default-plugins/saas/auth.ts";
import { isRecord } from "../../default-plugins/saas/jwt.ts";
import {
	bearerFetch,
	hubPublicClient,
	PAGE_SIZE,
	publicApiError,
	publicInfo,
	publicProjects,
	USER_TOKEN_ISSUE,
} from "../../default-plugins/saas/publicapi.ts";
import { STAGES, withHubOverride } from "../../default-plugins/saas/stages.ts";

interface Seen {
	url: string;
	method: string;
	auth: string | null;
	body: unknown;
}

function stub(responses: Array<[number, unknown]>) {
	const seen: Seen[] = [];
	const fetchFn: FetchFn = async (input, init) => {
		const req = new Request(input, init);
		const text = await req.text();
		seen.push({
			url: req.url,
			method: req.method,
			auth: req.headers.get("authorization"),
			body: text ? JSON.parse(text) : undefined,
		});
		const [status, body] = responses.shift() ?? [500, {}];
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	};
	return { fetchFn, seen };
}

const HUB = "https://hub.dev.ultrawombat.com";

function field(body: unknown, key: string): unknown {
	return isRecord(body) ? body[key] : undefined;
}

describe("saas bearerFetch", () => {
	test("sets the bearer token and keeps other headers", async () => {
		const { fetchFn, seen } = stub([[200, {}]]);
		await bearerFetch("user-token", fetchFn)(`${HUB}/x`, {
			headers: { accept: "application/json" },
		});
		assert.strictEqual(seen[0].auth, "Bearer user-token");
	});

	test("replaces an existing authorization header", async () => {
		const { fetchFn, seen } = stub([[200, {}]]);
		await bearerFetch("user-token", fetchFn)(`${HUB}/x`, {
			headers: { authorization: "Bearer other" },
		});
		assert.strictEqual(seen[0].auth, "Bearer user-token");
	});
});

describe("saas Hub Public API", () => {
	test("getInfo calls /api/v2/info with the user token", async () => {
		const { fetchFn, seen } = stub([
			[200, { version: "2.0", authorizedOrganization: "o1" }],
		]);
		const info = await publicInfo(hubPublicClient(HUB, "user-token", fetchFn));
		assert.strictEqual(info.authorizedOrganization, "o1");
		assert.strictEqual(seen[0].url, `${HUB}/api/v2/info`);
		assert.strictEqual(seen[0].auth, "Bearer user-token");
	});

	test("searchProjects follows pages and filters by workspace", async () => {
		const project = (n: number) => ({
			projectKey: `p${n}`,
			name: `Project ${n}`,
			workspaceKey: "w1",
		});
		const full = Array.from({ length: PAGE_SIZE }, (_, i) => project(i));
		const { fetchFn, seen } = stub([
			[200, { items: full, page: { totalItems: PAGE_SIZE + 1 } }],
			[
				200,
				{ items: [project(PAGE_SIZE)], page: { totalItems: PAGE_SIZE + 1 } },
			],
		]);
		const items = await publicProjects(
			hubPublicClient(HUB, "user-token", fetchFn),
			"w1",
		);
		assert.strictEqual(items.length, PAGE_SIZE + 1);
		assert.strictEqual(items.at(-1)?.projectKey, `p${PAGE_SIZE}`);
		// a short second page ends the paging: no third request
		assert.strictEqual(seen.length, 2);
		assert.deepStrictEqual(field(seen[1].body, "page"), {
			limit: PAGE_SIZE,
			from: PAGE_SIZE,
		});
		assert.strictEqual(seen[0].method, "POST");
		assert.strictEqual(seen[0].url, `${HUB}/api/v2/projects/search`);
		assert.deepStrictEqual(field(seen[0].body, "filter"), {
			workspaceKey: "w1",
		});
		assert.ok(seen.every((s) => s.auth === "Bearer user-token"));
	});

	test("401 explains that user tokens are not accepted yet", async () => {
		const { fetchFn } = stub([[401, { status: 401, title: "Unauthorized" }]]);
		await assert.rejects(
			publicInfo(hubPublicClient(HUB, "user-token", fetchFn)),
			(error: unknown) =>
				error instanceof Error &&
				error.message.includes("401") &&
				error.message.includes(USER_TOKEN_ISSUE) &&
				!error.message.includes("user-token"),
		);
	});
});

describe("saas publicApiError", () => {
	test("403 names both causes", () => {
		const error = publicApiError({ status: 403 }, "searchProjects");
		assert.match(error.message, /403/);
		assert.match(error.message, /workspace role/);
		assert.ok(error.message.includes(USER_TOKEN_ISSUE));
	});

	test("other errors pass through", () => {
		const original = new Error("boom");
		assert.strictEqual(publicApiError(original, "getInfo"), original);
	});
});

describe("saas withHubOverride", () => {
	test("keeps the stage's Hub when C8CTL_SAAS_HUB_URL is not set", () => {
		assert.strictEqual(withHubOverride(STAGES.dev, {}), STAGES.dev);
	});

	test("points Hub calls at C8CTL_SAAS_HUB_URL without a trailing slash", () => {
		const cfg = withHubOverride(STAGES.dev, {
			C8CTL_SAAS_HUB_URL: "http://localhost:8081/",
		});
		assert.strictEqual(cfg.hub, "http://localhost:8081");
		assert.strictEqual(cfg.audience, STAGES.dev.audience);
	});
});
