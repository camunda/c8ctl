/**
 * The SDK stderr log transport redacts every line it writes.
 */

import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { createSdkStderrLogTransport } from "../../src/core/index.ts";

function capture(fn: () => void): string {
	let out = "";
	const spy = mock.method(process.stderr, "write", (chunk: unknown) => {
		out += String(chunk);
		return true;
	});
	try {
		fn();
	} finally {
		spy.mock.restore();
	}
	return out;
}

describe("SDK stderr log transport", () => {
	const address = "user:pwSecret?part=value@127.0.0.1:1";
	const transport = createSdkStderrLogTransport([address]);
	type Event = Parameters<typeof transport>[0];
	const event = (level: Event["level"], args: unknown[]): Event => ({
		level,
		scope: "",
		ts: 0,
		args,
	});

	for (const spelling of [
		"user:pwSecret?part",
		"user:pwSecret",
		"user:pwSecret?part=value",
	]) {
		test(`masks the cut spelling ${spelling} of a scheme-less password`, () => {
			const out = capture(() =>
				transport(event("debug", [`GET ${spelling}/v2/x`])),
			);
			assert.doesNotMatch(out, /pwSecret/);
		});
	}

	test("keeps redacted Error details, also nested", () => {
		const out = capture(() =>
			transport(
				event("error", [
					new Error("connection failed"),
					{ error: new Error("nested failure", { cause: new Error("root") }) },
				]),
			),
		);
		assert.match(out, /connection failed/);
		assert.match(out, /nested failure/);
		assert.match(out, /root/);
	});

	test("redacts the message of an Error argument", () => {
		const out = capture(() =>
			transport(
				event("error", [
					new Error("failed at https://u:topSecret@example.com/x"),
				]),
			),
		);
		assert.doesNotMatch(out, /topSecret/);
	});
});
