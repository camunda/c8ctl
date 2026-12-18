/**
 * Pure redactors behind `mcp-proxy` output: scheme-less addresses
 * and query values of URLs not known in advance, in linear time.
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { redactSchemelessAddress, redactText } from "../../src/core/index.ts";

/** Every URL query and fragment masked, as mcp-proxy prints free text. */
const redactUrlQueriesInText = (text: string): string =>
	redactText(text, { query: "all" });

describe("redactSchemelessAddress", () => {
	for (const [input, expected] of [
		["127.0.0.1:59999/x?tok=SECRET", "127.0.0.1:59999/x?<redacted>"],
		["host.example.com/x?tok=SECRET", "host.example.com/x?<redacted>"],
		["[::1]:59999/x?tok=SECRET", "[::1]:59999/x?<redacted>"],
		["127.0.0.1:59999/x#tok=SECRET", "127.0.0.1:59999/x?<redacted>"],
		[
			"//u:SECRET@127.0.0.1:59999/x?tok=SECRET",
			"//***@127.0.0.1:59999/x?<redacted>",
		],
		["u:SE@CRET@host/x", "***@host/x"],
		["  host/x?tok=SECRET  ", "host/x?<redacted>"],
		["127.0.0.1:59999/x?tok=@SECRET", "<redacted>"],
		["127.0.0.1:59999/x#tok=@SECRET", "<redacted>"],
		["u:pw@host/x?a=@SECRET#b@SECRET", "<redacted>"],
		["//u:SECRET?suffix@127.0.0.1:59999/x", "<redacted>"],
		["//u:SECRET#suffix@127.0.0.1:59999/x", "<redacted>"],
		[
			"//u:SECRET pw@127.0.0.1:59999/x?tok=SECRET",
			"//***@127.0.0.1:59999/x?<redacted>",
		],
	]) {
		test(input, () => {
			assert.strictEqual(redactSchemelessAddress(input), expected);
		});
	}
});

describe("redactUrlQueriesInText", () => {
	test("masks query and fragment of every URL in text", () => {
		const text =
			"TOKEN_FETCH_FAILED: credentials: http://***@127.0.0.1:59997/token?k=SECRET and https://h/x#f=SECRET2 end";
		const out = redactUrlQueriesInText(text);
		assert.ok(!out.includes("SECRET"), out);
		assert.strictEqual(
			out,
			"TOKEN_FETCH_FAILED: credentials: http://***@127.0.0.1:59997/token?<redacted> and https://h/x?<redacted> end",
		);
	});

	test("leaves text without URL queries unchanged", () => {
		const text = "connect ECONNREFUSED http://127.0.0.1:59999/x";
		assert.strictEqual(redactUrlQueriesInText(text), text);
	});

	test("runs in linear time on adversarial input", () => {
		for (const unit of ["://", "-", ".", "a", "?"]) {
			const text = unit.repeat(100_000);
			const start = performance.now();
			redactUrlQueriesInText(text);
			redactSchemelessAddress(text);
			assert.ok(performance.now() - start < 1000, unit);
		}
	});
});
