/**
 * `withConsoleCaptured`: overlapping captures each get only their
 * own lines and the console is restored after the last one settles.
 */
import assert from "node:assert";
import { test } from "node:test";
import { withConsoleCaptured } from "../../src/utils/index.ts";

test("overlapping captures route by async context and restore the console", async () => {
	const original = console.log;
	const outside: string[] = [];
	console.log = (...args: unknown[]) => {
		outside.push(args.map(String).join(" "));
	};
	const host = console.log;
	try {
		const a: string[] = [];
		const b: string[] = [];
		let releaseB = () => {};
		const bDone = new Promise<void>((r) => {
			releaseB = r;
		});
		const first = withConsoleCaptured(
			(line) => a.push(line),
			async () => {
				console.log("a1");
			},
		);
		const second = withConsoleCaptured(
			(line) => b.push(line),
			async () => {
				await bDone;
				console.log("b1");
			},
		);
		await first; // the first capture finishes before the second
		console.log("host while b runs");
		releaseB();
		await second;
		console.log("host after");
		assert.deepStrictEqual(a, ["a1"]);
		assert.deepStrictEqual(b, ["b1"]);
		assert.deepStrictEqual(outside, ["host while b runs", "host after"]);
		assert.strictEqual(console.log, host);
	} finally {
		console.log = original;
	}
});

test("a sink that logs reaches the host console instead of recursing", async () => {
	const original = console.log;
	const outside: string[] = [];
	console.log = (...args: unknown[]) => {
		outside.push(args.map(String).join(" "));
	};
	try {
		const seen: string[] = [];
		await withConsoleCaptured(
			(line) => {
				seen.push(line);
				console.log(`host: ${line}`);
			},
			async () => {
				console.log("x");
			},
		);
		assert.deepStrictEqual(seen, ["x"]);
		assert.deepStrictEqual(outside, ["host: x"]);
	} finally {
		console.log = original;
	}
});
