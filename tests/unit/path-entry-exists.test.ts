/**
 * `pathEntryExists` decides whether a missing profiles.json is really absent
 * (seed it) or present but unreadable (refuse to seed). A transient `lstat`
 * failure must not turn an absent file into "exists".
 */

import assert from "node:assert";
import { describe, test } from "node:test";
import { pathEntryExists } from "../../src/core/index.ts";

function fsError(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** An `lstat` that throws the given codes in turn, then succeeds or throws the last. */
function lstatThrowing(codes: string[], thenExists: boolean) {
	let calls = 0;
	const lstat = () => {
		const code = codes[calls++];
		if (code) throw fsError(code);
		if (!thenExists) throw fsError("ENOENT");
	};
	return { lstat, calls: () => calls };
}

const noPause = () => {};

describe("pathEntryExists", () => {
	test("an entry lstat finds exists", () => {
		assert.strictEqual(
			pathEntryExists("p", () => ({}), noPause),
			true,
		);
	});

	test("ENOENT and ENOTDIR prove absence", () => {
		for (const code of ["ENOENT", "ENOTDIR"]) {
			const { lstat, calls } = lstatThrowing([code], false);
			assert.strictEqual(pathEntryExists("p", lstat, noPause), false);
			assert.strictEqual(calls(), 1);
		}
	});

	test("a transient EPERM before ENOENT is retried and reports absence", () => {
		const { lstat, calls } = lstatThrowing(["EPERM", "EBUSY"], false);
		const pauses: number[] = [];
		const recordPause = (ms: number) => {
			pauses.push(ms);
		};
		assert.strictEqual(pathEntryExists("p", lstat, recordPause), false);
		assert.strictEqual(calls(), 3);
		assert.deepStrictEqual(pauses, [20, 20]);
	});

	test("a persistent failure counts as present", () => {
		const { lstat, calls } = lstatThrowing(Array(10).fill("EACCES"), false);
		const pauses: number[] = [];
		const recordPause = (ms: number) => {
			pauses.push(ms);
		};
		assert.strictEqual(pathEntryExists("p", lstat, recordPause), true);
		assert.strictEqual(calls(), 5);
		assert.deepStrictEqual(pauses, [20, 20, 20, 20]);
	});
});
