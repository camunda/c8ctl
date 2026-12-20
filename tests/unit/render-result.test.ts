/**
 * `renderResult` (`src/framework/command-framework.ts`): each kind of
 * `CommandResult` goes to the matching logger call.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	type CommandContext,
	type CommandResult,
	renderResult,
} from "../../src/framework/index.ts";

function render(result: CommandResult, sortBy?: string) {
	const calls: Array<[string, ...unknown[]]> = [];
	const logger = new Proxy(
		{},
		{
			get:
				(_target, name) =>
				(...args: unknown[]) => {
					calls.push([String(name), ...args]);
				},
		},
	);
	// biome-ignore lint/plugin: test double — renderResult reads only logger, sortBy and sortOrder
	const ctx = { logger, sortBy, sortOrder: "asc" } as unknown as CommandContext;
	renderResult(result, ctx);
	return calls;
}

describe("renderResult", () => {
	test("a list is a sorted table, or its empty message", () => {
		assert.deepStrictEqual(
			render(
				{
					kind: "list",
					items: [{ Key: "2" }, { Key: "1" }],
					emptyMessage: "-",
				},
				"Key",
			),
			[["table", [{ Key: "1" }, { Key: "2" }]]],
		);
		assert.deepStrictEqual(
			render({ kind: "list", items: [], emptyMessage: "None found" }),
			[["info", "None found", { essential: true }]],
		);
	});

	test("a get logs its message, then the data as JSON", () => {
		assert.deepStrictEqual(render({ kind: "get", data: { a: 1 } }), [
			["json", { a: 1 }],
		]);
		assert.deepStrictEqual(
			render({ kind: "get", data: 1, message: "from cache" }),
			[
				["info", "from cache"],
				["json", 1],
			],
		);
	});

	test("raw, dry-run, info and success results", () => {
		assert.deepStrictEqual(render({ kind: "raw", content: "<xml/>" }), [
			["output", "<xml/>"],
		]);
		assert.deepStrictEqual(render({ kind: "dryRun", info: { m: "GET" } }), [
			["json", { m: "GET" }, { fields: "preview" }],
		]);
		assert.deepStrictEqual(render({ kind: "info", message: "no form" }), [
			["info", "no form", { essential: true }],
		]);
		assert.deepStrictEqual(
			render({ kind: "success", message: "done", key: 7 }),
			[["success", "done", 7]],
		);
	});

	test("none and never render nothing", () => {
		assert.deepStrictEqual(render({ kind: "none" }), []);
		assert.deepStrictEqual(render({ kind: "never" }), []);
	});
});
