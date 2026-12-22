/**
 * Shared helpers for the `c8ctl setup` behavioural tests, split across
 * setup.test.ts, setup-remove.test.ts and setup-rerun.test.ts so each file
 * runs in its own test process (see the header of setup.test.ts).
 */

/**
 * Behavioural tests for `c8ctl setup`: registration, welcome + plan
 * output, --dry-run, help, completion, the interactive prompts driven
 * through a fake TTY (including the cluster→blueprint dependency), and
 * full execution of every step against the offline stub in
 * tests/utils/setup-stub.ts (cluster child processes, GitHub, the
 * Orchestration Cluster API, Modeler detection, gh, browser).
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CLI_TIMEOUT } from "./cli.ts";

export const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.ts");
export const FAKE_TTY = pathToFileURL(
	resolve(import.meta.dirname, "..", "utils", "fake-tty.ts"),
).href;
export const SETUP_STUB = pathToFileURL(
	resolve(import.meta.dirname, "..", "utils", "setup-stub.ts"),
).href;

export const BRAND_BLUE = "\x1b[38;2;79;57;246m";
export const PROMPT_TEXT = "What should we set up for you?";
export const BLUEPRINT_PROMPT_TEXT =
	"Which starter blueprint should we install?";
export const ENVIRONMENT_PROMPT_TEXT =
	"Environment checks found issues. Continue anyway?";
export const SETUP_GUIDE_URL =
	"https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/";

export function vscodeMcpConfigPath(home: string): string {
	const appData =
		process.platform === "darwin"
			? join(home, "Library", "Application Support")
			: process.platform === "win32"
				? join(home, "AppData", "Roaming")
				: join(home, ".config");
	return join(appData, "Code", "User", "mcp.json");
}

export interface InteractiveResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface KeyStage {
	/** stderr marker that arms this stage. */
	waitFor: string;
	/** Keys written (stdin closed) once the marker appears. */
	keys: string;
	/** Runs after the marker renders, before the keys are sent. */
	beforeKeys?: () => void;
}

/**
 * Spawn `c8ctl setup` under a fake TTY, then send each stage's keys when
 * its marker renders on stderr. Mirrors the prompt driver in
 * tests/utils/deploy-resources.ts.
 *
 * The child env forwards the isolated C8CTL_DATA_DIR from the test
 * preload (or allocates a dedicated temp dir) so spawned processes never
 * touch the developer's real session, profiles or completion files.
 * A run that renders no menu (e.g. `--json`) exits on its own; a menu
 * whose marker never matches is killed at the safety net.
 */
export function runInteractive(
	stages: KeyStage[],
	{
		args = [],
		env = {},
		nodeArgs = [],
		cwd,
	}: {
		args?: string[];
		env?: Record<string, string>;
		nodeArgs?: string[];
		/** Working directory — pass a temp dir for runs that scaffold. */
		cwd?: string;
	} = {},
): Promise<InteractiveResult> {
	const forwardedDataDir = process.env.C8CTL_DATA_DIR;
	const ownDataDir = forwardedDataDir
		? undefined
		: mkdtempSync(join(tmpdir(), "c8ctl-setup-test-"));
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				FAKE_TTY,
				...nodeArgs,
				CLI,
				"setup",
				...args,
			],
			{
				stdio: ["pipe", "pipe", "pipe"],
				...(cwd !== undefined ? { cwd } : {}),
				env: {
					PATH: process.env.PATH,
					HOME: "/tmp/c8ctl-test-nonexistent-home",
					C8CTL_DATA_DIR: forwardedDataDir ?? ownDataDir,
					C8CTL_INTERACTIVE: "true",
					C8CTL_OUTPUT_MODE: "text",
					...env,
				},
			},
		);
		let stdout = "";
		let stderr = "";
		let stageIndex = 0;
		const sendStage = () => {
			if (stageIndex >= stages.length) return;
			stages[stageIndex].beforeKeys?.();
			child.stdin.write(stages[stageIndex].keys);
			stageIndex += 1;
			if (stageIndex >= stages.length) child.stdin.end();
		};
		child.stdout.setEncoding("utf-8");
		child.stderr.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
			// The marker row signals the prompt has rendered; piped stdin
			// buffers, so the keys are delivered once the prompt listens.
			if (
				stageIndex < stages.length &&
				stderr.includes(stages[stageIndex].waitFor)
			) {
				sendStage();
			}
		});
		// Safety net only: a stuck prompt must not hang the test runner.
		// No earlier "no menu yet" fallback: on a loaded host the first
		// prompt can take longer than any fixed guess to render, and keys
		// sent before it renders cancel a run that was about to succeed.
		const timer = setTimeout(() => child.kill("SIGKILL"), DEFAULT_CLI_TIMEOUT);
		child.on("error", rejectRun);
		child.on("close", (status) => {
			clearTimeout(timer);
			if (ownDataDir) rmSync(ownDataDir, { recursive: true, force: true });
			resolveRun({ status, stdout, stderr });
		});
	});
}

