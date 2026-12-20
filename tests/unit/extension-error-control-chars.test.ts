/**
 * Text from an extension's spec or API server never reaches the
 * terminal with control sequences — HTTP error text (reason phrase,
 * problem+json detail, raw body) and invalid-spec errors (cyclic `$ref`,
 * YAML parser messages) — and the logger strips them as a last line.
 */
import assert from "node:assert";
import { describe, test } from "node:test";
import { C8ctlError, Logger } from "../../src/core/index.ts";
import {
	parseSpecDocument,
	specOperations,
} from "../../src/services/extension-spec.ts";
import { rawRequest } from "../../src/services/raw-request.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const OSC52 = "\u001b]52;c;SGVsbG8=\u0007";

async function failure(
	status: number,
	body: string,
	init: { statusText?: string; contentType?: string } = {},
): Promise<C8ctlError> {
	const fetch = async () => {
		const res = new Response(body, {
			status,
			headers: { "content-type": init.contentType ?? "text/plain" },
		});
		// `new Response` rejects a control character in `statusText`, but a raw
		// socket can still deliver one, so override the getter to reach the sanitizer.
		if (init.statusText !== undefined) {
			Object.defineProperty(res, "statusText", { value: init.statusText });
		}
		return res;
	};
	try {
		await rawRequest({ method: "POST", url: "http://api.test/x" }, { fetch });
	} catch (error) {
		assert.ok(error instanceof C8ctlError, String(error));
		return error;
	}
	assert.fail("expected a failure");
}

describe("HTTP error text is sanitized", () => {
	test("a 500 body with OSC 52 / OSC 0", async () => {
		const error = await failure(
			500,
			`denied ${OSC52}\u001b]0;BODYTITLE\u0007 end`,
		);
		assert.doesNotMatch(error.message, CTRL);
		assert.match(error.message, /denied +end/);
	});

	test("a 403 problem+json detail with OSC and CSI", async () => {
		const error = await failure(
			403,
			JSON.stringify({ title: "t", detail: "no \u001b]0;X\u0007\u001b[2Jway" }),
			{ contentType: "application/problem+json" },
		);
		assert.doesNotMatch(error.message, CTRL);
		assert.match(error.message, /no way/);
	});

	test("a reason phrase with OSC 0", async () => {
		const error = await failure(500, "", {
			statusText: "Bad \u001b]0;REASON\u0007",
		});
		assert.notStrictEqual(error.code, "connection-failed", error.message);
		assert.match(error.message, /Bad/);
		assert.doesNotMatch(error.message, CTRL);
		assert.doesNotMatch(error.message, /REASON/);
	});

	test("credentials in the body are still redacted", async () => {
		const error = await failure(400, "see http://u:pw@h.test/x");
		assert.doesNotMatch(error.message, /pw@/);
	});
});

describe("invalid-spec errors are sanitized", () => {
	test("a cyclic $ref with OSC 0", async () => {
		const ref = "#/a\u001b]0;PWN\u0007";
		const doc = {
			openapi: "3.0.3",
			paths: {
				"/x": {
					get: {
						operationId: "getX",
						responses: {
							"200": {
								content: { "application/json": { schema: { $ref: ref } } },
							},
						},
						parameters: [{ $ref: ref }],
					},
				},
			},
			"a\u001b]0;PWN\u0007": { $ref: ref },
		};
		try {
			await specOperations(doc);
		} catch (error) {
			assert.ok(error instanceof C8ctlError);
			assert.strictEqual(error.code, "invalid-spec");
			assert.doesNotMatch(error.message, CTRL);
			assert.match(error.message, /Cyclic reference #\/a/);
			return;
		}
		assert.fail("expected a cyclic reference error");
	});

	test("a YAML parser message quoting a bad line", async () => {
		try {
			await parseSpecDocument("a: [\u001b]0;PWN\u0007\nb: : :\n  - ]");
		} catch (error) {
			assert.ok(error instanceof C8ctlError);
			assert.doesNotMatch(error.message, CTRL);
			// --verbose prints the cause too: it is sanitized as well.
			const cause = error.cause;
			assert.ok(cause instanceof Error, "expected the parser error as cause");
			assert.doesNotMatch(cause.message, CTRL);
			assert.doesNotMatch(cause.stack ?? "", CTRL);
			return;
		}
		assert.fail("expected an invalid-spec error");
	});
});

describe("Logger.error strips control sequences in text mode", () => {
	test("message and error message", () => {
		const out: string[] = [];
		const logger = new Logger({
			log: (...a: unknown[]) => out.push(a.join(" ")),
			error: (...a: unknown[]) => out.push(a.join(" ")),
		});
		logger.mode = "text";
		logger.error(`Failed ${OSC52}`, new Error(`boom ${OSC52} x`));
		const text = out.join("");
		assert.match(text, /boom +x/);
		assert.doesNotMatch(text, CTRL);
	});
});
