import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isCacheableFingerprint } from "../../src/commands/watch.ts";

describe("watch steady fingerprint cache", () => {
	test("caches a fully successful fingerprint", () => {
		assert.equal(isCacheableFingerprint("1:2:3|1:2:3|abc123"), true);
	});
	test("does not cache a failed content read (err: at the end)", () => {
		assert.equal(isCacheableFingerprint("1:2:3|1:2:3|err:EACCES"), false);
	});
	test("does not cache a failed stat segment", () => {
		assert.equal(isCacheableFingerprint("err:EIO|1:2:3|abc"), false);
		assert.equal(isCacheableFingerprint("1:2:3|err:ENOENT|abc"), false);
	});
});