/**
 * An offline execution sandbox for `c8ctl setup --yes`:
 * - a temp working directory the blueprint project is scaffolded into
 * - a fake `camunda-modeler` executable (the Linux installed-lookup;
 *   macOS/Windows detection is patched in the stub, which the `c8ctl
 *   modeler install` child loads as well)
 * - a fixture HOME with a `.claude` directory, so harness detection
 *   finds Claude Code and every harness config root (HOME, USERPROFILE,
 *   APPDATA, XDG_CONFIG_HOME) points into the fixture — a harness found
 *   outside the fixture cannot be discovered
 * - PATH contains only fixture executables
 * - the fetch/fs/child-process stub preload
 */
export function stubbedExecution({
	clusterUp = false,
	failStep,
	capture,
	noHarness = false,
	progress = false,
	progressActivity,
	holdModelerInstall = false,
}: {
	clusterUp?: boolean;
	/** Step id whose child process exits 1 (e.g. "start-cluster"). */
	failStep?: string;
	/** File the process-instance request body is captured into. */
	capture?: string;
	/** Do not create a fixture AI harness, so setup's detector finds none. */
	noHarness?: boolean;
	/** Makes the fake cluster child emit versioned setup download events. */
	progress?: boolean;
	/** Holds the cluster activity open to exercise setup's progress heartbeat. */
	progressActivity?: "success" | "failure";
	/** Keeps the following Modeler step open after a failed cluster activity. */
	holdModelerInstall?: boolean;
} = {}): {
	cwd: string;
	home: string;
	c8runCache: string;
	options: {
		cwd: string;
		nodeArgs: string[];
		env: Record<string, string>;
	};
	cleanup: () => void;
} {
	const cwd = mkdtempSync(join(tmpdir(), "c8ctl-setup-run-"));
	const bin = join(cwd, "bin");
	const home = join(cwd, "home");
	const c8runCache = join(cwd, "c8run-cache");
	if (!noHarness) mkdirSync(join(home, ".claude"), { recursive: true });
	mkdirSync(bin);
	const fakeModeler = join(bin, "camunda-modeler");
	writeFileSync(fakeModeler, "#!/bin/sh\n");
	chmodSync(fakeModeler, 0o755);
	return {
		cwd,
		home,
		c8runCache,
		options: {
			cwd,
			nodeArgs: ["--import", SETUP_STUB],
			env: {
				C8CTL_OUTPUT_MODE: "text",
				PATH: bin,
				HOME: home,
				USERPROFILE: home,
				APPDATA: join(home, "AppData", "Roaming"),
				XDG_CONFIG_HOME: join(home, ".config"),
				// Pin the c8run cache into the fixture, or the removal
				// inventory would scan (and the faked children would delete)
				// a developer's real Camunda 8 Run installation.
				C8RUN_CACHE_DIR: c8runCache,
				// These take precedence over HOME in the MCP helper — pin them
				// into the fixture as well, or a developer who exports them
				// would have their real harness config rewritten by the test.
				CLAUDE_CONFIG_DIR: join(home, ".claude"),
				COPILOT_HOME: join(home, ".copilot"),
				C8CTL_SETUP_STUB_LIFECYCLE_LOCK_ROOT: join(
					cwd,
					"modeler-lifecycle.lock",
				),
				...(clusterUp ? { C8CTL_SETUP_STUB_CLUSTER: "up" } : {}),
				...(failStep ? { C8CTL_SETUP_STUB_FAIL: failStep } : {}),
				...(capture ? { C8CTL_SETUP_STUB_CAPTURE: capture } : {}),
				...(progress ? { C8CTL_SETUP_STUB_PROGRESS: "1" } : {}),
				...(progressActivity
					? { C8CTL_SETUP_STUB_PROGRESS_ACTIVITY: progressActivity }
					: {}),
				...(holdModelerInstall
					? { C8CTL_SETUP_STUB_HOLD_MODELER_INSTALL: "1" }
					: {}),
			},
		},
		cleanup: () => rmSync(cwd, { recursive: true, force: true }),
	};
}

