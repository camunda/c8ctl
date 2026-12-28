/**
 * Async spawn utility for tests
 *
 * Replaces spawnSync to avoid the Node.js test runner IPC deserialization error:
 *   "Unable to deserialize cloned data due to invalid or unsupported version."
 *
 * spawnSync blocks the event loop, preventing the test runner from processing
 * its IPC messages. Uses the native promisified execFile to keep the event loop
 * free while collecting stdout/stderr.
 */

import { execFile as execFileCb, spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Strict allowlist of binaries this test utility is permitted to invoke.
// The exact current Node executable is allowed so tests can run with a
// fixture-controlled PATH. This also satisfies CodeQL's "Shell command built
// from environment values" query by sanitising the taint flow into `command`.
const ALLOWED_COMMANDS = new Set(["node", "sh", "bash", "zsh", "fish"]);

function assertAllowedCommand(command: string): void {
	if (!ALLOWED_COMMANDS.has(command) && command !== process.execPath) {
		throw new Error(
			`Unsafe command: ${JSON.stringify(command)} is not in the allowlist`,
		);
	}
}

function assertNoNul(value: string, fieldName: string): void {
	// NUL terminates argv/envp on POSIX, so it corrupts process invocation.
	if (value.includes("\u0000")) {
		throw new Error(`Unsafe ${fieldName}: contains NUL byte`);
	}
}

function assertNoControlChars(value: string, fieldName: string): void {
	// For command and cwd, also reject newlines/CR that can confuse path handling
	// and downstream shell invocations that may embed them into scripts.
	if (
		value.includes("\u0000") ||
		value.includes("\n") ||
		value.includes("\r")
	) {
		throw new Error(
			`Unsafe ${fieldName}: contains disallowed control characters`,
		);
	}
}

/**
 * Options accepted by the spawn helpers.
 *
 * `color` opts the child *in* to colored output. By default the helpers
 * neutralise color-forcing environment variables (see {@link resolveSpawnEnv})
 * so output is deterministic regardless of the developer's shell. Set
 * `color: true` only for the rare test that asserts ANSI escapes are present.
 */
export interface SpawnOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeout?: number;
	color?: boolean;
}

/**
 * Build the environment passed to a spawned child.
 *
 * Unless `color: true` is requested, this strips the color-forcing variables
 * (`FORCE_COLOR`, `CLICOLOR_FORCE`, `CLICOLOR`) inherited from the caller's
 * shell and sets `NO_COLOR=1`. `node:util`'s `styleText` (and the CLI's
 * formatters built on it) only emit ANSI escapes when the stream reports color
 * support; a developer who exports `FORCE_COLOR` would otherwise force color
 * into the piped child and break assertions that match plain text (e.g.
 * `/\swarning\s/` or `^\s+ID\s+…`). CI doesn't set those variables, so this
 * keeps local runs deterministic and aligned with CI.
 *
 * When `color: true`, the caller's env is passed through untouched so tests
 * that explicitly set `FORCE_COLOR` can assert on the escapes.
 */
function resolveSpawnEnv(options?: SpawnOptions): NodeJS.ProcessEnv {
	const base = options?.env ?? process.env;
	if (options?.color) {
		return { ...base };
	}
	const env: NodeJS.ProcessEnv = { ...base, NO_COLOR: "1" };
	delete env.FORCE_COLOR;
	delete env.CLICOLOR_FORCE;
	delete env.CLICOLOR;
	return env;
}

