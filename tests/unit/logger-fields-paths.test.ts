import assert from "node:assert";
import { afterEach, describe, test } from "node:test";
import { c8ctl, Logger } from "../../src/core/index.ts";

function render(data: unknown, fields: string[]): unknown {
	const lines: string[] = [];
	const logger = new Logger({
		log: (...d: unknown[]) => lines.push(d.map(String).join(" ")),
		error: () => {},
	});
	c8ctl.fields = fields;
	logger.json(data);
	return JSON.parse(lines.join("\n"));
}

describe("--fields dotted paths (#1192)", () => {
	const saved = c8ctl.fields;
	afterEach(() => {
		c8ctl.fields = saved;
	});
	const data = { items: [{ key: "1", other: 2 }], page: { totalItems: 1 } };

	for (const field of ["items.key", "Items.key", "ITEMS.Key"]) {
		test(`${field} keeps page, whatever its case`, () => {
			assert.deepStrictEqual(render(data, [field]), {
				items: [{ key: "1" }],
				page: { totalItems: 1 },
			});
		});
	}

	for (const field of [".", "..", "items.key,."]) {
		test(`an empty path (${field}) does not crash`, () => {
			assert.doesNotThrow(() => render(data, field.split(",")));
		});
	}
});
