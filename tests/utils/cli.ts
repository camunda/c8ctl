/**
 * Shared test utilities for CLI behavioural (dry-run) tests.
 *
 * Provides a subprocess helper that invokes the CLI with a deterministic
 * environment and a JSON parser for dry-run output.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CLI_TIMEOUT } from "./deadline.ts";
import { asyncSpawn, asyncSpawnWithStdin, type SpawnResult } from "./spawn.ts";

const SRC_CLI = resolve(import.meta.dirname, "../../src/index.ts");
const DIST_CLI = resolve(import.meta.dirname, "../../dist/index.js");

/**
 * The CLI entry the subprocess helpers start: the TypeScript sources, or
 * the compiled `dist/index.js` when `C8CTL_TEST_CLI=dist`.
 *
 * Node 22's compile cache does not cover type-stripped modules (Node 24+
 * caches them), so on Node 22 every start-up from the sources compiles the
 * whole CLI again: about 1.1 s against 0.75 s on Node 24/26. The compiled
 * entry is cached on every version (~0.65 s). The acceptance scenarios,
 * which spawn hundreds of short `c8` processes, run against `dist/`.
 */
export function cliEntry(env: NodeJS.ProcessEnv = process.env): string {
	const choice = env.C8CTL_TEST_CLI;
	if (choice === undefined || choice === "" || choice === "src") return SRC_CLI;
	if (choice === "dist") return DIST_CLI;
	throw new Error(`C8CTL_TEST_CLI must be "src" or "dist", got "${choice}"`);
}

const CLI = cliEntry();

/** Shared V8 compile cache for CLI subprocesses (see `buildChildEnv`). */
const COMPILE_CACHE_DIR = join(tmpdir(), "c8ctl-test-compile-cache");

/**
 * Names the failing module if Node's type stripper fails (see the file).
 * A file URL, because `--import` rejects absolute Windows paths (`C:\…`).
 */
const TS_STRIP_DIAGNOSTICS = pathToFileURL(
	resolve(import.meta.dirname, "ts-strip-diagnostics.ts"),
).href;

/**
 * Node flags put before the CLI entry. The compiled entry needs no type
 * stripping, so it gets no TypeScript preload either: loading one would
 * start the type stripper the `dist` mode exists to avoid.
 */
const ENTRY_NODE_ARGS = [
	...crashReportNodeArgs(),
	...(CLI === DIST_CLI
		? []
		: ["--experimental-strip-types", "--import", TS_STRIP_DIAGNOSTICS]),
];

/**
 * In CI (`C8CTL_CRASH_DIAGNOSTICS_DIR` set), a CLI child that hits a fatal
 * V8/Node error writes a diagnostic report there, which the workflow uploads
 * as an artifact. Native crashes on Windows are captured by WER local dumps
 * that the workflow enables. Evidence only: nothing changes how the CLI runs.
 */
function crashReportNodeArgs(): string[] {
	const dir = process.env.C8CTL_CRASH_DIAGNOSTICS_DIR;
	return dir === undefined || dir === ""
		? []
		: ["--report-on-fatalerror", `--report-directory=${dir}`];
}

/**
 * A shared temp data dir with outputMode set to "json" so that tests
 * produce deterministic output regardless of the host environment.
 */
const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), "c8ctl-test-"));
writeFileSync(
	join(TEST_DATA_DIR, "session.json"),
	JSON.stringify({ outputMode: "json" }),
);

/**
 * Options recognised by the test `c8WithOptions()` helper.
 *
 * `timeout` is forwarded to `asyncSpawn` and ultimately to Node's `execFile`,
 * which SIGTERMs the child after the deadline. It defaults to
 * {@link DEFAULT_CLI_TIMEOUT} so a regression cannot stall the suite.
 * `stdin` is written to the child and then closed. `nodeArgs` go to `node`
 * before the CLI path (e.g. `--import <preload>`), which avoids quoting paths
 * into `NODE_OPTIONS`. `env` is merged over the deterministic test env; an
 * `undefined` value removes the variable. `cwd` sets the working directory.
 * `isolatedEnv` builds the env from an empty base instead: only `env` plus
 * the few process-level variables Node needs ({@link ISOLATED_BASE_ENV}),
 * so nothing (credentials included) is inherited from the parent.
 */
export interface C8Options {
	timeout?: number;
	stdin?: string;
	nodeArgs?: string[];
	env?: Record<string, string | undefined>;
	cwd?: string;
	isolatedEnv?: boolean;
}

/**
 * The only parent variables an `isolatedEnv` child sees: how to find
 * programs and the temp dir. No cluster, credential or proxy settings.
 */
export const ISOLATED_BASE_ENV = [
	"PATH",
	"Path",
	"SystemRoot",
	"TMPDIR",
	"TEMP",
	"TMP",
] as const;

function isolatedBaseEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of ISOLATED_BASE_ENV) {
		if (process.env[key] !== undefined) env[key] = process.env[key];
	}
	env.NODE_COMPILE_CACHE = process.env.NODE_COMPILE_CACHE ?? COMPILE_CACHE_DIR;
	return env;
}

export { DEFAULT_CLI_TIMEOUT };

/**
 * Build the env passed to every spawned CLI process.
 *
 * Sanitises DEBUG / C8CTL_DEBUG / NODE_DEBUG / NODE_OPTIONS so a developer or
 * CI runner that exports a debug variable doesn't add stray stderr output that
 * breaks tests asserting on a clean stderr (e.g. the --help contract sweep).
 * The prod CLI's own logging is unaffected — these are debug-only env vars
 * consulted by Node and by the CLI's verbose-logging path.
 */
function buildChildEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		CAMUNDA_BASE_URL: "http://test-cluster/v2",
		HOME: "/tmp/c8ctl-test-nonexistent-home",
		C8CTL_DATA_DIR: TEST_DATA_DIR,
	};
	delete env.DEBUG;
	delete env.C8CTL_DEBUG;
	delete env.NODE_DEBUG;
	delete env.NODE_OPTIONS;
	// Every c8() call starts a fresh Node process that compiles the whole CLI
	// again. A shared on-disk compile cache lets the later ones skip most of
	// that work (#1008). The cache is keyed by source content, so a changed
	// file is recompiled; Node ignores the variable where it is unsupported.
	env.NODE_COMPILE_CACHE ??= COMPILE_CACHE_DIR;
	return env;
}

/**
 * Invoke the CLI as a subprocess with a test-friendly environment.
 * Sets CAMUNDA_BASE_URL so commands resolve a cluster config without
 * needing a real profile or running cluster.
 * Forces JSON output mode via C8CTL_DATA_DIR so tests are deterministic.
 */
export function c8(...args: string[]): Promise<SpawnResult> {
	return c8WithOptions({}, ...args);
}

/**
 * Like `c8()`, but merges `extraEnv` over the deterministic test env.
 * Use this to point the CLI at a local stub server (override
 * `CAMUNDA_BASE_URL`) so error paths that need a real HTTP response —
 * e.g. an HTTP 413 from the cluster ingress — can be exercised without a
 * live cluster.
 */
export function c8WithEnv(
	extraEnv: Record<string, string>,
	...args: string[]
): Promise<SpawnResult> {
	return c8WithOptions({ env: extraEnv }, ...args);
}

/**
 * Like `c8()`, but accepts {@link C8Options}: a timeout (default
 * {@link DEFAULT_CLI_TIMEOUT}), stdin, extra node args, extra env and a cwd.
 */
export async function c8WithOptions(
	opts: C8Options,
	...args: string[]
): Promise<SpawnResult> {
	const env: NodeJS.ProcessEnv = {
		...(opts.isolatedEnv ? isolatedBaseEnv() : buildChildEnv()),
		...opts.env,
	};
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		if (value === undefined) delete env[key];
	}
	const argv = [...ENTRY_NODE_ARGS, ...(opts.nodeArgs ?? []), CLI, ...args];
	const options = {
		env,
		timeout: opts.timeout ?? DEFAULT_CLI_TIMEOUT,
		...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
	};
	const { stdin } = opts;
	return stdin === undefined
		? asyncSpawn(process.execPath, argv, options)
		: asyncSpawnWithStdin(
				process.execPath,
				argv,
				(stream) => {
					stream.write(stdin);
				},
				options,
			);
}

/**
 * Run the CLI with its stdout reader already closed, as `cmd | head -c 1` does
 * before the first write. Resolves with the exit status and stderr.
 */
export function c8WithClosedStdout(
	opts: C8Options,
	...args: string[]
): Promise<{ status: number | null; stderr: string }> {
	const env: NodeJS.ProcessEnv = {
		...(opts.isolatedEnv ? isolatedBaseEnv() : buildChildEnv()),
		...opts.env,
	};
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		if (value === undefined) delete env[key];
	}
	return new Promise((resolvePromise, reject) => {
		const child = spawn("node", [...ENTRY_NODE_ARGS, CLI, ...args], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
			timeout: opts.timeout ?? DEFAULT_CLI_TIMEOUT,
		});
		let stderr = "";
		child.stderr.setEncoding("utf-8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.stdout.destroy();
		child.on("error", reject);
		child.on("close", (status) => resolvePromise({ status, stderr }));
	});
}

/**
 * Run the CLI, and once `when()` is true send it `signal`. Polling the
 * condition rather than using a timer keeps the signal from landing before the
 * CLI has reached the state under test. `timeout` is only a safety net (SIGKILL).
 */
export function c8SignalledWhen(
	opts: C8Options & { signal: NodeJS.Signals; when: () => boolean },
	...args: string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	const env: NodeJS.ProcessEnv = {
		...(opts.isolatedEnv ? isolatedBaseEnv() : buildChildEnv()),
		...opts.env,
	};
	for (const [key, value] of Object.entries(opts.env ?? {})) {
		if (value === undefined) delete env[key];
	}
	return new Promise((resolvePromise, reject) => {
		const child = spawn("node", [...ENTRY_NODE_ARGS, CLI, ...args], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
			timeout: opts.timeout ?? DEFAULT_CLI_TIMEOUT,
			killSignal: "SIGKILL",
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf-8");
		child.stderr.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		const poll = setInterval(() => {
			if (!opts.when()) return;
			clearInterval(poll);
			child.kill(opts.signal);
		}, 50);
		child.on("error", reject);
		child.on("close", (status) => {
			clearInterval(poll);
			resolvePromise({ status, stdout, stderr });
		});
	});
}

/**
 * Parse the JSON dry-run payload from CLI stdout.
 * Throws a descriptive error if stdout is not valid JSON.
 */
export function parseJson(
	result: Pick<SpawnResult, "stdout" | "stderr" | "status">,
): Record<string, unknown> {
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error(
			`Failed to parse JSON from stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
	}
}

/**
 * Start the CLI with an isolated environment and return the child, for a
 * test that must signal it while it runs. The caller waits for `close`.
 */
export function c8Child(
	env: NodeJS.ProcessEnv,
	...args: string[]
): import("node:child_process").ChildProcess {
	return spawn(process.execPath, [...ENTRY_NODE_ARGS, CLI, ...args], {
		env: { ...isolatedBaseEnv(), ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
}
