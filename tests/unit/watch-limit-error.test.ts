import assert from "node:assert";
import { describe, test } from "node:test";
import { watchLimitError } from "../../src/utils/index.ts";

const errnoError = (code: string, message: string): Error =>
	Object.assign(new Error(message), { code, path: "/w/sub/1" });

describe("watchLimitError", () => {
	test("ENOSPC is a system limit: keeps the message and names the inotify limit", () => {
		const cause = errnoError(
			"ENOSPC",
			"ENOSPC: System limit for number of file watchers reached",
		);
		const result = watchLimitError(cause);
		assert.ok(result);
		assert.match(result.message, /^ENOSPC: System limit/);
		assert.match(result.message, /fs\.inotify\.max_user_watches/);
		assert.strictEqual(result.cause, cause);
	});

	test("EMFILE gets the per-process hint with a number for ulimit -n", () => {
		const result = watchLimitError(errnoError("EMFILE", "EMFILE: too many"));
		assert.ok(result);
		assert.match(result.message, /This process has too many open files/);
		assert.match(result.message, /ulimit -n \d+/);
		assert.doesNotMatch(result.message, /sysctl/);
	});

	test("ENFILE gets the system-wide hint, without ulimit", () => {
		const result = watchLimitError(errnoError("ENFILE", "ENFILE: too many"));
		assert.ok(result);
		assert.match(result.message, /The system has too many open files/);
		assert.match(result.message, /fs\.file-max=<n>/);
		assert.match(result.message, /kern\.maxfiles=<n>/);
		assert.doesNotMatch(result.message, /ulimit/);
	});

	test("each limit code gets its own hint", () => {
		const hints = ["ENOSPC", "EMFILE", "ENFILE"].map(
			(code) => watchLimitError(errnoError(code, code))?.message.split("\n")[1],
		);
		assert.ok(hints.every((h) => h));
		assert.strictEqual(new Set(hints).size, 3);
	});

	test("an inherited object key is not a limit code", () => {
		assert.strictEqual(watchLimitError(errnoError("toString", "x")), undefined);
	});

	for (const code of ["ELOOP", "EACCES", "EPERM", "ENOENT"]) {
		test(`${code} is an entry error, retried rather than failed`, () => {
			assert.strictEqual(watchLimitError(errnoError(code, code)), undefined);
		});
	}

	test("a value that is not an errno error is not a limit", () => {
		assert.strictEqual(watchLimitError("ENOSPC"), undefined);
		assert.strictEqual(watchLimitError(new Error("ENOSPC")), undefined);
	});
});