function validateSpawnInputs(
	command: string,
	args: string[],
	options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
): void {
	assertAllowedCommand(command);
	assertNoControlChars(command, "command");

	// args may legitimately contain newlines (e.g. `bash -c "multi\nline"`);
	// only NUL bytes are truly unsafe.
	for (const [index, arg] of args.entries()) {
		assertNoNul(arg, `args[${index}]`);
	}

	if (options?.cwd !== undefined) {
		assertNoControlChars(options.cwd, "cwd");
	}

	if (options?.env) {
		for (const [key, value] of Object.entries(options.env)) {
			assertNoControlChars(key, `env key (${key})`);
			if (typeof value === "string") {
				assertNoNul(value, `env value (${key})`);
			}
		}
	}

	if (options?.timeout !== undefined) {
		if (
			typeof options.timeout !== "number" ||
			!Number.isFinite(options.timeout) ||
			options.timeout < 0 ||
			!Number.isSafeInteger(options.timeout)
		) {
			throw new Error(
				`Unsafe timeout: must be a non-negative safe integer (got ${String(options.timeout)})`,
			);
		}
	}
}

/**
 * Outcome of a spawned child.
 *
 * `status` is the exit code, or `null` when the child was terminated by a
 * signal. `timedOut` is true when the helper itself killed the child because
 * it exceeded `timeout`; stderr then ends with an explicit "timed out" note so
 * an assertion that prints stderr names the real cause instead of reading like
 * an ordinary non-zero exit. `timedOut` is tracked independently of the final
 * exit code/signal: a child that installs a SIGTERM handler and then exits 0 or
 * 1 of its own accord is still reported as timed out, with its actual exit
 * `status`/`signal` preserved.
 *
 * `timedOut` is keyed on the helper's own deadline timer, not on
 * `child.killed`: `execFile` also kills a child that exceeds `maxBuffer`, so a
 * buffer overflow sets `killed` without any deadline expiring. Keying on the
 * timer keeps a maxBuffer termination distinct from a timeout — the overflow
 * surfaces as its own `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` diagnostic instead of
 * a spurious "timed out" note. The timer is armed only for a positive timeout:
 * `timeout: 0` disables `execFile`'s kill, so no reporting timer runs either
 * and a child that simply outlives the zero delay is not misreported.
 */
export interface SpawnResult {
	stdout: string;
	stderr: string;
	status: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
}

/** Note appended to stderr when the helper killed the child on timeout. */
// It names the command line, so a hang in CI shows which subprocess stuck
// (the Windows element-template-update-refusal hang).
function timeoutNote(
	timeout: number | undefined,
	signal: string,
	commandLine: string,
): string {
	return `\n[spawn helper] child timed out after ${timeout} ms and was killed with ${signal}: ${commandLine}\n`;
}

/** Grace between each step of the post-deadline kill escalation. */
const SETTLE_GRACE_MS = 5_000;

/**
 * Windows NTSTATUS `STATUS_PRIVILEGED_INSTRUCTION` (0xC0000096) as an exit
 * code: the Node process itself crashed natively. On the Windows CI runners
 * a child occasionally dies this way at start-up, ~250 ms in and before it
 * writes anything. No JavaScript bug produces this code, so it is a
 * host fault, not behaviour of the command under test.
 */
export const WINDOWS_NATIVE_START_CRASH = 0xc0000096;

/** Attempts for a child that never started (see {@link neverStarted}). */
export const START_ATTEMPTS = 3;

/**
 * Longest run that still counts as a start-up crash. Empty output alone does
 * not prove the command did nothing (some commands send a request before they
 * print), so a crash is only replayed when it came too early for the CLI to
 * have loaded and reached the cluster; a later one is reported as is.
 */
export const START_CRASH_WINDOW_MS = 1_000;

/**
 * Whether the child crashed natively before producing anything: the
 * {@link WINDOWS_NATIVE_START_CRASH} exit with no output and no timeout.
 * A CLI failure always exits 1 with a message, so retrying this case
 * cannot hide a bug in the command under test.
 */
export function neverStarted(
	result: Pick<SpawnResult, "status" | "stdout" | "stderr" | "timedOut">,
	elapsedMs: number,
): boolean {
	return (
		elapsedMs < START_CRASH_WINDOW_MS &&
		result.status === WINDOWS_NATIVE_START_CRASH &&
		!result.timedOut &&
		result.stdout === "" &&
		result.stderr === ""
	);
}

