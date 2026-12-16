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
	listUserTasksRequest,
	searchIncidentsRequest,
	searchJobsRequest,
	searchMessageSubscriptionsRequest,
	searchProcessInstancesRequest,
	searchUserTasksRequest,
	searchVariablesRequest,
} from "../../src/services/index.ts";

describe("list filters (#1245)", () => {
	test("list jobs sends process instance and definition keys", () => {
		const { body } = listJobsRequest(
			{ processInstanceKey: "1", processDefinitionKey: "2", itype: "X" },
			"t",
		);
		assert.deepStrictEqual(body.filter, {
			tenantId: "t",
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
		const all = listUserTasksRequest({ all: true }, "t");
		assert.deepStrictEqual(all.body.filter, { tenantId: "t" });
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

describe("search variable rejects empty unsupported date options (#1245)", () => {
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

describe("an explicitly empty --between= is rejected (#1245)", () => {
	const builders = {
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
