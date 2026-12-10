import assert from "node:assert";
import { describe, test } from "node:test";
import { watchLimitError } from "../../src/utils/index.ts";

const errnoError = (code: string, message: string): Error =>
	Object.assign(new Error(message), { code, path: "/w/sub/1" });

describe("watchLimitError (#928)", () => {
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

	for (const code of ["EMFILE", "ENFILE"]) {
		test(`${code} is a system limit with an open-files hint`, () => {
			const result = watchLimitError(errnoError(code, `${code}: too many`));
			assert.ok(result);
			assert.match(result.message, /open files/);
		});
	}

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