/**
 * Whether the child died abnormally: killed by a signal the helper did not
 * send on timeout, or an exit status no program returns on its own (a Windows
 * NTSTATUS crash code such as 0xC0000005 or {@link WINDOWS_NATIVE_START_CRASH}).
 * The cause of such a death is unknown to the helper; it only reports it.
 */
export function diedAbnormally(
	result: Pick<SpawnResult, "status" | "signal" | "timedOut">,
): boolean {
	if (result.timedOut) return false;
	if (result.signal !== null) return true;
	return result.status !== null && (result.status < 0 || result.status > 255);
}

function hexStatus(status: number | null): string {
	return status === null
		? "null"
		: `${status} (0x${(status >>> 0).toString(16).toUpperCase()})`;
}

/**
 * Note appended to stderr when the child died abnormally (see
 * {@link diedAbnormally}), so an exit-status assertion that prints stderr shows
 * the signal, exit status and elapsed time next to the child's full stderr.
 */
export function abnormalExitNote(
	result: Pick<SpawnResult, "status" | "signal">,
	elapsedMs: number,
	commandLine: string,
): string {
	return `\n[spawn helper] child died abnormally: signal=${result.signal ?? "null"} status=${hexStatus(result.status)} elapsed=${Math.round(elapsedMs)} ms (stderr above is complete): ${commandLine}\n`;
}

/**
 * Describes a result for an assertion message: signal, exit status, timeout
 * and the child's full stderr. Pass it as the message of an exit-status
 * assertion so a failure shows what ended the child.
 */
export function describeExit(result: SpawnResult): string {
	return `signal=${result.signal ?? "null"} status=${hexStatus(result.status)} timedOut=${result.timedOut}\nstderr:\n${result.stderr}`;
}

/**
 * Directory for crash evidence, set in CI (`C8CTL_CRASH_DIAGNOSTICS_DIR`) and
 * uploaded as an artifact. Unset locally: nothing is written.
 */
function crashDiagnosticsDir(): string | undefined {
	const dir = process.env.C8CTL_CRASH_DIAGNOSTICS_DIR;
	return dir === undefined || dir === "" ? undefined : dir;
}

/**
 * Records a start-up crash that {@link retryNeverStarted} is about to retry,
 * so a recurrence is visible even when a retry passes: a line on this
 * process's stderr and, in CI, a JSON line in `start-crashes.jsonl` under
 * the crash diagnostics directory.
 */
export function recordRetriedStartCrash(
	result: SpawnResult,
	elapsedMs: number,
	attempt: number,
	commandLine: string,
): void {
	const entry = {
		time: new Date().toISOString(),
		attempt,
		status: hexStatus(result.status),
		signal: result.signal,
		elapsedMs: Math.round(elapsedMs),
		command: commandLine,
		pid: process.pid,
		node: process.version,
		platform: process.platform,
	};
	process.stderr.write(
		`[spawn helper] retrying start-up crash: ${JSON.stringify(entry)}\n`,
	);
	const dir = crashDiagnosticsDir();
	if (dir === undefined) return;
	try {
		mkdirSync(dir, { recursive: true });
		appendFileSync(
			join(dir, "start-crashes.jsonl"),
			`${JSON.stringify(entry)}\n`,
		);
	} catch (err) {
		process.stderr.write(
			`[spawn helper] could not record start-up crash: ${String(err)}\n`,
		);
	}
}

export async function asyncSpawn(
	command: string,
	args: string[],
	options?: SpawnOptions,
): Promise<SpawnResult> {
	const commandLine = [command, ...args].join(" ");
	let lastElapsedMs = 0;
	const result = await retryNeverStarted(
		async () => {
			const started = performance.now();
			const once = await asyncSpawnOnce(command, args, options);
			lastElapsedMs = performance.now() - started;
			return once;
		},
		undefined,
		(retried, elapsedMs, attempt) =>
			recordRetriedStartCrash(retried, elapsedMs, attempt, commandLine),
	);
	return diedAbnormally(result)
		? {
				...result,
				stderr:
					result.stderr + abnormalExitNote(result, lastElapsedMs, commandLine),
			}
		: result;
}

