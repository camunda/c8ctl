import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sanitizeTerminalText } from "../../src/utils/index.ts";

describe("sanitizeTerminalText", () => {
	test("strips CSI, OSC and BEL from the issue's example", () => {
		const raw =
			"Get invoice \u001b[31mRED\u001b[0m \u001b]52;c;SGVsbG8=\u0007 \u001b]0;TITLE\u0007";
		assert.equal(sanitizeTerminalText(raw), "Get invoice RED  ");
	});
	test("strips OSC terminated by ST and C1 controls", () => {
		assert.equal(
			sanitizeTerminalText("a\u001b]0;x\u001b\\b\u009b2Jc\u0085d"),
			"abcd",
		);
	});
	test("strips other C0 controls, CR and DEL but keeps tab and newline", () => {
		assert.equal(
			sanitizeTerminalText("a\r\u0000\u0008\u007fb\n\tc"),
			"ab\n\tc",
		);
	});
	test("strips a lone or unterminated escape", () => {
		assert.equal(sanitizeTerminalText("a\u001b"), "a");
		assert.equal(sanitizeTerminalText("a\u001b]0;never ends"), "a0;never ends");
	});
	test("an unterminated string does not swallow the text after it", () => {
		assert.equal(
			sanitizeTerminalText("one \u001b]0;open\ntwo\u0007 three\nfooter"),
			"one 0;open\ntwo three\nfooter",
		);
		assert.equal(sanitizeTerminalText("a\u009d0;open\nnext"), "a0;open\nnext");
	});
	test("leaves ordinary text, including non-ASCII, unchanged", () => {
		const text = "Rechnung abrufen — ünïcødé 請求書\n  line two";
		assert.equal(sanitizeTerminalText(text), text);
	});

	test("runs in linear time on many unterminated C1 string introducers", () => {
		const raw = "\u009d".repeat(50_000);
		const start = performance.now();
		assert.equal(sanitizeTerminalText(raw), "");
		assert.ok(performance.now() - start < 1000);
	});
});
