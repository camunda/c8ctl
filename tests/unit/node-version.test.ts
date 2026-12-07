import assert from "node:assert";
import { describe, test } from "node:test";
import {
	describeUnsupportedNode,
	REQUIRED_NODE_RANGE,
} from "../../src/core/index.ts";

describe("Node.js version guard", () => {
	test("reads the required range from engines.node", () => {
		assert.ok(REQUIRED_NODE_RANGE, "engines.node should be readable");
		assert.strictEqual(
			describeUnsupportedNode({ range: REQUIRED_NODE_RANGE }),
			null,
			"the Node.js running the tests should satisfy engines.node",
		);
	});

	test("requires a Node.js that ships OpenSSL 3.5 (post-quantum TLS)", () => {
		for (const version of [
			"22.18.0",
			"22.19.0",
			"23.11.0",
			"24.0.0",
			"24.4.1",
		]) {
			assert.notStrictEqual(
				describeUnsupportedNode({ version, range: REQUIRED_NODE_RANGE }),
				null,
				`${version} lacks OpenSSL 3.5 and must be rejected`,
			);
		}
		for (const version of ["22.20.0", "22.22.0", "24.5.0", "25.0.0"]) {
			assert.strictEqual(
				describeUnsupportedNode({ version, range: REQUIRED_NODE_RANGE }),
				null,
				`${version} ships OpenSSL 3.5 and must be accepted`,
			);
		}
	});

	test("accepts versions in range", () => {
		assert.strictEqual(
			describeUnsupportedNode({ version: "22.20.0", range: ">=22.20.0" }),
			null,
		);
	});

	test("describes versions outside the range", () => {
		const message = describeUnsupportedNode({
			version: "22.19.0",
			range: ">=22.20.0",
		});
		assert.match(
			String(message),
			/Node\.js 22\.19\.0 is not supported; c8ctl needs >=22\.20\.0/,
		);
	});

	test("concludes nothing from an unknown or invalid range", () => {
		assert.strictEqual(
			describeUnsupportedNode({ version: "18.0.0", range: "" }),
			null,
		);
		assert.strictEqual(
			describeUnsupportedNode({ version: "18.0.0", range: "not a range" }),
			null,
		);
	});
});
