/**
 * The cluster services, called in-process against a local fake cluster: each
 * service connects to its target (asynchronously), sends its request and
 * returns the shaped result.
 */

import assert from "node:assert";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import {
	correlateMessage,
	createGroup,
	createMappingRule,
	createRole,
	createTenant,
	createUser,
	evaluateExpression,
	getProcessDefinitionForm,
	getUserTaskForm,
	listGroups,
	listMappingRules,
	listRoles,
	listTenants,
	listUsers,
	publishMessage,
	searchGroups,
	searchMappingRules,
	searchRoles,
	searchTenants,
	searchUsers,
} from "../../src/services/index.ts";
import { asRecord } from "../utils/guards.ts";
import { listenOnLoopback } from "../utils/http-server.ts";

interface Seen {
	method: string;
	path: string;
	body: unknown;
}

describe("cluster services in-process", () => {
	const seen: Seen[] = [];
	let server: Server;
	let baseUrl: string;

	before(async () => {
		server = createServer((req, res) => {
			let raw = "";
			req.on("data", (chunk) => {
				raw += chunk;
			});
			req.on("end", () => {
				const path = (req.url ?? "").replace(/\?.*$/, "");
				seen.push({
					method: req.method ?? "",
					path,
					body: raw ? JSON.parse(raw) : undefined,
				});
				res.setHeader("content-type", "application/json");
				if (path.endsWith("/search")) {
					res.end(
						JSON.stringify({
							items: [{ id: "one" }],
							page: { totalItems: 1 },
						}),
					);
				} else if (path.endsWith("/expression/evaluation")) {
					res.end(JSON.stringify({ result: 3, warnings: [] }));
				} else if (path.endsWith("/form")) {
					res.end(JSON.stringify({ formKey: "1", schema: "{}" }));
				} else {
					res.end(JSON.stringify({ key: "1", messageKey: "2" }));
				}
			});
		});
		baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/v2`;
	});

	after(() => {
		server.close();
	});

	function target() {
		return {
			target: {
				cluster: { baseUrl, authStrategy: "NONE" as const },
			},
		};
	}

	function last(): Seen {
		const request = seen.at(-1);
		assert.ok(request, "no request reached the cluster");
		return request;
	}

	for (const [name, list, search, searchInput] of [
		["users", listUsers, searchUsers, { username: "demo" }],
		["groups", listGroups, searchGroups, { groupId: "g" }],
		["roles", listRoles, searchRoles, { roleId: "r" }],
		["tenants", listTenants, searchTenants, { tenant: "t" }],
		["mapping rules", listMappingRules, searchMappingRules, { name: "m" }],
	] as const) {
		test(`list and search ${name} return the cluster's items`, async () => {
			const listed = await list({ ...target(), limit: 1 });
			assert.strictEqual(listed.items.length, 1);
			assert.match(last().path, /\/search$/);

			const found = await search({ ...target(), ...searchInput, limit: 1 });
			assert.strictEqual(found.items.length, 1);
			assert.strictEqual(last().method, "POST");
		});
	}

	test("create services send their request and return the id", async () => {
		assert.deepStrictEqual(
			await createUser({ ...target(), username: "u", password: "p" }),
			{ username: "u" },
		);
		assert.strictEqual(last().method, "POST");
		assert.deepStrictEqual(
			await createGroup({ ...target(), groupId: "g", name: "G" }),
			{ groupId: "g" },
		);
		assert.deepStrictEqual(
			await createRole({ ...target(), roleId: "r", name: "R" }),
			{ roleId: "r" },
		);
		assert.deepStrictEqual(
			await createTenant({ ...target(), tenant: "t", name: "T" }),
			{ tenantId: "t" },
		);
		assert.deepStrictEqual(
			await createMappingRule({
				...target(),
				mappingRuleId: "m",
				name: "M",
				claimName: "c",
				claimValue: "v",
			}),
			{ mappingRuleId: "m" },
		);
	});

	test("messages are published and correlated with the tenant", async () => {
		await publishMessage({ ...target(), name: "msg", tenantId: "t1" });
		assert.match(last().path, /\/messages\/publication$/);
		assert.strictEqual(asRecord(last().body, "request body").tenantId, "t1");
		await correlateMessage({ ...target(), name: "msg", tenantId: "t1" });
		assert.match(last().path, /\/messages\/correlation$/);
	});

	test("an expression is evaluated on the cluster", async () => {
		const result = await evaluateExpression({
			...target(),
			expression: "1 + 2",
			tenantId: "t1",
		});
		assert.strictEqual(result.result, 3);
		assert.strictEqual(
			asRecord(last().body, "request body").expression,
			"= 1 + 2",
		);
	});

	test("forms of a user task and a process definition", async () => {
		const taskForm = await getUserTaskForm({
			...target(),
			userTaskKey: "2251799813685249",
		});
		assert.strictEqual(taskForm?.formKey, "1");
		assert.match(last().path, /\/user-tasks\/2251799813685249\/form$/);

		const definitionForm = await getProcessDefinitionForm({
			...target(),
			processDefinitionKey: "2251799813685250",
		});
		assert.strictEqual(definitionForm?.formKey, "1");
		assert.match(last().path, /\/process-definitions\/2251799813685250\/form$/);
	});
});
