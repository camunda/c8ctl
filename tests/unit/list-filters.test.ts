/**
 * `list jobs`, `list user-task` and `list incident` send the same filters as
 * the matching `search` command, and `search message-subscription` and
 * `search variable` do not drop `--between`
 * (https://github.com/camunda/c8ctl/issues/1245).
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	listIncidentsRequest,
	listJobsRequest,
	listProcessInstancesRequest,
	listUserTasksRequest,
	searchIncidentsRequest,
	searchJobsRequest,
	searchMessageSubscriptionsRequest,
	searchProcessInstancesRequest,
	searchUserTasksRequest,
	searchVariablesRequest,
} from "../../src/services/index.ts";

describe("list filters", () => {
	test("list jobs sends process instance and definition keys", () => {
		const { body } = listJobsRequest(
			{ processInstanceKey: "1", processDefinitionKey: "2", itype: "X" },
			"t",
		);
		assert.deepStrictEqual(body.filter, {
			tenantId: "t",
			state: { $in: ["CREATED", "FAILED", "RETRIES_UPDATED", "TIMED_OUT"] },
			processInstanceKey: "1",
			processDefinitionKey: "2",
		});
	});

	test("list user-task sends keys and element id, keeps default state", () => {
		const { body } = listUserTasksRequest(
			{ processInstanceKey: "1", processDefinitionKey: "2", elementId: "e" },
			"t",
		);
		assert.deepStrictEqual(body.filter, {
			tenantId: "t",
			state: "CREATED",
			processInstanceKey: "1",
			processDefinitionKey: "2",
			elementId: "e",
		});
	});

	test("--state any removes the default state filter case-insensitively", () => {
		for (const state of ["any", "ANY"]) {
			assert.deepStrictEqual(listUserTasksRequest({ state }, "t").body.filter, {
				tenantId: "t",
			});
			assert.deepStrictEqual(
				listProcessInstancesRequest({ state }, "t").body.filter,
				{ tenantId: "t" },
			);
			for (const build of [listIncidentsRequest, listJobsRequest]) {
				assert.deepStrictEqual(build({ state }, "t").body.filter, {
					tenantId: "t",
				});
			}
		}
	});

	test("list incident sends error and definition filters", () => {
		const { body } = listIncidentsRequest(
			{
				errorType: "JOB_NO_RETRIES",
				errorMessage: "boom",
				processDefinitionKey: "2",
				processDefinitionId: "p",
			},
			"t",
		);
		assert.deepStrictEqual(body.filter, {
			tenantId: "t",
			state: "ACTIVE",
			errorType: "JOB_NO_RETRIES",
			errorMessage: "boom",
			processDefinitionKey: "2",
			processDefinitionId: "p",
		});
	});

	test("search message-subscription sends a date range", () => {
		const { body } = searchMessageSubscriptionsRequest(
			{ between: "2026-01-01..2026-02-01" },
			"t",
		);
		assert.ok("lastUpdatedDate" in body.filter);
	});

	test("search variable rejects a date range", () => {
		assert.throws(
			() => searchVariablesRequest({ between: "2026-01-01..2026-02-01" }, "t"),
			(err: { code?: string; field?: string }) =>
				err.code === "invalid-input" && err.field === "between",
		);
	});
});

describe("search variable rejects empty unsupported date options", () => {
	for (const field of ["between", "dateField"] as const) {
		test(`--${field}= is rejected`, () => {
			assert.throws(
				() => searchVariablesRequest({ [field]: "" }, "t"),
				(err: { code?: string; field?: string }) =>
					err.code === "invalid-input" && err.field === field,
			);
		});
	}
});

describe("an explicitly empty --between= is rejected", () => {
	const builders = {
		listProcessInstancesRequest,
		searchProcessInstancesRequest,
		searchUserTasksRequest,
		searchIncidentsRequest,
		searchJobsRequest,
		searchMessageSubscriptionsRequest,
	} as const;
	for (const [name, build] of Object.entries(builders)) {
		test(`${name} rejects between=""`, () => {
			assert.throws(
				() => build({ between: "" }, "t"),
				(err: { code?: string; field?: string }) =>
					err.code === "invalid-input" && err.field === "between",
			);
		});
	}
});

describe("an explicitly empty --dateField= is rejected", () => {
	const builders = {
		listProcessInstancesRequest,
		listJobsRequest,
		listUserTasksRequest,
		searchProcessInstancesRequest,
		searchUserTasksRequest,
		searchJobsRequest,
		searchMessageSubscriptionsRequest,
	} as const;
	for (const [name, build] of Object.entries(builders)) {
		for (const dateField of ["", "  "]) {
			for (const between of ["7d..", undefined]) {
				test(`${name} rejects dateField=${JSON.stringify(dateField)} with between=${between}`, () => {
					assert.throws(
						() => build({ between, dateField }, "t"),
						(err: { code?: string; field?: string }) =>
							err.code === "invalid-input" && err.field === "dateField",
					);
				});
			}
		}
	}

	test("a named dateField keys the date filter", () => {
		const { body } = searchJobsRequest(
			{ between: "2024-01-01..", dateField: "deadline" },
			"t",
		);
		assert.deepStrictEqual(body.filter, {
			tenantId: "t",
			deadline: { $gte: "2024-01-01T00:00:00.000Z" },
		});
	});
});

describe("incident request builders validate dateField", () => {
	const builders = { listIncidentsRequest, searchIncidentsRequest } as const;
	for (const [name, build] of Object.entries(builders)) {
		for (const dateField of ["", " "]) {
			test(`${name} rejects dateField=${JSON.stringify(dateField)}`, () => {
				assert.throws(
					() => build({ between: "2026-12-16..", dateField }, "t"),
					(err: { code?: string; field?: string }) =>
						err.code === "invalid-input" && err.field === "dateField",
				);
			});
		}
		for (const dateField of ["resolutionTime", "noSuchField"]) {
			test(`${name} rejects unsupported dateField=${dateField}`, () => {
				assert.throws(
					() => build({ between: "2026-12-16..", dateField }, "t"),
					(err: { code?: string; field?: string; message?: string }) =>
						err.code === "invalid-input" &&
						err.field === "dateField" &&
						/creationTime/.test(err.message ?? ""),
				);
			});
		}
		test(`${name} accepts dateField=creationTime`, () => {
			const { body } = build(
				{ state: "ACTIVE", between: "2026-12-16..", dateField: "creationTime" },
				"t",
			);
			assert.deepStrictEqual(Object.keys(body.filter ?? {}).sort(), [
				"creationTime",
				"state",
				"tenantId",
			]);
		});
	}
});
