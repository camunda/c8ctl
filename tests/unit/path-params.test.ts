import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { C8ctlError } from "../../src/core/c8ctl-error.ts";
import { assertNoDotSegmentPathValue } from "../../src/core/path-params.ts";

describe("assertNoDotSegmentPathValue", () => {
	for (const value of ["%2e", "%2E", "%2e%2e", "%2E%2E", ".%2e", "%2e."]) {
		test(`refuses unencoded '${value}' as invalid-input`, () => {
			assert.throws(
				() => assertNoDotSegmentPathValue("thingKey", value),
				(err: unknown) =>
					err instanceof C8ctlError &&
					err.code === "invalid-input" &&
					err.field === "thingKey",
			);
		});
		test(`allows '${value}' when the caller encodes it`, () => {
			assertNoDotSegmentPathValue("thingKey", value, { encoded: true });
		});
	}
	for (const value of [".", ".."]) {
		test(`refuses raw '${value}' even when encoded`, () => {
			assert.throws(
				() => assertNoDotSegmentPathValue("thingKey", value, { encoded: true }),
				(err: unknown) =>
					err instanceof C8ctlError && err.code === "invalid-input",
			);
		});
	}
});
