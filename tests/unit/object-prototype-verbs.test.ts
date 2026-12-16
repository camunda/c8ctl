/**
 * Words inherited from `Object.prototype` (`constructor`, `toString`, …) are
 * not verbs: help and dispatch treat them like any unknown word.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import {
	getCommandDef,
	lookupCommandDef,
	resolveVerbAlias,
} from "../../src/framework/index.ts";
import { c8 } from "../utils/cli.ts";

const WORDS = [
	"constructor",
	"toString",
	"valueOf",
	"hasOwnProperty",
	"__proto__",
];

describe("Object.prototype words are not verbs", () => {
	for (const word of WORDS) {
		test(`registry lookups miss '${word}'`, () => {
			assert.strictEqual(lookupCommandDef(word), undefined);
			assert.strictEqual(getCommandDef(word), undefined);
			assert.strictEqual(resolveVerbAlias(word), word);
		});
	}

	test("help constructor gives the unknown-topic message, no stack trace", async () => {
		const r = await c8("help", "constructor");
		const out = r.stdout + r.stderr;
		assert.strictEqual(r.status, 1, out);
		assert.ok(!out.includes("TypeError"), out);
		assert.ok(out.includes("No detailed help available for: constructor"), out);
	});

	test("c8ctl constructor fails as an unknown command, no stack trace", async () => {
		const r = await c8("constructor");
		const out = r.stdout + r.stderr;
		assert.strictEqual(r.status, 1, out);
		assert.ok(!out.includes("TypeError"), out);
		assert.ok(out.includes("Unknown command: constructor"), out);
	});

	test("help examples toString exits 1 with the unknown-verb error", async () => {
		const r = await c8("help", "examples", "toString");
		const out = r.stdout + r.stderr;
		assert.strictEqual(r.status, 1, out);
		assert.ok(out.includes("No verb or plugin named 'toString'"), out);
	});
});
