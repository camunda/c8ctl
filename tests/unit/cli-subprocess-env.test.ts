/**
 * The CLI test subprocesses must not inherit the test runner's
 * NODE_OPTIONS (#769, hypothesis 3). CI runs `node --test` with
 * `NODE_OPTIONS=--test-shard=<i>/<n>`; a child that inherited it would get
 * flags meant for the test runner, not the CLI.
 */

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { c8WithOptions } from "../utils/cli.ts";

const REPORT_NODE_OPTIONS = `data:text/javascript,${encodeURIComponent(
	"process.stderr.write('child NODE_OPTIONS=' + JSON.stringify(process.env.NODE_OPTIONS ?? null) + '\\n');",
)}`;

describe("CLI test subprocess environment", () => {
	const saved = process.env.NODE_OPTIONS;
	afterEach(() => {
		if (saved === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = saved;
	});

	test("does not pass the runner's NODE_OPTIONS (e.g. --test-shard) to the CLI", async () => {
		process.env.NODE_OPTIONS = "--test-shard=2/6";
		const result = await c8WithOptions(
			{ nodeArgs: ["--import", REPORT_NODE_OPTIONS] },
			"--version",
		);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stderr, /child NODE_OPTIONS=null/);
	});
});
