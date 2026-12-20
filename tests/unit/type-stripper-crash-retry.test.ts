/**
 * The test CLI helper restarts a child that crashed inside Node 22's
 * WebAssembly type stripper before any CLI code ran. Pin the detector so it
 * matches only that Node-internal crash, and the retry loop so it is bounded,
 * stops on any other result and replays stdin.
 */

import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	c8WithOptions,
	cliEntry,
	isTypeStripperCrash,
	retryOnStripperCrash,
	STRIPPER_CRASH_BEFORE_CLI,
	STRIPPER_CRASH_RETRIES,
	stripperCrashRetries,
} from "../utils/cli.ts";
import type { SpawnResult } from "../utils/spawn.ts";

const nodeCrash = `node:internal/assert:17
  throw new ERR_INTERNAL_ASSERTION(message);
        ^

Error [ERR_INTERNAL_ASSERTION]: memory access out of bounds
    at Function.fail (node:internal/assert:17:9)
    at parseTypeScript (node:internal/modules/typescript:74:16)
    at processTypeScriptCode (node:internal/modules/typescript:133:42) {
  code: 'ERR_INTERNAL_ASSERTION'
}

Node.js v22.24.0
`;
const crashStderr = `${nodeCrash}${STRIPPER_CRASH_BEFORE_CLI}\n`;

const result = (stderr: string, status: number | null = 1): SpawnResult => ({
	stdout: "",
	stderr,
	status,
	signal: null,
	timedOut: false,
});

describe("isTypeStripperCrash", () => {
	test("matches the stripper crash before the CLI started", () => {
		assert.strictEqual(isTypeStripperCrash(result(crashStderr)), true);
	});

	test("ignores the crash once the CLI has started", () => {
		assert.strictEqual(isTypeStripperCrash(result(nodeCrash)), false);
	});

	test("ignores another internal assertion from the stripper", () => {
		assert.strictEqual(
			isTypeStripperCrash(
				result(
					crashStderr.replace(
						"memory access out of bounds",
						"unexpected parser state",
					),
				),
			),
			false,
		);
	});

	test("ignores a CLI error", () => {
		assert.strictEqual(
			isTypeStripperCrash(
				result(
					"Failed to get form: Cannot specify both --userTask and --processDefinition",
				),
			),
			false,
		);
	});

	test("ignores a genuine syntax error from the stripper", () => {
		assert.strictEqual(
			isTypeStripperCrash(
				result(
					"SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]: x\n    at parseTypeScript (node:internal/modules/typescript:70:3)",
				),
			),
			false,
		);
	});

	test("ignores a successful run", () => {
		assert.strictEqual(isTypeStripperCrash(result(crashStderr, 0)), false);
	});

	test("uses the preload's marker line", () => {
		const preload = readFileSync(
			resolve(import.meta.dirname, "../utils/ts-strip-diagnostics.ts"),
			"utf8",
		);
		assert.ok(preload.includes(JSON.stringify(STRIPPER_CRASH_BEFORE_CLI)));
	});
});

describe("retryOnStripperCrash", () => {
	const sequence = (...results: SpawnResult[]) => {
		let calls = 0;
		const run = async () => results[Math.min(calls++, results.length - 1)];
		return { run, calls: () => calls };
	};

	test("gives up after the retry limit", async () => {
		const { run, calls } = sequence(result(crashStderr));
		const last = await retryOnStripperCrash(run);
		assert.strictEqual(calls(), STRIPPER_CRASH_RETRIES + 1);
		assert.strictEqual(last.stderr, crashStderr);
	});

	test("stops after a success", async () => {
		const ok = result("", 0);
		const { run, calls } = sequence(result(crashStderr), ok, ok);
		assert.strictEqual(await retryOnStripperCrash(run), ok);
		assert.strictEqual(calls(), 2);
	});

	test("does not restart when retries are off", async () => {
		const { run, calls } = sequence(result(crashStderr), result("", 0));
		assert.strictEqual(
			(await retryOnStripperCrash(run, 0)).stderr,
			crashStderr,
		);
		assert.strictEqual(calls(), 1);
	});

	test("restarts only runs of the TypeScript sources", () => {
		const src = cliEntry({ C8CTL_TEST_CLI: "src" });
		const dist = cliEntry({ C8CTL_TEST_CLI: "dist" });
		assert.strictEqual(stripperCrashRetries(src), STRIPPER_CRASH_RETRIES);
		// Nothing marks the end of dist/cli.js, so a crash cannot be placed
		// before the CLI started: never replay a compiled run.
		assert.strictEqual(stripperCrashRetries(dist), 0);
	});

	test("stops at a failure that is not the crash", async () => {
		const other = result("Error: boom");
		const { run, calls } = sequence(other, result("", 0));
		assert.strictEqual(await retryOnStripperCrash(run), other);
		assert.strictEqual(calls(), 1);
	});
});

// A compiled (dist) entry never replays a crash, so the restart tests only
// apply to the TypeScript source entry.
const restarts = stripperCrashRetries(cliEntry()) > 0;

const fakeCrashRunner = () => {
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-stripper-crash-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	const preload = pathToFileURL(
		resolve(import.meta.dirname, "../fixtures/fake-stripper-crash.mjs"),
	).href;
	let runs = 0;
	const start = (crashes: number, extraEnv: Record<string, string> = {}) =>
		c8WithOptions({
			stdin: "payload",
			nodeArgs: ["--import", preload],
			env: {
				C8CTL_TEST_FAKE_CRASH_COUNTER: join(dir, `counter-${runs++}`),
				C8CTL_TEST_FAKE_CRASHES: String(crashes),
				...extraEnv,
			},
		});
	return { dir, start };
};

describe("c8WithOptions restarts a crashed child", {
	skip: restarts
		? false
		: "C8CTL_TEST_CLI=dist: crashes of the compiled entry are not restarted",
}, () => {
	const { start } = fakeCrashRunner();

	test("replays stdin on the restarted child", async () => {
		const out = await start(2);
		assert.strictEqual(out.status, 0, out.stderr);
		assert.strictEqual(out.stdout, "attempt 3: payload");
	});

	test("returns the crash after the retry limit", async () => {
		const out = await start(STRIPPER_CRASH_RETRIES + 1);
		assert.strictEqual(out.status, 1);
		assert.ok(isTypeStripperCrash(out), out.stderr);
	});

	test("does not restart a crash after the CLI started", async () => {
		const out = await start(1, { C8CTL_TEST_FAKE_CRASH_MARKER: "0" });
		assert.strictEqual(out.status, 1);
		assert.strictEqual(out.stdout, "");
	});
});

describe("c8WithOptions does not restart a crashed compiled child", {
	skip: restarts ? "the source entry restarts crashes" : false,
}, () => {
	const { start } = fakeCrashRunner();

	test("returns a single crash unrestarted", async () => {
		const out = await start(1);
		assert.strictEqual(out.status, 1);
		assert.ok(isTypeStripperCrash(out), out.stderr);
		assert.strictEqual(out.stdout, "");
	});
});
