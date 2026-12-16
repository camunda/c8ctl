/**
 * Shared fixtures for the cluster plugin unit tests (default-plugins/cluster).
 */

import assert from "node:assert";
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, afterEach, before } from "node:test";
import { pollUntilValue } from "./polling.ts";

// @ts-expect-error — JS plugin has no declaration file; typed via runtime shape assertions in the tests
const plugin = await import("../../default-plugins/cluster/c8ctl-plugin.js");

export { plugin };

export function setFetch(impl: typeof globalThis.fetch) {
	Object.defineProperty(globalThis, "fetch", {
		value: impl,
		writable: true,
		configurable: true,
	});
}

// Unit tests must be hermetic: no test in this suite may reach the Camunda
// Download Center. Tests that exercise network behaviour stub fetch
// themselves; anything else that calls fetch fails loudly instead of
// depending on a live external service.
// Production discovery code catches fetch failures and falls back, so a
// rejection alone would be swallowed. The guard therefore also records each
// attempt, and a root-level afterEach fails the test that made it.
// Each test file calls this once at the top.
export function installNetworkGuard() {
	const realFetch = globalThis.fetch;
	const unstubbedRequests: string[] = [];
	before(() => {
		setFetch(async (input) => {
			unstubbedRequests.push(String(input));
			throw new Error(
				`Unit test attempted a real network request to ${String(input)}; stub globalThis.fetch instead.`,
			);
		});
	});
	afterEach(() => {
		const attempted = unstubbedRequests.splice(0);
		assert.deepStrictEqual(
			attempted,
			[],
			"test reached the network guard; stub globalThis.fetch instead",
		);
	});
	after(() => {
		setFetch(realFetch);
	});
}

/**
 * Run `fn` with the Download Center unreachable (every fetch rejects) and
 * return how many requests were attempted.
 */
export async function withUnreachableDownloadCenter(
	fn: () => Promise<unknown>,
): Promise<number> {
	const previousFetch = globalThis.fetch;
	let calls = 0;
	setFetch(async () => {
		calls += 1;
		throw new TypeError("fetch failed");
	});
	try {
		await fn();
	} finally {
		setFetch(previousFetch);
	}
	return calls;
}

/** Platform-correct binary name: c8run.exe on Windows, c8run elsewhere. */
export const C8RUN_BINARY =
	process.platform === "win32" ? "c8run.exe" : "c8run";

/**
 * Idle Node child script: it prints one line once Node has started, then idles.
 *
 * Node 24+ renames its main thread during start-up (Linux `comm` goes from
 * `node` to `MainThread`/`node-MainThread`). The plugin's macOS start
 * signature is `ps -o lstart=,comm=`, so a test that mocks darwin on a Linux
 * runner and reads a signature right after the "spawn" event can see two
 * different signatures for one process, and the plugin then treats the live
 * process as a reused PID. "spawn" only means exec succeeded; the printed line
 * means start-up, including the rename, is done. Wait with waitForChildStart().
 */
export const READY_THEN_IDLE =
	'process.stdout.write("ready\\n"); setInterval(() => {}, 1e9)';
export const STARTED_STDIO: ["ignore", "pipe", "ignore"] = [
	"ignore",
	"pipe",
	"ignore",
];

export function spawnIdleNode() {
	return spawn(process.execPath, ["-e", READY_THEN_IDLE], {
		stdio: STARTED_STDIO,
	});
}

export function spawnClusterLauncher(commandLine: string) {
	return spawn(process.execPath, ["-e", READY_THEN_IDLE], {
		argv0: commandLine,
		stdio: STARTED_STDIO,
	});
}

/**
 * Resolve once a child has started: for an idle Node child (stdout piped),
 * when it prints its ready line; for any other child, on "spawn".
 */
export function waitForChildStart(child: ChildProcess): Promise<void> {
	return new Promise<void>((resolveStart, rejectStart) => {
		child.once("error", rejectStart);
		const { stdout } = child;
		if (!stdout) {
			child.once("spawn", () => resolveStart());
			return;
		}
		child.once("exit", (code, signal) =>
			rejectStart(new Error(`child exited before start (${code ?? signal})`)),
		);
		stdout.once("data", () => {
			stdout.destroy();
			resolveStart();
		});
	});
}