/**
 * Runs `spawnOnce` again while its result is a child that never started, up
 * to {@link START_ATTEMPTS} runs, and returns the last result. `onRetry`
 * is called for each crash that is retried, so it can be recorded.
 */
export async function retryNeverStarted(
	spawnOnce: () => Promise<SpawnResult>,
	now: () => number = performance.now.bind(performance),
	onRetry: (
		result: SpawnResult,
		elapsedMs: number,
		attempt: number,
	) => void = () => {},
): Promise<SpawnResult> {
	for (let attempt = 1; ; attempt++) {
		const started = now();
		const result = await spawnOnce();
		const elapsedMs = now() - started;
		if (attempt >= START_ATTEMPTS || !neverStarted(result, elapsedMs)) {
			return result;
		}
		onRetry(result, elapsedMs, attempt);
	}
}

async function asyncSpawnOnce(
	command: string,
	args: string[],
	options?: SpawnOptions,
): Promise<SpawnResult> {
	const env = resolveSpawnEnv(options);
	validateSpawnInputs(command, args, { ...options, env });
	return await new Promise<SpawnResult>((resolve) => {
		// Track deadline expiry with the helper's own timer rather than reading
		// `child.killed` in the callback: `execFile` also kills a child that
		// exceeds `maxBuffer` (setting `killed` with no deadline elapsed), so
		// `killed` alone cannot distinguish a timeout from a buffer overflow.
		// The timer shares the timeout's deadline; when it fires we know the
		// kill that follows is the timeout's, and we mark it before execFile's
		// own callback reports the terminated child.
		let deadlineExpired = false;
		// Arm the reporting timer only for a positive timeout. `timeout: 0`
		// disables Node's execFile timeout (the child is never killed), so a
		// zero-delay timer here would fire on the next tick and misreport a
		// child that merely outlives it as `timedOut: true` — with a spurious
		// "killed with SIGTERM" note for a process that was never signalled.
		// After the deadline, execFile sends SIGTERM but only calls back once the
		// child's stdout/stderr close. A child that ignores SIGTERM, or a
		// grandchild that inherited the pipes, keeps them open and the test hangs
		// until the CI job is cancelled. So escalate: SIGKILL after a grace
		// period, then destroy the pipes so the callback runs regardless.
		let escalation: NodeJS.Timeout | undefined;
		const deadline =
			options?.timeout !== undefined && options.timeout > 0
				? setTimeout(() => {
						deadlineExpired = true;
						escalation = setTimeout(() => {
							child.kill("SIGKILL");
							escalation = setTimeout(() => {
								child.stdout?.destroy();
								child.stderr?.destroy();
							}, SETTLE_GRACE_MS);
							escalation.unref?.();
						}, SETTLE_GRACE_MS);
						escalation.unref?.();
					}, options.timeout)
				: undefined;
		deadline?.unref?.();
		const child = execFileCb(
			command,
			args,
			{
				cwd: options?.cwd,
				env,
				maxBuffer: 10 * 1024 * 1024,
				...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
			},
			(err, stdout, stderr) => {
				if (deadline !== undefined) clearTimeout(deadline);
				if (escalation !== undefined) clearTimeout(escalation);
				// A child that handles the timeout's SIGTERM and exits normally
				// closes with a null signal (and exit code 0 or 1), yet it was
				// still timed out — so key on the deadline, not a terminal signal.
				// A maxBuffer overflow kills the child without the deadline
				// expiring, so it reports timedOut: false and keeps its own
				// ERR_CHILD_PROCESS_STDIO_MAXBUFFER diagnostic.
				const timedOut = deadlineExpired;
				const signal = err?.signal ?? null;
				const status =
					err === null
						? 0
						: typeof err.code === "number"
							? err.code
							: signal
								? null
								: 1;
				// A maxBuffer overflow kills the child and reports only via err —
				// the child's own stderr is empty, so without this the non-zero
				// status would be unreadable. Surface that specific diagnostic;
				// ordinary non-zero exits already carry their own stderr and are
				// left untouched.
				const isMaxBuffer = err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
				const failureNote =
					!timedOut && isMaxBuffer && err?.message
						? `\n[spawn helper] ${err.message}\n`
						: "";
				resolve({
					stdout: stdout ?? "",
					stderr:
						(stderr ?? "") +
						failureNote +
						(timedOut
							? timeoutNote(
									options?.timeout,
									signal ?? "SIGTERM",
									[command, ...args].join(" "),
								)
							: ""),
					status,
					signal,
					timedOut,
				});
			},
		);
	});
}