/**
 * Plant a fake Camunda 8 Run install the removal inventory detects: the
 * binary the install check looks for plus runtime data next to it
 * (camunda-data and the camunda-zeebe journal), mirroring the real layout
 * the cluster plugin's purge deletes.
 */
export function plantC8RunInstall(cache: string, ...versions: string[]): void {
	const binary = process.platform === "win32" ? "c8run.exe" : "c8run";
	for (const version of versions) {
		const installDir = join(cache, `c8run-${version}`);
		mkdirSync(join(installDir, "camunda-data"), { recursive: true });
		writeFileSync(join(installDir, binary), "");
		writeFileSync(join(installDir, "camunda-data", "state.json"), "{}");
		mkdirSync(join(installDir, `camunda-zeebe-${version}`, "data"), {
			recursive: true,
		});
		writeFileSync(
			join(installDir, `camunda-zeebe-${version}`, "data", "raft.json"),
			"{}",
		);
	}
}

/**
 * Spawn `c8ctl` with both streams sharing one file descriptor so their
 * write order is preserved in the captured output.
 */
export function runWithOrderedOutput(
	options: { cwd: string; nodeArgs: string[]; env: Record<string, string> },
	...args: string[]
): Promise<{ status: number | null; output: string }> {
	const forwardedDataDir = process.env.C8CTL_DATA_DIR;
	return new Promise((resolveRun, rejectRun) => {
		const tempDir = mkdtempSync(join(tmpdir(), "c8ctl-setup-test-"));
		const outputPath = join(tempDir, "ordered-output.txt");
		let outputFd: number;
		try {
			outputFd = openSync(outputPath, "w");
		} catch (error) {
			rmSync(tempDir, { recursive: true, force: true });
			rejectRun(error);
			return;
		}
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(
				process.execPath,
				["--experimental-strip-types", ...options.nodeArgs, CLI, ...args],
				{
					stdio: ["ignore", outputFd, outputFd],
					cwd: options.cwd,
					env: {
						PATH: process.env.PATH,
						HOME: "/tmp/c8ctl-test-nonexistent-home",
						C8CTL_DATA_DIR: forwardedDataDir ?? tempDir,
						...options.env,
					},
				},
			);
		} catch (error) {
			try {
				closeSync(outputFd);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
			rejectRun(error);
			return;
		}
		let spawnError: Error | undefined;
		// Safety net only: a stuck child must not hang the test runner.
		const timer = setTimeout(() => child.kill("SIGKILL"), DEFAULT_CLI_TIMEOUT);
		child.once("error", (error) => {
			spawnError = error;
		});
		child.once("close", (status) => {
			clearTimeout(timer);
			try {
				closeSync(outputFd);
				const output = readFileSync(outputPath, "utf-8");
				if (spawnError) {
					rejectRun(spawnError);
				} else {
					resolveRun({ status, output });
				}
			} catch (error) {
				rejectRun(error);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
	});
}

/** Every step title followed by its status tag. */
export function stepLine(
	out: string,
	title: string,
	tag: "SUCCESS" | "REUSED" | "WARNING" | "ERROR" | "SKIPPED",
): void {
	assert.match(
		out,
		new RegExp(
			`${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\.+ \\[${tag}\\]`,
		),
		`expected "${title} … [${tag}]" in:\n${out}`,
	);
}