export function spawnShellLauncher(scriptPath: string) {
	mkdirSync(dirname(scriptPath), { recursive: true });
	if (process.platform === "win32") {
		const batchPath = `${scriptPath}.bat`;
		writeFileSync(batchPath, "@echo off\r\nset /p line=\r\n");
		return spawn(
			process.env.ComSpec ?? "cmd.exe",
			["/d", "/s", "/c", `""${batchPath}""`],
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
	}

	writeFileSync(
		scriptPath,
		"#!/bin/sh\nwhile IFS= read -r line; do :; done\n",
		{ mode: 0o755 },
	);
	return spawn(scriptPath, [], { stdio: ["pipe", "ignore", "ignore"] });
}

export function mockProcessExecutablePaths(
	pathsByPid: Record<number, string>,
	mockBinDir: string,
) {
	const originalPlatform = os.platform;
	const originalPath = process.env.PATH;
	mkdirSync(mockBinDir, { recursive: true });
	writeFileSync(
		join(mockBinDir, "package.json"),
		JSON.stringify({ type: "commonjs" }),
	);
	const pathsFile = join(mockBinDir, "executable-paths.json");
	writeFileSync(pathsFile, JSON.stringify(pathsByPid));
	writeFileSync(
		join(mockBinDir, "lsof"),
		`#!/usr/bin/env node\nconst { readFileSync } = require("node:fs");\nconst args = process.argv.slice(2);\nconst pid = args[args.indexOf("-p") + 1];\nconst paths = JSON.parse(readFileSync(${JSON.stringify(pathsFile)}, "utf8"));\nif (paths[pid]) process.stdout.write(\`p\${pid}\\nfTXT\\nn\${paths[pid]}\\n\`);\n`,
		{ mode: 0o755 },
	);
	os.platform = () => "darwin";
	syncBuiltinESMExports();
	process.env.PATH = originalPath
		? `${mockBinDir}${delimiter}${originalPath}`
		: mockBinDir;

	return () => {
		if (originalPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = originalPath;
		}
		os.platform = originalPlatform;
		syncBuiltinESMExports();
	};
}

/**
 * Upper bound for obtaining a real process start signature. On Windows each
 * lookup is a blocking `powershell` + CIM call with a 10 s per-call timeout in
 * the plugin, and the first call of a run pays the cold-start cost. A 30 s
 * deadline therefore allowed only three attempts (t=0, 10, 20 s), so a slow
 * runner failed the test without the lookup ever having a fair chance. The
 * signature itself is the readiness signal; this is only a safety net sized to
 * a dozen attempts, so do not tighten it back.
 */
export const SIGNATURE_DEADLINE_MS = 120_000;

/**
 * Whether this host can read real process start signatures: a fingerprinting
 * platform whose signature query can run. False inside a macOS Seatbelt
 * sandbox, where setuid `/bin/ps` cannot start (#1393); tests that need real
 * signatures of live processes skip or adapt there.
 */
export function hostCanFingerprint(): boolean {
	return (
		plugin.platformSupportsProcessSignature() &&
		!plugin.processSignatureQueryUnavailable()
	);
}

/**
 * Skip reason for tests whose untracked pidfile processes must be verified by
 * a real start signature: on a host that cannot run ps (macOS sandbox, #1393)
 * stop correctly refuses to hand such pidfiles to c8run.
 */
export const NEEDS_REAL_SIGNATURES =
	plugin.processSignatureQueryUnavailable() &&
	"this host cannot read process start signatures (macOS sandbox, #1393)";

/**
 * Build a durable running-cluster record for a live PID that `recordedPidIsLive`
 * accepts on BOTH fingerprinting and non-fingerprinting platforms. Since #568 a
 * record entry on a fingerprinting platform MUST carry a start signature to be
 * trusted (a signature-less entry there is treated as a stale/legacy pidfile and
 * rejected), so this captures the real signature where the platform can produce
 * one and degrades to a signature-less record only where it cannot.
 */
export async function liveSelfRecord({
	version = "8.9",
	pid = process.pid,
	signatureOf = plugin.processStartSignature,
	canFingerprint = hostCanFingerprint(),
	unverified = !canFingerprint && plugin.processSignatureQueryUnavailable(),
	timeoutMs = SIGNATURE_DEADLINE_MS,
}: {
	version?: string;
	pid?: number;
	signatureOf?: (pid: number) => string | null;
	canFingerprint?: boolean;
	/** Record the PID as `cluster start` does on a host that cannot run ps (#1393). */
	unverified?: boolean;
	timeoutMs?: number;
} = {}): Promise<{
	version: string;
	pids: number[];
	signatures: Record<number, string>;
}> {
	// A real signature is the readiness signal. The deadline only bounds setup
	// when Windows CIM/PowerShell is slow; it must never produce an unsigned record.
	const sig = canFingerprint
		? await pollUntilValue(
				async () => signatureOf(pid) || undefined,
				timeoutMs,
				100,
				`process start signature for PID ${pid}`,
			)
		: unverified
			? plugin.UNVERIFIED_SIGNATURE
			: null;
	const signatures: Record<number, string> = {};
	if (sig) signatures[pid] = sig;
	return {
		version,
		pids: [pid],
		signatures,
	};
}

/**
 * On a host that cannot run setuid `/bin/ps` (macOS Seatbelt sandbox, #1393),
 * prepend a deterministic, non-setuid `ps` shim to PATH for the rest of this
 * test process and its children. Suites whose fixtures must be stopped
 * successfully call this, so their records carry real (shimmed) signatures
 * instead of unverified markers that `cluster stop` correctly never signals.
 * The shim answers only the two queries the plugin makes (`-o pid=` and
 * `-o lstart=,comm=`) and reports a signature only for a live PID. It is a
 * no-op where `ps` works. Returns true when the shim was installed.
 */
export function useDeterministicPsWhenSandboxed(): boolean {
	if (!plugin.processSignatureQueryUnavailable()) return false;
	const dir = mkdtempSync(join(os.tmpdir(), "c8ctl-fake-ps-"));
	const script = join(dir, "ps");
	writeFileSync(
		script,
		[
			"#!/bin/sh",
			'fmt=""; pid=""',
			'while [ $# -gt 0 ]; do case "$1" in -o) fmt="$2"; shift 2;; -p) pid="$2"; shift 2;; *) shift;; esac; done',
			'[ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || exit 1',
			'case "$fmt" in pid=) echo "$pid";; *) echo "Thu Jan  1 00:00:00 1970 fake-ps-$pid";; esac',
			"",
		].join("\n"),
	);
	chmodSync(script, 0o755);
	process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ""}`;
	after(() => rmSync(dir, { recursive: true, force: true }));
	return true;
}