/**
 * Spawn variant that lets callers drive stdin programmatically — needed
 * for testing pipeline behaviour (slow producers, multi-chunk writes).
 * The `writeStdin` callback receives the child's stdin stream and is
 * awaited before stdin is closed via end().
 */
export async function asyncSpawnWithStdin(
	command: string,
	args: string[],
	writeStdin: (stdin: NodeJS.WritableStream) => void | Promise<void>,
	options?: SpawnOptions,
): Promise<SpawnResult> {
	const env = resolveSpawnEnv(options);
	validateSpawnInputs(command, args, { ...options, env });
	const started = performance.now();
	const child = spawn(command, args, {
		stdio: ["pipe", "pipe", "pipe"],
		cwd: options?.cwd,
		env,
		...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
	});

	let stdout = "";
	let stderr = "";
	child.stdout?.setEncoding("utf-8");
	child.stderr?.setEncoding("utf-8");
	child.stdout?.on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr?.on("data", (chunk: string) => {
		stderr += chunk;
	});

	const stdin = child.stdin;
	if (!stdin) throw new Error("child has no stdin");
	stdin.on("error", (err: NodeJS.ErrnoException) => {
		if (err.code === "EPIPE") {
			// EPIPE is expected: the child may close stdin before we finish writing
			// (e.g. when the command rejects input early). Surfacing it would
			// mask the real test signal in stderr/exit.
			return;
		}
		// All other stdin errors are real failures; surface them in stderr so
		// they are visible in test output rather than silently swallowed.
		stderr += `stdin error: ${err.message}\n`;
	});

	// Create the close/error promise BEFORE awaiting writeStdin so we don't
	// miss the 'close' event if the child exits early (e.g. rejects input
	// immediately). Any buffered 'close' emission will be captured by the
	// already-registered listener rather than being lost between the two awaits.
	const statusPromise = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>((resolve, reject) => {
		child.on("close", (code, signal) => resolve({ code, signal }));
		child.on("error", (err) => {
			stderr += `${err.message}\n`;
			reject(err);
		});
	});

	try {
		await writeStdin(stdin);
	} finally {
		stdin.end();
	}

	const { code, signal } = await statusPromise;
	// spawn()'s `timeout` kills via `child.kill()`, which sets `killed`; this
	// helper never calls kill() for any other reason, so `killed` alone marks a
	// timeout. (Unlike `asyncSpawn` there is no `maxBuffer` here — stdout/stderr
	// are drained by listeners, not buffered — so no buffer overflow can also
	// set `killed`.) A child that handles SIGTERM and exits normally closes with
	// a null signal (and exit code 0 or 1) but is still a timeout, so do not
	// require a terminal signal here.
	const timedOut = child.killed;
	if (timedOut) {
		stderr += timeoutNote(
			options?.timeout,
			signal ?? "SIGTERM",
			[command, ...args].join(" "),
		);
	}

	const result = { stdout, stderr, status: code, signal, timedOut };
	if (diedAbnormally(result)) {
		result.stderr += abnormalExitNote(
			result,
			performance.now() - started,
			[command, ...args].join(" "),
		);
	}
	return result;
}
