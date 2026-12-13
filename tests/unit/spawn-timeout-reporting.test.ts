/**
 * Guard for how the test spawn helpers report a child they killed on timeout.
 *
 * Regression context: when a spawned CLI exceeded its `timeout`, the helpers
 * killed it and reported a plain `status: 1` with whatever stderr had been
 * captured (often nothing). A hung command was then indistinguishable from a
 * command that exited 1 on its own, so a CI failure read as a bare
 * `1 !== 0` with no hint that the deadline — not the CLI — ended the run.
 *
 * The contract pinned here, for every spawn helper:
 * - a timed-out child reports `timedOut: true`, carries an explicit "timed out
 *   after N ms" note in stderr naming the signal sent, and preserves the
 *   child's actual exit status/signal — even when the child handles the
 *   timeout's SIGTERM and exits 0 or 1 on its own (then `signal` is null and
 *   `status` is that exit code, but `timedOut` is still true);
 * - an unhandled timeout kill reports `signal: SIGTERM` and `status: null`
 *   (Node's convention for a signal-terminated child);
 * - a child that exits on its own reports `timedOut: false` and `signal: null`;
 * - a maxBuffer overflow kills the child without the deadline expiring, so it
 *   reports `timedOut: false` and keeps its own
 *   `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` diagnostic rather than a spurious
 *   "timed out" note;
 * - `timeout: 0` disables the kill entirely, so a child that outlives the next
 *   tick reports `timedOut: false` — no reporting timer is armed for a
 *   non-positive timeout.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { asyncSpawn, asyncSpawnWithStdin } from "../utils/spawn.ts";

// Stays alive until killed; the timeout below is the only thing that ends it.
const HANG = ["-e", "setInterval(() => {}, 1000)"];
const EXIT_ONE = ["-e", "process.stderr.write('own failure'); process.exit(1)"];
// Install a SIGTERM handler, then stay alive until the timeout's SIGTERM lands
// — at which point the handler fires and the child exits 0/1 on its own terms.
// The close event then carries that exit code and a null signal (the
// graceful-shutdown shape, e.g. mcp-proxy) that must still be reported as a
// timeout.
const HANDLED_SIGTERM_EXIT_ZERO = [
	"-e",
	"process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)",
];
const HANDLED_SIGTERM_EXIT_ONE = [
	"-e",
	"process.on('SIGTERM', () => process.exit(1)); setInterval(() => {}, 1000)",
];
// Emits more than asyncSpawn's 10 MiB maxBuffer, triggering a buffer-overflow
// kill (ERR_CHILD_PROCESS_STDIO_MAXBUFFER) that sets child.killed without any
// deadline expiring — must NOT be reported as a timeout.
const MAXBUFFER_OVERFLOW = [
	"-e",
	"process.stdout.write('x'.repeat(11 * 1024 * 1024))",
];
// Short deadline for the kill timer on the intentionally hanging child; keep
// it small so that case ends quickly.
const TIMEOUT_MS = 300;
// Generous deadline for children that must start a fresh Node process and run
// user code before the helper acts: the ordinary-exit control (write stderr,
// exit 1) and the handled-SIGTERM fixtures (install the handler). A fresh Node
// process installs its SIGTERM handler in well under 100 ms; giving these cases
// a multi-second deadline leaves orders of magnitude of startup headroom, so CI
// load cannot fire the timeout before the handler exists and turn the kill into
// an unhandled SIGTERM. The deadline is still the only thing that ends the
// child — the property under test (a handled SIGTERM is reported as a timeout)
// is preserved, with no separate readiness probe that would observe a different
// process than the one the helper manages.
const GENEROUS_TIMEOUT_MS = 30_000;
// Deadline for the handled-SIGTERM fixtures: large enough that a slow CI start
// (handler install ≈ 90 ms) cannot race the kill, small enough to keep the
// suite fast. Sits between the short HANG deadline and the ordinary-exit
// safety net.
const HANDLED_SIGTERM_TIMEOUT_MS = 5_000;

const helpers = {
	asyncSpawn: (args: string[], timeout: number) =>
		asyncSpawn("node", args, { timeout }),
	asyncSpawnWithStdin: (args: string[], timeout: number) =>
		asyncSpawnWithStdin("node", args, () => {}, { timeout }),
};

// Native Windows cannot deliver a POSIX SIGTERM to a child's JS handler:
// `child.kill('SIGTERM')` forcibly terminates the process, so the
// handled-SIGTERM fixtures can never produce the expected graceful exit there.
// The unhandled-timeout and own-exit cases remain meaningful on Windows.
const ON_WINDOWS = process.platform === "win32";

describe("spawn helpers: timeout reporting (regression guard)", () => {
	for (const [name, run] of Object.entries(helpers)) {
		test(`${name} reports a timed-out child as killed, not as exit code 1`, async () => {
			const result = await run(HANG, TIMEOUT_MS);
			assert.equal(result.timedOut, true);
			assert.equal(result.signal, "SIGTERM");
			assert.equal(result.status, null);
			assert.match(
				result.stderr,
				new RegExp(`timed out after ${TIMEOUT_MS} ms`),
			);
			// The note names the stuck command line (executable and arguments).
			assert.ok(
				result.stderr.includes(`: node ${HANG.join(" ")}`),
				`stderr should name the command line, got: ${result.stderr}`,
			);
		});

		test(`${name} reports a handled SIGTERM that exits 0 as a timeout`, async (t) => {
			if (ON_WINDOWS) {
				t.skip(
					"Windows child.kill emulates termination, not POSIX signal delivery",
				);
				return;
			}
			const result = await run(
				HANDLED_SIGTERM_EXIT_ZERO,
				HANDLED_SIGTERM_TIMEOUT_MS,
			);
			assert.equal(result.timedOut, true);
			assert.equal(result.signal, null);
			assert.equal(result.status, 0);
			assert.match(
				result.stderr,
				new RegExp(
					`timed out after ${HANDLED_SIGTERM_TIMEOUT_MS} ms and was killed with SIGTERM`,
				),
			);
		});

		test(`${name} reports a handled SIGTERM that exits 1 as a timeout`, async (t) => {
			if (ON_WINDOWS) {
				t.skip(
					"Windows child.kill emulates termination, not POSIX signal delivery",
				);
				return;
			}
			const result = await run(
				HANDLED_SIGTERM_EXIT_ONE,
				HANDLED_SIGTERM_TIMEOUT_MS,
			);
			assert.equal(result.timedOut, true);
			assert.equal(result.signal, null);
			assert.equal(result.status, 1);
			assert.match(
				result.stderr,
				new RegExp(
					`timed out after ${HANDLED_SIGTERM_TIMEOUT_MS} ms and was killed with SIGTERM`,
				),
			);
		});

		test(`${name} reports a child's own non-zero exit unchanged`, async () => {
			const result = await run(EXIT_ONE, GENEROUS_TIMEOUT_MS);
			assert.equal(result.timedOut, false);
			assert.equal(result.signal, null);
			assert.equal(result.status, 1);
			assert.equal(result.stderr, "own failure");
		});
	}

	test("asyncSpawn reports a maxBuffer overflow as a buffer error, not a timeout", async () => {
		const result = await asyncSpawn("node", MAXBUFFER_OVERFLOW, {
			timeout: GENEROUS_TIMEOUT_MS,
		});
		assert.equal(result.timedOut, false);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /maxBuffer length exceeded/);
		assert.doesNotMatch(result.stderr, /timed out/);
	});

	// `timeout: 0` disables Node's execFile timeout, so the child is never
	// killed. The helper must therefore not arm its zero-delay reporting timer
	// either — otherwise a child that merely outlives the next tick would be
	// misreported as `timedOut: true` with a spurious "killed with SIGTERM"
	// note for a process that was never signalled.
	test("asyncSpawn with timeout: 0 reports a normal exit, not a timeout", async () => {
		const result = await asyncSpawn(
			"node",
			["-e", "setTimeout(() => process.exit(0), 300)"],
			{ timeout: 0 },
		);
		assert.equal(result.timedOut, false);
		assert.equal(result.signal, null);
		assert.equal(result.status, 0);
		assert.doesNotMatch(result.stderr, /timed out/);
	});
});

// A child that ignores the timeout's SIGTERM must not hang the test.
// asyncSpawn escalates to SIGKILL (and then closes the pipes), so it settles.
// If that escalation ever regresses, the fixture would outlive the test and
// keep the shard alive: each test therefore carries an explicit timeout, and
// the after-hook SIGKILLs every fixture process (and descendant) it spawned,
// unconditionally — so a regression fails fast instead of hanging CI.
describe("asyncSpawn kill escalation", () => {
	const pidDir = mkdtempSync(join(tmpdir(), "c8ctl-spawn-escalation-"));
	const pidFile = join(pidDir, "fixture.pid");
	const spawnedPids = new Set<number>();
	const ESCALATION_TEST_TIMEOUT_MS = 20_000;

	after(() => {
		// Every fixture records its PID in its own file in pidDir as soon as it
		// starts, so cleanup works even when a test times out before it could
		// register the PID itself.
		for (const name of readdirSync(pidDir)) {
			if (!name.endsWith(".pid")) continue;
			try {
				const recorded = Number(readFileSync(join(pidDir, name), "utf8"));
				if (Number.isInteger(recorded) && recorded > 0)
					spawnedPids.add(recorded);
			} catch {
				// unreadable: fixture never finished writing
			}
		}
		for (const pid of spawnedPids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
		rmSync(pidDir, { recursive: true, force: true });
	});

	test("a child that ignores SIGTERM is still settled as timed out", {
		skip:
			process.platform === "win32" && "SIGTERM cannot be ignored on Windows",
		timeout: ESCALATION_TEST_TIMEOUT_MS,
	}, async () => {
		const result = await asyncSpawn(
			process.execPath,
			[
				"-e",
				`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)`,
			],
			// asyncSpawn buffers output until exit, so the parent cannot observe
			// readiness; a deadline well past Node's startup time instead ensures
			// the SIGTERM handler is installed before the SIGTERM arrives.
			{ timeout: 3000 },
		);
		assert.equal(result.timedOut, true);
		assert.equal(result.signal, "SIGKILL");
		assert.match(result.stderr, /timed out after 3000 ms/);
	});

	// The direct child exits at once, but a descendant inherits its stdout and
	// stderr and keeps them open, so the child's exit alone never settles the
	// call. Pins that the helper still settles as timed out once the deadline
	// passes (execFile's timeout kill destroys the pipes; asyncSpawn's SIGKILL
	// escalation is the backstop), rather than waiting on the descendant.
	test("a descendant holding the inherited pipes does not hang the helper", {
		timeout: ESCALATION_TEST_TIMEOUT_MS,
	}, async () => {
		const grandchild = "setTimeout(() => process.exit(0), 60000)";
		const descendantPidFile = join(pidDir, "descendant.pid");
		const parent = `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' }); require('node:fs').writeFileSync(${JSON.stringify(descendantPidFile)}, String(c.pid)); process.stdout.write('pid:' + c.pid + '\\n'); c.unref(); process.exit(0);`;
		const started = Date.now();
		const result = await asyncSpawn(process.execPath, ["-e", parent], {
			// Well past Node's startup time, so the descendant is always spawned
			// before the deadline.
			timeout: 3000,
		});
		const pid = Number(/pid:(\d+)/.exec(result.stdout)?.[1]);
		if (Number.isInteger(pid) && pid > 0) spawnedPids.add(pid);
		try {
			assert.ok(
				Number.isInteger(pid) && pid > 0,
				`descendant was spawned (stdout: ${JSON.stringify(result.stdout)})`,
			);
			// On Windows the descendant does not keep the child's pipe handles
			// open past the child's exit, so the call settles as a normal exit;
			// elsewhere it settles only through the timeout.
			if (process.platform === "win32") {
				assert.equal(result.timedOut, false);
				assert.equal(result.status, 0);
			} else {
				assert.equal(result.timedOut, true);
			}
			assert.ok(Date.now() - started < 30_000, "settled within the bound");
		} finally {
			if (Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		}
	});
});
