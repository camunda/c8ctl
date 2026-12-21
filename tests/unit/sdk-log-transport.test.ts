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

describe("SDK stderr log transport: transformed and URL spellings", () => {
	const event = (args: unknown[]) => ({
		level: "info" as const,
		scope: "",
		ts: 0,
		args,
	});

	test("masks a password with several query-like segments", () => {
		const t = createSdkStderrLogTransport([
			"user:pw?first=x&pwTail=y@127.0.0.1:1",
		]);
		const out = capture(() => t(event(["addr user:pw?first&pwTail"])));
		assert.ok(!out.includes("pwTail"), out);
		assert.ok(!out.includes("first"), out);
	});

	for (const q of ["'", "`"]) {
		test(`masks a password suffix containing ${q}`, () => {
			const t = createSdkStderrLogTransport([
				`user:pw?first=x&pw${q}CANARY=y@127.0.0.1:1`,
			]);
			const out = capture(() => t(event([`addr user:pw?first&pw${q}CANARY`])));
			assert.ok(!out.includes("CANARY"), out);
		});
	}

	test("masks the query of a known credential URL in a string argument", () => {
		const url = "https://u:pw@host.example/x?client_assertion=CANARY";
		const t = createSdkStderrLogTransport([url]);
		const out = capture(() => t(event([`calling ${url}`])));
		assert.ok(!out.includes("CANARY"), out);
		assert.ok(!out.includes(":pw@"), out);
	});

	for (const [address, spelling] of [
		["USER:CANARY?first=x@127.0.0.1:1", "user:CANARY?first"],
		["user:CA\tNARY?first=x@127.0.0.1:1", "user:CANARY?first"],
		["user:CANARY\u0001x?first=y@127.0.0.1:1", "user:CANARY%01x?first"],
	]) {
		test(`masks the URL-serialized cut ${JSON.stringify(spelling)}`, () => {
			const t = createSdkStderrLogTransport([address]);
			const out = capture(() => t(event([`addr ${spelling}`])));
			assert.ok(!out.includes("CANARY"), out);
		});
	}

	test("redacts overlapping known addresses longest first", () => {
		const t = createSdkStderrLogTransport([
			"user:pw@host.example",
			"user:pw@host.example/auth?client_assertion=CANARY",
		]);
		const out = capture(() =>
			t(event(["addr user:pw@host.example/auth?client_assertion=CANARY"])),
		);
		assert.ok(!out.includes("CANARY"), out);
	});

	test("masks a cut whose password holds a further query-like segment", () => {
		const t = createSdkStderrLogTransport([
			"user:CANARYpassword:suffix?first=x@127.0.0.1:1",
		]);
		const out = capture(() =>
			t(event(["addr user:CANARYpassword:suffix?first"])),
		);
		assert.ok(!out.includes("CANARY"), out);
		assert.ok(!out.includes("suffix"), out);
	});

	test("masks a cut address whose password holds terminal controls", () => {
		const t = createSdkStderrLogTransport([
			"user:pw\u001b[31mCANARY?first=x@host.example",
		]);
		const out = capture(() => t(event(["addr user:pw\u001b[31mCANARY?first"])));
		assert.ok(!out.includes("CANARY"), out);
	});

	test("masks a derived spelling in a nested object string", () => {
		const t = createSdkStderrLogTransport([
			"user:pw\\CANARY?first=x@127.0.0.1:1",
		]);
		const out = capture(() =>
			t(event([{ url: "user:pw\\CANARY?first" }, ["user:pw\\CANARY"]])),
		);
		assert.ok(!out.includes("CANARY"), out);
	});

	test("a delimiter-rich address keeps the mask pattern small", () => {
		const address = `user:pw${"?".repeat(20000)}CANARY=x@127.0.0.1:1`;
		// A quadratic pattern would be ~400 MB here; a linear one is tiny.
		const started = Date.now();
		const t = createSdkStderrLogTransport([address]);
		assert.ok(Date.now() - started < 2000);
		const out = capture(() =>
			t(event([`addr user:pw${"?".repeat(10)}CANARY`])),
		);
		assert.ok(!out.includes("CANARY"), out);
	});

	for (const sep of [" ", '"', "<", ">"]) {
		test(`masks a cut password containing ${JSON.stringify(sep)}`, () => {
			const t = createSdkStderrLogTransport([
				`user:pw=prefix${sep}CANARY?first=x@127.0.0.1:1`,
			]);
			const out = capture(() =>
				t(event([`addr user:pw=prefix${sep}CANARY?first`])),
			);
			assert.ok(!out.includes("CANARY"), out);
		});
	}

	test("masks derived spellings in Error cause, errors and detail", () => {
		const t = createSdkStderrLogTransport([
			"user:pw\\CANARY?first=x@host.example",
		]);
		const leak = "addr user:pw\\CANARY?first";
		const err = new Error("boom", { cause: leak });
		Object.defineProperty(err, "detail", { value: leak, enumerable: false });
		const agg = new AggregateError([new Error(leak), leak], "many");
		const out = capture(() => t(event([err, agg])));
		assert.ok(!out.includes("CANARY"), out);
	});

	test("masks a password-colon cut in objects and Errors before field redaction", () => {
		const t = createSdkStderrLogTransport([
			"user:CANARYpassword:suffix?first=x@127.0.0.1:1",
		]);
		const leak = "addr user:CANARYpassword:suffix?first";
		const err = new Error(leak, { cause: new Error(leak) });
		const obj = { message: leak };
		const evtArgs = [obj, err];
		const out = capture(() => t(event(evtArgs)));
		assert.ok(!out.includes("CANARY"), out);
		// The SDK event itself is not mutated.
		assert.equal(err.message, leak);
		assert.equal(obj.message, leak);
	});

	for (const value of ['"prefix CANARY"', "prefix CANARY", "'pre CANARY'"]) {
		test(`masks a complete known URL whose query holds ${JSON.stringify(value)}`, () => {
			const url = `https://u:pw@host.example/x?client_assertion=${value}`;
			const t = createSdkStderrLogTransport([url]);
			const out = capture(() => t(event([`GET ${url}`, { url }, [url]])));
			assert.ok(!out.includes("CANARY"), out);
		});
	}

	test("a deeply nested discarded Error property does not throw", () => {
		const t = createSdkStderrLogTransport(["user:pw@host.example"]);
		let deep: Record<string, unknown> = {};
		const root = deep;
		for (let i = 0; i < 100000; i++) {
			const next: Record<string, unknown> = {};
			deep.n = next;
			deep = next;
		}
		const err = Object.assign(new Error("boom"), { payload: root });
		const out = capture(() => t(event([err])));
		assert.ok(out.includes("boom"), out);
	});

	test("a throwing enumerable getter on an Error or object does not throw", () => {
		const t = createSdkStderrLogTransport(["user:pw@host.example"]);
		const err = new Error("boom");
		Object.defineProperty(err, "payload", {
			enumerable: true,
			get() {
				throw new Error("getter");
			},
		});
		const obj = {};
		Object.defineProperty(obj, "x", {
			enumerable: true,
			get() {
				throw new Error("getter");
			},
		});
		const out = capture(() => t(event([err, obj])));
		assert.ok(out.includes("boom"), out);
	});
});
