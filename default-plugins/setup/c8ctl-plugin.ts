/**
 * `c8ctl setup` — guided first-run setup for local Camunda 8 development.
 *
 * Prints the welcome banner, asks what to set up, then runs every selected
 * step.
 * While a step runs on a terminal, a braille spinner ticks on its open
 * title line so long steps don't look frozen (piped and --quiet output
 * stays static). Each step ends in a `[SUCCESS]`, `[REUSED]`, `[WARNING]`,
 * `[ERROR]` or `[SKIPPED]` line in an aligned column. Skips include their
 * reason and follow-up command; warnings are non-fatal, and a failed step
 * prints its error and retry command while unrelated steps still run.
 *
 * The browser opens once: c8run itself opens it when the cluster
 * reports healthy, exactly as on a plain `c8ctl cluster start`.
 *
 * Execution needs a go-ahead: an interactive selection or `--yes`. A
 * piped run without `--yes` and JSON mode print the plan payload only,
 * so a script never installs software by accident.
 *
 * Streams: the banner, prompts and progress are UI chrome on stderr; the
 * step report and the JSON payload are the command's answer on stdout.
 *
 * Exit codes: 0 when selected steps succeeded, were skipped, or completed
 * with warnings, or when nothing was installed for lack of a go-ahead
 * (the wizard was cancelled with Escape — Ctrl+C ends it by signal, 130
 * on POSIX shells — a piped, --quiet or JSON-mode run had no --yes, or
 * --json / --dry-run printed the plan only). A re-run reuses finished work
 * where possible; it repeats the blueprint deploy and start by design,
 * leaves correct MCP entries untouched, updates out-of-date skills, and
 * installs missing skills.
 * 1 when arguments failed validation or any step failed — the
 * remaining eligible steps still ran, dependents of a failed step (and
 * the deploy finale after any failure) were skipped, and re-running
 * picks up where the failure left off.
 */

import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ProcessDefinitionId,
	type ProcessInstanceKey,
	TenantId,
} from "@camunda8/orchestration-cluster-api";
import {
	DEFAULT_PROFILE,
	isRecord,
	renderCommandFailure,
} from "../../src/core/index.ts";
import type {
	PluginCommands,
	PluginCtx,
	PluginMetadata,
} from "../../src/framework/plugins/plugin-loader.ts";
import { detectMcpHarnesses } from "../../src/utils/command-local/mcp-install-helpers.ts";
import { extractProcessId } from "../../src/utils/command-local/process-instance-helpers.ts";
import {
	CAMUNDA_SKILLS_REPOSITORY,
	detectInstalledHarnesses,
	executableIsOnPath,
} from "../../src/utils/command-local/skills-install-helpers.ts";
import {
	parseSetupProgressLine,
	type SetupProgressEvent,
} from "../shared/setup-progress.js";
import {
	removeSetupBlueprint,
	SETUP_BLUEPRINTS,
	scaffoldSetupBlueprint,
} from "./blueprint-scaffold.ts";
import {
	c8runCacheDir,
	checkLocalClusterHealth,
	installedCamunda8RunVersions,
	LOCAL_CLUSTER_HEALTH_URL,
} from "./detectors.ts";
import {
	createLineForwarder,
	defaultSelection,
	enforceComponentDependencies,
	formatSetupProgressEvent,
	formatStepResult,
	formatStepStatusSuffix,
	isClusterProgressLine,
	renderNextSteps,
	renderSetupMachineInventory,
	renderWelcomeBanner,
	SETUP_COMPONENTS,
	SETUP_STEPS,
	type SetupComponentId,
	type SetupMachineInventory,
	type SetupStepId,
	type SetupStepStatus,
	type StepSpinner,
	setupPlanPayload,
	startStepSpinner,
} from "./helpers.ts";
import { checkPrerequisites, MANUAL_SETUP_LINKS } from "./prerequisites.ts";
import {
	inspectSetupRemovalInventory,
	type SetupModelerRemoval,
	type SetupRemovalInventory,
} from "./removal.ts";

if (!globalThis.c8ctl) throw new Error("c8ctl runtime not initialised");
const c8ctl = globalThis.c8ctl;

/** Flags the setup handler reads, as declared in the plugin's flag table. */
interface SetupFlags {
	readonly modeler?: boolean;
	readonly "no-modeler"?: boolean;
	readonly "docs-mcp"?: boolean;
	readonly remove?: boolean;
}

/**
 * The tenant of a fresh local C8Run cluster. Pinned explicitly: tenant
 * resolution otherwise prefers the session tenant and
 * CAMUNDA_DEFAULT_TENANT_ID, which could name a remote tenant the local
 * cluster does not know.
 */
const LOCAL_TENANT_ID = "<default>";
const SETUP_BLUEPRINT = SETUP_BLUEPRINTS[0];

/** State one step hands to a later one. */
interface SetupRun {
	blueprintDir?: string;
	/** Set when the cluster step succeeded — drives the final Operate hint. */
	clusterStarted?: boolean;
	/** Set when the deploy step started the blueprint's process instance. */
	processInstanceKey?: ProcessInstanceKey;
}

interface SetupExecution {
	readonly signal: AbortSignal;
	readonly installInterruptHandler: () => () => void;
	interrupted: boolean;
	activeStep?: SetupStepId;
}

class SetupInterruptedError extends Error {
	constructor() {
		super("Setup was interrupted by Ctrl+C.");
		this.name = "SetupInterruptedError";
	}
}

/**
 * Explicit flags override the checkbox selection: --no-modeler wins.
 * Dependencies are then re-enforced, so a flag cannot resurrect a
 * component whose requirement is deselected.
 */
function applyComponentFlags(
	selected: ReadonlySet<SetupComponentId>,
	flags: SetupFlags,
): Set<SetupComponentId> {
	const next = new Set(selected);
	if (flags["no-modeler"]) next.delete("modeler");
	else if (flags.modeler) next.add("modeler");
	if (flags["docs-mcp"]) next.add("docs-mcp");
	return enforceComponentDependencies(next);
}

/**
 * The Rocket Launch blueprint is the example setup always installs.
 */
function effectiveBlueprint(
	selected: ReadonlySet<SetupComponentId>,
): string | undefined {
	if (!selected.has("blueprint")) return undefined;
	return SETUP_BLUEPRINT.id;
}

// ── Step executors ─────────────────────────────────────────────────

type StepOutcome =
	| { readonly status: "success" }
	| {
			readonly status: "reused";
			readonly reason: string;
			readonly warning?: string;
			readonly nextSteps?: readonly string[];
	  }
	| {
			readonly status: "skipped";
			readonly reason: string;
			readonly nextSteps: readonly string[];
	  }
	| {
			readonly status: "warning";
			readonly reason: string;
			readonly nextSteps?: readonly string[];
	  }
	| {
			readonly status: "error";
			readonly reason: string;
			readonly nextSteps: readonly string[];
	  };

type SetupProgressHandler = (event: SetupProgressEvent) => void;

type StepExecutorResult = Exclude<StepOutcome, { status: "error" }>;
type StepExecutor = (
	ctx: PluginCtx,
	run: SetupRun,
	execution: SetupExecution,
	onProgress?: SetupProgressHandler,
) => Promise<StepExecutorResult> | StepExecutorResult;

async function runPrerequisites(ctx: PluginCtx): Promise<StepExecutorResult> {
	const results = await checkPrerequisites();
	for (const result of results) {
		ctx.logger.info(
			`  ${result.ok ? "✓" : "✗"} ${result.title}: ${result.detail}`,
		);
	}
	const failed = results.filter((result) => !result.ok);
	if (failed.length > 0) {
		throw new Error(
			[
				...failed.map(
					(result) =>
						`${result.title}: ${result.detail}${result.hint ? ` ${result.hint}` : ""}`,
				),
				"To set up Camunda by hand instead:",
				...MANUAL_SETUP_LINKS.map((link) => `${link.label}: ${link.url}`),
			].join("\n"),
		);
	}
	return { status: "success" };
}

/**
 * The CLI's own entry point, for self-invoking c8ctl commands. The plugin
 * sits at default-plugins/setup/ in development (entry: src/index.ts) and
 * at dist/default-plugins/setup/ once bundled (entry: dist/index.js) —
 * take the first candidate that exists.
 */
const CLI_ENTRY = (() => {
	const dir = realpathSync(fileURLToPath(new URL(".", import.meta.url)));
	const candidates = [
		resolve(dir, "..", "..", "index.js"),
		resolve(dir, "..", "..", "src", "index.ts"),
	];
	return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
})();

/**
 * Run a c8ctl command as a child process and map its exit code onto a
 * step result. Setup orchestrates the commands that own a capability —
 * the cluster plugin, the modeler installer — instead of importing their
 * internals, so a child failure surfaces as that command's own output
 * followed by a step error.
 *
 * The child's stdout is streamed through a line filter (`skipStdoutLine`
 * drops noise like the c8run download progress, `//> 42% …`) and feeds
 * the step's output buffer (via ctx.logger) — it surfaces only when the
 * step fails, except lines `promoteStdoutLine` marks essential. stderr
 * buffers the same way by default, so a step's failure diagnostics print
 * after its closed title line; `stderrPassthrough` opts into immediate
 * printing for the cluster children, whose warnings are actionable while
 * the cluster keeps starting, and `promoteStderrLine` does the same for
 * individual actionable lines. The child is pinned to text mode so its
 * lines stay plain and filterable no matter the session's output mode.
 */
function spawnC8ctl(
	ctx: PluginCtx,
	argv: string[],
	{
		skipStdoutLine,
		promoteStdoutLine,
		promoteStderrLine,
		stderrPassthrough = false,
		extraEnv,
		signal,
		onProgress,
	}: {
		skipStdoutLine?: (line: string) => boolean;
		promoteStdoutLine?: (line: string) => boolean;
		promoteStderrLine?: (line: string) => boolean;
		stderrPassthrough?: boolean;
		extraEnv?: Record<string, string>;
		signal?: AbortSignal;
		onProgress?: SetupProgressHandler;
	} = {},
): Promise<void> {
	const label = `c8ctl ${argv.join(" ")}`;
	return new Promise((resolvePromise, rejectPromise) => {
		// process.execArgv carries the parent's `--experimental-strip-types`
		// and any `--import` preloads into the child, so a test preload (the
		// offline setup stub) governs the child's fetch/fs/child-process
		// seams the same way it governs this process. In production
		// execArgv is empty and the child runs plain.
		const child = spawn(
			process.execPath,
			[...process.execArgv, CLI_ENTRY, ...argv],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					C8CTL_OUTPUT_MODE: "text",
					...extraEnv,
					C8CTL_SETUP_PROGRESS: onProgress ? "1" : "0",
				},
			},
		);
		const interruptChild = () => {
			child.kill("SIGINT");
		};
		signal?.addEventListener("abort", interruptChild, { once: true });
		if (signal?.aborted) interruptChild();
		const removeAbortListener = () =>
			signal?.removeEventListener("abort", interruptChild);
		const out = createLineForwarder({
			write: (line) =>
				ctx.logger.info(line, {
					stream: "stdout",
					essential: promoteStdoutLine?.(line) === true,
				}),
			skip: skipStdoutLine ?? (() => false),
		});
		const err = createLineForwarder({
			write: (line) => {
				const event = parseSetupProgressLine(line);
				if (event && onProgress) {
					onProgress(event);
					return;
				}
				ctx.logger.info(line, {
					stream: "stderr",
					essential: stderrPassthrough || promoteStderrLine?.(line) === true,
				});
			},
			skip: () => false,
		});
		child.stdout?.setEncoding("utf-8");
		child.stderr?.setEncoding("utf-8");
		child.stdout?.on("data", (chunk: string) => out.push(chunk));
		child.stderr?.on("data", (chunk: string) => err.push(chunk));
		child.on("error", (error) => {
			rejectPromise(
				signal?.aborted
					? new SetupInterruptedError()
					: new Error(`Could not run ${label}: ${error.message}`),
			);
		});
		child.on("close", (code, childSignal) => {
			removeAbortListener();
			out.flush();
			err.flush();
			if (signal?.aborted || childSignal === "SIGINT") {
				rejectPromise(new SetupInterruptedError());
				return;
			}
			if (code === 0) {
				resolvePromise();
			} else {
				rejectPromise(new Error(`${label} failed (exit code ${code}).`));
			}
		});
	});
}

function spawnClusterStart(
	ctx: PluginCtx,
	execution: SetupExecution,
	onProgress?: SetupProgressHandler,
): Promise<void> {
	return spawnC8ctl(ctx, ["cluster", "start"], {
		skipStdoutLine: isClusterProgressLine,
		stderrPassthrough: true,
		signal: execution.signal,
		...(onProgress
			? {
					extraEnv: { C8CTL_SETUP_PROGRESS: "1" },
					onProgress,
				}
			: {}),
	});
}

function spawnClusterStop(ctx: PluginCtx): Promise<void> {
	// Plain stop: signals the cluster and returns. Used when no version can
	// be attributed to the running cluster (its install dir is gone) — the
	// owner reaps it via the durable PID record, and there is no versioned
	// runtime data left to purge.
	// Removal reports every child line, matching the previous dedicated
	// spawner whose forwarders marked all lines essential.
	return spawnC8ctl(ctx, ["cluster", "stop"], {
		promoteStdoutLine: () => true,
		stderrPassthrough: true,
	});
}

function spawnClusterStopPurge(ctx: PluginCtx): Promise<void> {
	// stop --purge: the cluster plugin waits for the signalled processes to
	// exit before purging the stopped version's runtime data — a plain stop
	// returns right after signalling, so a purge/delete right behind it
	// would be refused for a cluster that is still shutting down. When
	// nothing is running, the child warns and exits 0.
	return spawnC8ctl(ctx, ["cluster", "stop", "--purge"], {
		promoteStdoutLine: () => true,
		stderrPassthrough: true,
	});
}

/**
 * Run a c8ctl command as a silent child and parse its JSON stdout. Used
 * for read-only probes (`modeler uninstall --dry-run`) where spawnC8ctl's
 * line forwarding would leak the payload into the removal output. As in
 * spawnC8ctl, process.execArgv carries test preloads into the child.
 */
function captureC8ctlJson(
	argv: string[],
	{ signal }: { signal?: AbortSignal } = {},
): Promise<unknown> {
	const label = `c8ctl ${argv.join(" ")}`;
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			process.execPath,
			[...process.execArgv, CLI_ENTRY, ...argv],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, C8CTL_OUTPUT_MODE: "json" },
			},
		);
		const interruptChild = () => {
			child.kill("SIGINT");
		};
		signal?.addEventListener("abort", interruptChild, { once: true });
		if (signal?.aborted) interruptChild();
		const removeAbortListener = () =>
			signal?.removeEventListener("abort", interruptChild);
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
		child.on("error", (error) => {
			rejectPromise(
				signal?.aborted
					? new SetupInterruptedError()
					: new Error(`Could not run ${label}: ${error.message}`),
			);
		});
		child.on("close", (code, childSignal) => {
			removeAbortListener();
			if (signal?.aborted || childSignal === "SIGINT") {
				rejectPromise(new SetupInterruptedError());
				return;
			}
			if (code !== 0) {
				const detail = stderr.trim();
				rejectPromise(
					new Error(
						`${label} failed (exit code ${code}).${detail ? ` ${detail}` : ""}`,
					),
				);
				return;
			}
			try {
				resolvePromise(JSON.parse(stdout));
			} catch {
				rejectPromise(
					new Error(`${label} did not print a JSON payload: ${stdout.trim()}`),
				);
			}
		});
	});
}

async function detectModelerInstallation(
	signal: AbortSignal,
): Promise<SetupMachineInventory["modeler"]> {
	try {
		const payload: unknown = await captureC8ctlJson(
			["modeler", "install", "--dry-run"],
			{ signal },
		);
		if (!isRecord(payload)) {
			throw new Error(
				"modeler install --dry-run returned an invalid response: expected a JSON object.",
			);
		}
		const message =
			typeof payload.message === "string" && payload.message.length > 0
				? payload.message
				: "the installer did not report an installation location";
		if (/already installed/i.test(message)) {
			return { status: "installed", detail: message };
		}
		// A fresh-install preview is the installer's own dry-run payload and
		// carries no `wouldChange`; that field appears only on the normalized
		// "nothing to do" results (false) and the mutation previews (true).
		if (
			payload.wouldChange === true ||
			message.startsWith("Dry run: would install")
		) {
			return { status: "not-installed", detail: message };
		}
		if (payload.wouldChange === false) {
			return {
				status: "unknown",
				detail: `the installer reported no change: ${message}`,
			};
		}
		throw new Error(
			'modeler install --dry-run returned an invalid response: expected a boolean "wouldChange" field or a "would install" preview.',
		);
	} catch (error) {
		if (signal.aborted || error instanceof SetupInterruptedError) {
			throw new SetupInterruptedError();
		}
		return {
			status: "unknown",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Probe the modeler plugin's own dry run: it decides whether a managed
 * Modeler installation exists and describes the removal in its own words,
 * so setup never duplicates platform-specific detection. A false
 * `wouldChange` value means there is nothing to remove.
 */
async function detectModelerRemoval(): Promise<
	SetupModelerRemoval | undefined
> {
	const payload: unknown = await captureC8ctlJson([
		"modeler",
		"uninstall",
		"--dry-run",
	]);
	if (!isRecord(payload) || typeof payload.wouldChange !== "boolean") {
		throw new Error(
			'modeler uninstall --dry-run returned an invalid response: expected a boolean "wouldChange" field.',
		);
	}
	if (!payload.wouldChange) return undefined;
	const removalTarget = payload.removalTarget;
	if (
		!isRecord(removalTarget) ||
		typeof removalTarget.method !== "string" ||
		removalTarget.method.length === 0 ||
		typeof removalTarget.path !== "string" ||
		removalTarget.path.length === 0
	) {
		throw new Error(
			'modeler uninstall --dry-run returned an invalid response: expected a "removalTarget" object with nonempty "method" and "path".',
		);
	}
	return {
		message:
			typeof payload.message === "string"
				? payload.message
				: "remove Camunda Desktop Modeler",
		target: {
			method: removalTarget.method,
			path: removalTarget.path,
		},
	};
}

/** c8run's launcher exits before the services report healthy — poll for it. */
const CLUSTER_HEALTH_TIMEOUT_MS = 120_000;
const CLUSTER_HEALTH_POLL_MS = 2_000;

interface RunningClusterProbe {
	readonly status: string;
	readonly running: boolean;
	readonly healthy: boolean;
	/** The running version when the owner can attribute one. */
	readonly version?: string;
	readonly recovery?: string;
}

function parseClusterStatus(payload: unknown): RunningClusterProbe | undefined {
	if (!isRecord(payload) || typeof payload.status !== "string") {
		return undefined;
	}
	return {
		status: payload.status,
		running: payload.status !== "stopped",
		healthy:
			isRecord(payload.urls) &&
			payload.urls.health === LOCAL_CLUSTER_HEALTH_URL,
		version:
			typeof payload.version === "string" && payload.version.length > 0
				? payload.version
				: undefined,
		recovery:
			typeof payload.recovery === "string" && payload.recovery.length > 0
				? payload.recovery
				: undefined,
	};
}

/**
 * The local cluster's status in the owning plugin's own words. Returns
 * undefined when the probe itself fails — callers then fail safe: no stop,
 * and a purge of a genuinely running version is refused by the owner.
 */
async function probeRunningCluster(
	signal?: AbortSignal,
): Promise<RunningClusterProbe | undefined> {
	try {
		return parseClusterStatus(
			await captureC8ctlJson(["cluster", "status", "--json"], { signal }),
		);
	} catch (error) {
		if (signal?.aborted || error instanceof SetupInterruptedError) {
			throw new SetupInterruptedError();
		}
		return undefined;
	}
}

/** The inventory's throwing variant of the same status probe. */
async function detectClusterRunning(
	signal?: AbortSignal,
): Promise<RunningClusterProbe> {
	const probe = parseClusterStatus(
		await captureC8ctlJson(["cluster", "status", "--json"], { signal }),
	);
	if (!probe) {
		throw new Error(
			'cluster status --json returned an invalid response: expected a string "status" field.',
		);
	}
	return probe;
}

async function detectSetupCluster(
	signal: AbortSignal,
): Promise<SetupMachineInventory["cluster"]> {
	try {
		const probe = await detectClusterRunning(signal);
		return {
			status:
				probe.status === "running"
					? "running"
					: probe.status === "stopped"
						? "stopped"
						: probe.status === "running (untracked)"
							? "untracked"
							: probe.status === "running after failed startup"
								? "failed-startup"
								: probe.status === "starting or unresponsive"
									? "starting"
									: "unknown",
			healthy: probe.healthy,
			...(probe.version === undefined ? {} : { version: probe.version }),
			...(probe.status === "running"
				? {}
				: { detail: probe.recovery ?? `c8ctl status: ${probe.status}` }),
		};
	} catch (error) {
		if (signal.aborted || error instanceof SetupInterruptedError) {
			throw new SetupInterruptedError();
		}
		const statusError = error instanceof Error ? error.message : String(error);
		const health = await checkLocalClusterHealth();
		if (health.healthy) {
			return {
				status: "running",
				healthy: true,
				detail: `cluster status could not identify its version (${statusError})`,
			};
		}
		return {
			status: "unknown",
			healthy: false,
			detail: `${statusError}; default health endpoint: ${health.detail}`,
		};
	}
}

async function detectSetupMachine(
	signal: AbortSignal,
): Promise<SetupMachineInventory> {
	let c8runVersions: string[] | null;
	let c8runError: string | undefined;
	try {
		c8runVersions = installedCamunda8RunVersions({
			cacheDir: c8runCacheDir(),
		});
	} catch (error) {
		c8runVersions = null;
		c8runError = error instanceof Error ? error.message : String(error);
	}
	const [cluster, modeler] = await Promise.all([
		detectSetupCluster(signal),
		detectModelerInstallation(signal),
	]);
	if (signal.aborted) throw new SetupInterruptedError();
	return {
		c8runVersions,
		...(c8runError === undefined ? {} : { c8runError }),
		cluster,
		modeler,
		codingHarnesses: detectInstalledHarnesses(),
		mcpClients: detectMcpHarnesses().map(({ id }) => id),
		githubCli: executableIsOnPath({
			name: "gh",
			env: process.env,
			platform: process.platform,
		}),
	};
}

async function runClusterStart(
	ctx: PluginCtx,
	run: SetupRun,
	execution: SetupExecution,
	onProgress?: SetupProgressHandler,
): Promise<StepExecutorResult> {
	if (execution.signal.aborted) throw new SetupInterruptedError();
	const initialHealth = await checkLocalClusterHealth();
	const cluster = await probeRunningCluster(execution.signal);
	if (initialHealth.healthy) {
		if (
			cluster &&
			(cluster.status === "running after failed startup" ||
				cluster.status === "running (untracked)" ||
				cluster.status === "starting or unresponsive")
		) {
			throw new Error(
				cluster.recovery ??
					`c8ctl reports "${cluster.status}". Run c8ctl cluster status, then c8ctl cluster stop before retrying setup.`,
			);
		}
		run.clusterStarted = true;
		const version = cluster?.healthy ? cluster.version : undefined;
		return {
			status: "reused",
			reason: version
				? `Camunda 8 Run ${version} is already healthy on the default local endpoint.`
				: "A Camunda 8 cluster is already healthy on the default local endpoint; its version could not be identified.",
		};
	}
	if (!cluster) {
		throw new Error(
			"Could not verify whether a local cluster is already running. Setup did not start another cluster; inspect it with c8ctl cluster status, then retry c8ctl setup.",
		);
	}
	if (cluster.status !== "stopped") {
		throw new Error(
			cluster.recovery ??
				`c8ctl reports "${cluster.status}", but the default local health endpoint is not healthy. Inspect the cluster with c8ctl cluster status and run c8ctl cluster stop before retrying setup.`,
		);
	}

	await spawnClusterStart(ctx, execution, onProgress);
	const deadline = Date.now() + CLUSTER_HEALTH_TIMEOUT_MS;
	for (;;) {
		if (execution.signal.aborted) throw new SetupInterruptedError();
		const health = await checkLocalClusterHealth();
		if (health.healthy) {
			run.clusterStarted = true;
			return { status: "success" };
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`The cluster did not become healthy within ${CLUSTER_HEALTH_TIMEOUT_MS / 1000}s (${health.detail}). Check: c8ctl cluster status`,
			);
		}
		ctx.logger.info("  Waiting for the cluster to become healthy…");
		await new Promise((resolveWait) =>
			setTimeout(resolveWait, CLUSTER_HEALTH_POLL_MS),
		);
	}
}

async function runModelerInstall(
	ctx: PluginCtx,
	_run: SetupRun,
	execution: SetupExecution,
	onProgress?: SetupProgressHandler,
): Promise<StepExecutorResult> {
	// The modeler plugin owns the installation; setup runs it as a child
	// process. Always quiet: the installer's progress chatter is noise next
	// to the step report — the step's status line is the signal. Failures
	// still surface with the child's diagnostics. An existing installation
	// is reported as reused; an outdated one also carries an update command.
	let updateAvailable = false;
	let alreadyInstalledMessage: string | undefined;
	await spawnC8ctl(ctx, ["modeler", "install", "--quiet"], {
		promoteStdoutLine: (line) => {
			if (/(?:already installed|is installed)/i.test(line)) {
				alreadyInstalledMessage = line;
				return true;
			}
			return false;
		},
		promoteStderrLine: (line) => {
			const actionable = line.includes("c8ctl modeler update");
			if (actionable) updateAvailable = true;
			return actionable;
		},
		signal: execution.signal,
		...(onProgress
			? {
					extraEnv: { C8CTL_SETUP_PROGRESS: "1" },
					onProgress,
				}
			: {}),
	});
	if (alreadyInstalledMessage) {
		return {
			status: "reused",
			reason: alreadyInstalledMessage,
			...(updateAvailable
				? {
						warning: "A newer Camunda Desktop Modeler version is available.",
						nextSteps: ["c8ctl modeler update"],
					}
				: {}),
		};
	}
	return updateAvailable
		? {
				status: "warning",
				reason: "A newer Camunda Desktop Modeler version is available.",
				nextSteps: ["c8ctl modeler update"],
			}
		: { status: "success" };
}

async function runBlueprintScaffold(
	ctx: PluginCtx,
	run: SetupRun,
	execution: SetupExecution,
): Promise<StepExecutorResult> {
	const scaffolded = await scaffoldSetupBlueprint({
		id: SETUP_BLUEPRINT.id,
		signal: execution.signal,
		// The completion line is the step's takeaway — fresh or reused —
		// so it survives the success collapse; progress chatter does not.
		onProgress: (event) =>
			ctx.logger.info(event.message, {
				essential: event.phase === "complete",
			}),
	});
	run.blueprintDir = scaffolded.directory;
	return { status: "success" };
}

async function runBlueprintDeploy(
	ctx: PluginCtx,
	run: SetupRun,
	execution: SetupExecution,
): Promise<StepExecutorResult> {
	const { logger } = ctx;
	const directory = run.blueprintDir;
	if (!directory) {
		throw new Error("The blueprint project was not created.");
	}
	const deployDir = directory;

	// The cluster was started moments ago; re-check so a cluster that
	// died in between gets a next action instead of a connection dump.
	const health = await checkLocalClusterHealth();
	if (!health.healthy) {
		throw new Error(
			[
				`Could not reach the local cluster (${health.detail}).`,
				"Start it with: c8ctl cluster start",
				// Pin the same local profile and default tenant as the healthy path.
				'Use tenant: c8ctl use tenant "<default>"',
				`Then deploy the project with: c8ctl deploy "${deployDir}" --profile local`,
			].join("\n"),
		);
	}

	// Both mutations target the cluster the health check just probed: the
	// built-in local profile and its default tenant. The deploy runs as a
	// `c8ctl deploy` child process — deploy-helpers is command-private, so
	// the plugin orchestrates the command that owns it. The child runs with
	// a throwaway data dir so a session's preselected tenant cannot
	// redirect the first-run deployment; --profile local likewise wins over
	// CAMUNDA_* env vars.
	const deployDataDir = mkdtempSync(join(tmpdir(), "c8ctl-setup-deploy-"));
	stageLocalProfile(deployDataDir);
	try {
		await spawnC8ctl(
			ctx,
			[
				"deploy",
				deployDir,
				"--profile",
				DEFAULT_PROFILE,
				"--quiet",
				...(ctx.verbose ? ["--verbose"] : []),
			],
			{
				extraEnv: {
					CAMUNDA_DEFAULT_TENANT_ID: LOCAL_TENANT_ID,
					C8CTL_DATA_DIR: deployDataDir,
				},
				signal: execution.signal,
			},
		);
	} finally {
		rmSync(deployDataDir, { recursive: true, force: true });
	}

	const processFile = join(directory, SETUP_BLUEPRINT.processFile);
	const processId = extractProcessId(readFileSync(processFile, "utf-8"));
	if (!processId) {
		throw new Error(
			`Could not find a process id in ${SETUP_BLUEPRINT.processFile}.`,
		);
	}
	logger.info(`Starting a ${SETUP_BLUEPRINT.name} process instance...`);
	const created = await c8ctl
		.createClient(DEFAULT_PROFILE)
		.createProcessInstance({
			processDefinitionId: ProcessDefinitionId.assumeExists(processId),
			tenantId: TenantId.assumeExists(LOCAL_TENANT_ID),
			...(SETUP_BLUEPRINT.startVariables !== undefined && {
				variables: SETUP_BLUEPRINT.startVariables,
			}),
		});
	logger.info(`Process instance created: ${created.processInstanceKey}`);
	run.processInstanceKey = created.processInstanceKey;
	return { status: "success" };
}

/**
 * Stage the saved `local` profile into the deploy child's isolated data
 * dir. A throwaway data dir would otherwise reduce the child to the
 * localhost/demo defaults while the in-process process start below uses
 * the saved profile — with a customized local profile (URL, credentials,
 * headers) deployment and process creation would target different
 * clusters. The tenant is pinned to `<default>` because tenant resolution
 * prefers a profile's defaultTenantId over the CAMUNDA_DEFAULT_TENANT_ID
 * env pin. Without a saved profile the child synthesizes the same
 * localhost default the in-process start would use.
 */
function stageLocalProfile(deployDataDir: string): void {
	const profilesPath = join(c8ctl.getUserDataDir(), "profiles.json");
	if (!existsSync(profilesPath)) return;
	const parsed: unknown = JSON.parse(readFileSync(profilesPath, "utf-8"));
	const profiles =
		isRecord(parsed) && Array.isArray(parsed.profiles) ? parsed.profiles : [];
	const local = profiles
		.filter(isRecord)
		.find((profile) => profile.name === DEFAULT_PROFILE);
	if (!local) return;
	// Credentials may live in this file — keep it owner-only.
	writeFileSync(
		join(deployDataDir, "profiles.json"),
		JSON.stringify({
			profiles: [{ ...local, defaultTenantId: LOCAL_TENANT_ID }],
		}),
		{ mode: 0o600 },
	);
}

async function runSkillsInstall(
	ctx: PluginCtx,
	_run: SetupRun,
	execution: SetupExecution,
): Promise<StepExecutorResult> {
	const harnesses = detectInstalledHarnesses();
	if (harnesses.length === 0) {
		return {
			status: "skipped",
			reason:
				"No supported AI coding harness detected. Install Claude Code or GitHub Copilot CLI first.",
			nextSteps: ["c8ctl skills install"],
		};
	}
	for (const harness of harnesses) {
		ctx.logger.info(
			`Checking Camunda skills (${CAMUNDA_SKILLS_REPOSITORY}) for ${harness}…`,
			{ essential: true },
		);
		// The skills plugin owns the install; one child per harness keeps
		// per-harness failure granularity.
		await spawnC8ctl(ctx, ["skills", "install", "--harness", harness], {
			promoteStderrLine: (line) => line.includes("that another tool installed"),
			signal: execution.signal,
		});
	}
	return { status: "success" };
}

/**
 * The `mcp install` command (mcp plugin) owns MCP configuration; setup runs it as
 * a child process pinned to the local profile (the docs server needs no
 * profile). The child's "MCP configuration: …" lines are the step's
 * takeaway, so they are promoted to essential output while its remaining
 * chatter stays buffered.
 */
function runMcpInstall(docs: boolean): StepExecutor {
	return async (ctx, _run, execution) => {
		// Pre-flight with the same detection rules the installer uses, so
		// a machine without a known harness soft-skips instead of failing
		// the step on the child's "no harness" error.
		if (detectMcpHarnesses().length === 0) {
			return {
				status: "skipped",
				reason: "No supported MCP client detected.",
				nextSteps: [
					docs
						? "c8ctl mcp install --docs"
						: "c8ctl mcp install --profile local",
				],
			};
		}
		await spawnC8ctl(
			ctx,
			docs
				? ["mcp", "install", "--docs"]
				: ["mcp", "install", "--profile", DEFAULT_PROFILE],
			{
				promoteStdoutLine: (line) => line.startsWith("MCP configuration: "),
				signal: execution.signal,
			},
		);
		if (docs) {
			ctx.logger.info(
				"The docs server asks you to sign in in a browser on first use.",
				{
					essential: true,
				},
			);
		}
		return { status: "success" };
	};
}

const STEP_EXECUTORS: Record<SetupStepId, StepExecutor> = {
	prerequisites: runPrerequisites,
	"start-cluster": runClusterStart,
	"install-modeler": runModelerInstall,
	"scaffold-blueprint": runBlueprintScaffold,
	"deploy-blueprint": runBlueprintDeploy,
	"install-skills": runSkillsInstall,
	"cluster-mcp": runMcpInstall(false),
	"docs-mcp": runMcpInstall(true),
};

// ── The step runner ────────────────────────────────────────────────

/** A step's non-essential progress output, held back until it fails. */
interface BufferedLine {
	readonly message: string;
	readonly stream?: "stdout" | "stderr" | undefined;
}

/**
 * A ctx whose logger buffers non-essential info output: on success the
 * buffer is dropped and the step collapses to its status line; on
 * failure the buffer is flushed above the error. Essential lines and
 * direct warnings and errors pass through wrapped in `aroundPassthrough`,
 * so the step's title line closes before they print and — except for
 * errors, which precede a failing step's diagnostics — reopens after.
 * Warning-prefixed child stderr is tracked even when it stays buffered.
 */
function withBufferedOutput(
	ctx: PluginCtx,
	buffer: BufferedLine[],
	warningMessages: string[],
	aroundPassthrough: (emit: () => void, options?: { resume: boolean }) => void,
): PluginCtx {
	const { logger } = ctx;
	const bufferedLogger = Object.create(logger, {
		info: {
			value: (
				message: string,
				options?: { stream?: "stdout" | "stderr"; essential?: boolean },
			) => {
				const warningPrefix = "⚠ ";
				if (options?.stream === "stderr" && message.startsWith(warningPrefix)) {
					warningMessages.push(message.slice(warningPrefix.length));
				}
				if (options?.essential) {
					aroundPassthrough(() => logger.info(message, options));
				} else {
					buffer.push({ message, stream: options?.stream });
				}
			},
		},
		warn: {
			value: (message: string) => {
				warningMessages.push(message);
				aroundPassthrough(() => logger.warn(message));
			},
		},
		error: {
			value: (message: string, error?: Error) => {
				// A step that logs an error is failing, and its diagnostics
				// may follow outside the wrapped logger (deploy-helpers
				// writes them straight to stderr) — close the title for
				// good instead of stranding a reopened frame among them.
				aroundPassthrough(() => logger.error(message, error), {
					resume: false,
				});
			},
		},
		success: {
			value: (message: string, key?: string | number) => {
				aroundPassthrough(() => logger.success(message, key));
			},
		},
	});
	// Prototype-chain override, not a spread: spreading PluginCtx would
	// evaluate its lazy `client` getter and resolve credentials for a step
	// that may never talk to a cluster.
	return Object.create(ctx, { logger: { value: bufferedLogger } });
}

interface StepReport {
	readonly id: SetupStepId;
	readonly outcome: StepOutcome;
}

function commandsForStep(stepId: SetupStepId): readonly string[] {
	switch (stepId) {
		case "prerequisites":
			return ["c8ctl setup --yes"];
		case "start-cluster":
			return ["c8ctl cluster start"];
		case "install-modeler":
			return ["c8ctl modeler install"];
		case "scaffold-blueprint":
		case "deploy-blueprint":
			return ["c8ctl setup --yes"];
		case "install-skills":
			return ["c8ctl skills install"];
		case "cluster-mcp":
			return ["c8ctl mcp install --profile local"];
		case "docs-mcp":
			return ["c8ctl mcp install --docs"];
	}
}

function reportSetupInterrupted(
	ctx: PluginCtx,
	execution: SetupExecution,
): void {
	const activeStep = execution.activeStep;
	const activeTitle = activeStep
		? (SETUP_STEPS.find((step) => step.id === activeStep)?.title ?? activeStep)
		: undefined;
	const lines = activeStep
		? [
				`Setup was interrupted during ${activeTitle}.`,
				"Completed work is kept; re-run c8ctl setup to continue.",
				`Retry this step: ${commandsForStep(activeStep)[0]}`,
			]
		: [
				"Setup was interrupted before installation steps started.",
				"Run c8ctl setup again when ready.",
			];
	ctx.logger.info(
		`\n${renderNextSteps(lines, {
			color: process.stdout.isTTY === true,
			maxWidth: process.stdout.columns || undefined,
		})}`,
		{ essential: true },
	);
	process.exitCode = 130;
}

function skippedForSelection(
	stepId: SetupStepId,
	selected: ReadonlySet<SetupComponentId>,
): Extract<StepOutcome, { status: "skipped" }> {
	const componentId = SETUP_STEPS.find((step) => step.id === stepId)?.component;
	const component =
		componentId === null || componentId === undefined
			? undefined
			: SETUP_COMPONENTS.find((candidate) => candidate.id === componentId);
	const requirement = component?.requires?.find(
		(candidate) => !selected.has(candidate.id),
	);
	const prerequisiteStep = requirement
		? SETUP_STEPS.find((step) => step.component === requirement.id)
		: undefined;
	const requirementName = requirement?.reason.replace(/^requires /, "");
	return {
		status: "skipped",
		reason: requirement
			? `This step requires ${requirementName}, but that component was not selected.`
			: "Not selected.",
		nextSteps: [
			...(prerequisiteStep ? commandsForStep(prerequisiteStep.id) : []),
			...commandsForStep(stepId),
		],
	};
}

/**
 * Run all steps in plan order and preserve each outcome for the final
 * summary. Steps that do not run still receive a reason and a command
 * that can complete the omitted work.
 */
async function executePlan(
	ctx: PluginCtx,
	selected: ReadonlySet<SetupComponentId>,
	{ color }: { color: boolean },
	execution: SetupExecution,
): Promise<{
	steps: readonly StepReport[];
	run: SetupRun;
	interrupted: boolean;
}> {
	const { logger } = ctx;
	const SETUP_PROGRESS_PLAIN_INTERVAL_MS = 10_000;
	const SETUP_PROGRESS_TTY_INTERVAL_MS = 1_000;
	const progressOutputEnabled = logger.mode === "text" && !ctx.quiet;
	const renderProgressInPlace =
		progressOutputEnabled &&
		!ctx.yes &&
		process.stdout.isTTY === true &&
		process.env.TERM !== "dumb";
	const run: SetupRun = {};
	const completed = new Set<SetupStepId>();
	const steps: StepReport[] = [];
	let failures = 0;
	const width = Math.max(...SETUP_STEPS.map((step) => step.title.length));

	const reportSkipped = (
		step: (typeof SETUP_STEPS)[number],
		outcome: Extract<StepOutcome, { status: "skipped" }>,
	) => {
		steps.push({ id: step.id, outcome });
		logger.info(
			formatStepResult(step.title, outcome.status, width, { color }),
			{
				essential: true,
			},
		);
		logger.info(`    Reason: ${outcome.reason}`, { essential: true });
		for (const nextStep of outcome.nextSteps) {
			logger.info(`    Next: ${nextStep}`, { essential: true });
		}
	};

	for (const step of SETUP_STEPS) {
		if (execution.signal.aborted || execution.interrupted) {
			execution.interrupted = true;
			return { steps, run, interrupted: true };
		}
		if (step.component !== null && !selected.has(step.component)) {
			reportSkipped(step, skippedForSelection(step.id, selected));
			continue;
		}

		const unmet = (step.dependsOn ?? []).filter((dep) => !completed.has(dep));
		// A clean-run step (the deploy finale) also waits for every earlier
		// step to have succeeded — no first process on a broken setup.
		const needsCleanRun = step.requiresCleanRun === true && failures > 0;
		if (unmet.length > 0 || needsCleanRun) {
			const names = unmet
				.map(
					(dep) =>
						SETUP_STEPS.find((candidate) => candidate.id === dep)?.title ?? dep,
				)
				.join(", ");
			const outcome: Extract<StepOutcome, { status: "skipped" }> = {
				status: "skipped",
				reason:
					unmet.length > 0
						? `needs: ${names}`
						: "needs: all previous steps to succeed",
				nextSteps:
					step.id === "cluster-mcp"
						? ["c8ctl cluster start", "c8ctl mcp install --profile local"]
						: commandsForStep(step.id),
			};
			reportSkipped(step, outcome);
			continue;
		}

		execution.activeStep = step.id;

		// The title line stays open: the status tag completes it. Essential
		// step output closes it first, so it never garbles mid-line — and
		// on a terminal the line reopens below the printed output with a
		// fresh spinner, so a chatty long step (the skills install prints
		// one line per harness, then downloads) keeps its activity
		// indicator. Piped and --quiet runs keep the plain, static line.
		let titleOpen = false;
		let spinner: StepSpinner | null = null;
		let stepActive = true;
		let activeProgress: SetupProgressEvent | null = null;
		let progressStartedAt = 0;
		let lastPlainProgressAt = 0;
		let progressLineOpen = false;
		let progressTimer: ReturnType<typeof setInterval> | undefined;
		// Animate only when the spinning line fits the terminal: a wrapped
		// line would redraw on its continuation row, adding rows instead
		// of spinning in place.
		const canAnimate =
			color &&
			step.title.length + 4 <=
				(process.stdout.columns ?? Number.POSITIVE_INFINITY);
		const openTitle = () => {
			process.stdout.write(`  ${step.title}`);
			titleOpen = true;
			if (canAnimate) {
				spinner = startStepSpinner({
					title: step.title,
					write: (text) => process.stdout.write(text),
				});
			}
		};
		if (!ctx.quiet) openTitle();
		// Returns true when a spinning line was closed — the passthrough
		// wrapper then reopens it after the essential output, below what
		// was printed.
		const closeTitle = () => {
			if (!titleOpen) return false;
			const hadSpinner = spinner !== null;
			spinner?.stop();
			spinner = null;
			// With a spinner the line ends in a frame glyph and this rewrite
			// is shorter — erase to end of line so the glyph doesn't linger.
			process.stdout.write(hadSpinner ? `\r  ${step.title}\x1b[K\n` : "\n");
			titleOpen = false;
			return hadSpinner;
		};
		const closeProgressLine = () => {
			if (!progressLineOpen) return;
			process.stdout.write("\n");
			progressLineOpen = false;
		};
		const progressMessage = () => {
			if (!activeProgress) return undefined;
			const columns = process.stdout.columns;
			return formatSetupProgressEvent(activeProgress, {
				elapsedMs: Date.now() - progressStartedAt,
				...(columns !== undefined && columns > 0
					? { maxWidth: Math.max(1, columns - 3) }
					: {}),
			});
		};
		const drawProgressLine = (message: string) => {
			if (!progressLineOpen) {
				closeTitle();
				progressLineOpen = true;
			}
			const line = `  ${message}`;
			const columns = process.stdout.columns;
			const maxLength =
				columns !== undefined && columns > 0
					? Math.max(1, columns - 1)
					: line.length;
			process.stdout.write(`\r\x1b[K${line.slice(0, maxLength)}`);
		};
		const aroundPassthrough = (
			emit: () => void,
			{ resume = true }: { resume?: boolean } = {},
		) => {
			const progressWasOpen = progressLineOpen;
			if (progressWasOpen) closeProgressLine();
			const reopen = closeTitle();
			emit();
			if (!resume || !stepActive) return;
			if (progressWasOpen && renderProgressInPlace) {
				const message = progressMessage();
				if (message) drawProgressLine(message);
			} else if (reopen) {
				openTitle();
			}
		};
		const stopProgress = (resumeTitle: boolean) => {
			if (progressTimer !== undefined) {
				clearInterval(progressTimer);
				progressTimer = undefined;
			}
			activeProgress = null;
			if (progressLineOpen) {
				closeProgressLine();
				if (resumeTitle && stepActive && !ctx.quiet) openTitle();
			}
		};
		const renderProgress = (force: boolean) => {
			const message = progressMessage();
			if (!message) return;
			const now = Date.now();
			if (renderProgressInPlace) {
				drawProgressLine(message);
				return;
			}
			if (
				!force &&
				now - lastPlainProgressAt < SETUP_PROGRESS_PLAIN_INTERVAL_MS
			) {
				return;
			}
			aroundPassthrough(() =>
				logger.info(`    ${message}`, { essential: true }),
			);
			lastPlainProgressAt = now;
		};
		const handleProgress: SetupProgressHandler = (event) => {
			const now = Date.now();
			if (event.phase === "start") {
				stopProgress(false);
				activeProgress = event;
				progressStartedAt = now;
				lastPlainProgressAt = 0;
				renderProgress(true);
				progressTimer = setInterval(
					() => renderProgress(false),
					renderProgressInPlace
						? SETUP_PROGRESS_TTY_INTERVAL_MS
						: SETUP_PROGRESS_PLAIN_INTERVAL_MS,
				);
				progressTimer.unref();
				return;
			}
			if (event.phase === "progress") {
				if (
					!activeProgress ||
					activeProgress?.type !== event.type ||
					activeProgress.label !== event.label
				) {
					progressStartedAt = now;
					lastPlainProgressAt = 0;
				}
				activeProgress = event;
				renderProgress(false);
				return;
			}
			if (
				!activeProgress ||
				activeProgress?.type !== event.type ||
				activeProgress.label !== event.label
			) {
				progressStartedAt = now;
				lastPlainProgressAt = 0;
			}
			activeProgress = event;
			renderProgress(true);
			stopProgress(true);
		};
		const reportStatus = (status: SetupStepStatus) => {
			stepActive = false;
			if (titleOpen) {
				spinner?.stop();
				const suffix = formatStepStatusSuffix(step.title, status, width, {
					color,
				});
				process.stdout.write(
					spinner ? `\r  ${step.title}${suffix}\n` : `${suffix}\n`,
				);
				titleOpen = false;
			} else {
				logger.info(formatStepResult(step.title, status, width, { color }), {
					essential: true,
				});
			}
		};

		const buffered: BufferedLine[] = [];
		const warningMessages: string[] = [];
		try {
			const outcome = await STEP_EXECUTORS[step.id](
				withBufferedOutput(ctx, buffered, warningMessages, aroundPassthrough),
				run,
				execution,
				progressOutputEnabled ? handleProgress : undefined,
			);
			stopProgress(true);
			// An interrupted run must not record the awaited step as completed:
			// an executor that ignored the kill would otherwise clear the active
			// step and the recovery note would lose its step-specific retry.
			if (execution.signal.aborted || execution.interrupted) {
				throw new SetupInterruptedError();
			}
			const finalOutcome: StepOutcome =
				outcome.status === "success" && warningMessages.length > 0
					? { status: "warning", reason: warningMessages.join(" ") }
					: outcome.status === "reused" && warningMessages.length > 0
						? {
								...outcome,
								warning: [outcome.warning, ...warningMessages]
									.filter((message): message is string => message !== undefined)
									.join(" "),
							}
						: outcome;
			if (
				finalOutcome.status === "success" ||
				finalOutcome.status === "reused" ||
				finalOutcome.status === "warning"
			) {
				completed.add(step.id);
			}
			steps.push({ id: step.id, outcome: finalOutcome });
			reportStatus(finalOutcome.status);
			if (finalOutcome.status === "skipped") {
				logger.info(`    Reason: ${finalOutcome.reason}`, {
					essential: true,
				});
			} else if (finalOutcome.status === "reused") {
				logger.info(`    Reused: ${finalOutcome.reason}`, {
					essential: true,
				});
				if (finalOutcome.warning && warningMessages.length === 0) {
					logger.info(`    Warning: ${finalOutcome.warning}`, {
						essential: true,
					});
				}
			} else if (
				finalOutcome.status === "warning" &&
				warningMessages.length === 0
			) {
				logger.info(`    Warning: ${finalOutcome.reason}`, {
					essential: true,
				});
			}
			if (
				finalOutcome.status === "skipped" ||
				finalOutcome.status === "warning" ||
				(finalOutcome.status === "reused" && finalOutcome.warning !== undefined)
			) {
				for (const nextStep of finalOutcome.nextSteps ?? []) {
					logger.info(`    Next: ${nextStep}`, { essential: true });
				}
			}
			// A child's stderr carries actionable warnings (a failed Start Menu
			// registration, a skipped version check) that the in-process
			// commands used to show even on success — surface those below the
			// status line while routine stdout progress stays collapsed.
			for (const line of buffered) {
				if (line.stream !== "stderr") continue;
				logger.info(`    ${line.message}`, {
					stream: line.stream,
					essential: true,
				});
			}
			execution.activeStep = undefined;
		} catch (error) {
			stopProgress(false);
			if (
				execution.signal.aborted ||
				execution.interrupted ||
				error instanceof SetupInterruptedError
			) {
				execution.interrupted = true;
				const outcome: Extract<StepOutcome, { status: "skipped" }> = {
					status: "skipped",
					reason: "Interrupted before this step finished.",
					nextSteps: commandsForStep(step.id),
				};
				steps.push({ id: step.id, outcome });
				reportStatus(outcome.status);
				logger.info(`    Reason: ${outcome.reason}`, { essential: true });
				for (const nextStep of outcome.nextSteps) {
					logger.info(`    Next: ${nextStep}`, { essential: true });
				}
				for (const line of buffered) {
					logger.info(`    ${line.message}`, {
						stream: line.stream,
						essential: true,
					});
				}
				return { steps, run, interrupted: true };
			}
			failures += 1;
			const message = error instanceof Error ? error.message : String(error);
			const outcome: StepOutcome = {
				status: "error",
				reason: message,
				nextSteps: commandsForStep(step.id),
			};
			steps.push({ id: step.id, outcome });
			reportStatus(outcome.status);
			// The step failed — its buffered progress is now the diagnostics.
			for (const line of buffered) {
				logger.info(`    ${line.message}`, {
					stream: line.stream,
					essential: true,
				});
			}
			for (const line of message.split("\n")) {
				logger.info(`    ${line}`, { essential: true });
			}
			// Errors may carry a recovery hint (e.g. scaffold errors) — the
			// message alone is not actionable without it.
			const hint =
				error instanceof Error &&
				"hint" in error &&
				typeof error.hint === "string"
					? error.hint
					: undefined;
			if (hint) {
				for (const line of hint.split("\n")) {
					logger.info(`    ${line}`, { essential: true });
				}
			}
			for (const nextStep of outcome.nextSteps) {
				logger.info(`    Retry: ${nextStep}`, { essential: true });
			}
			execution.activeStep = undefined;
		}
	}
	return { steps, run, interrupted: false };
}

/**
 * Turn the modeler plugin's dry-run message ("Dry run: would remove …")
 * into a preview line. The plugin owns the wording; setup only rephrases
 * the tense. An unrecognized shape is quoted instead of rewritten.
 */
function modelerRemovalLine(message: string): string {
	const match = /^Dry run: would remove (.+)$/.exec(message);
	if (match) return `Remove ${match[1]}`;
	return `Remove Camunda Desktop Modeler with \`c8ctl modeler uninstall\` (${message})`;
}

function setupRemovalPreview(inventory: SetupRemovalInventory): {
	text: string;
	payload: {
		command: "setup";
		action: "remove";
		preview: true;
		items: Record<string, unknown>[];
		warnings?: string[];
	};
} {
	const items: Record<string, unknown>[] = [];
	const warnings: string[] = [];
	const lines = ["Setup removal preview:"];

	for (const { plan, servers, preservedServers } of inventory.mcp) {
		for (const server of servers) {
			items.push({
				type: "mcp-server",
				harness: plan.harness,
				server,
				path: plan.path,
			});
			lines.push(
				`  Remove MCP server "${server}" for ${plan.harness} from ${plan.path}`,
			);
		}
		for (const server of preservedServers) {
			const warning = `Preserved foreign MCP server "${server}" for ${plan.harness} in ${plan.path}; it does not match setup-managed configuration.`;
			warnings.push(warning);
			lines.push(`  ${warning}`);
		}
	}

	for (const failure of inventory.mcpPlanningFailures) {
		const warning = `Could not inspect MCP configuration for ${failure.harness}: ${failure.message}. That configuration was left untouched.`;
		warnings.push(warning);
		lines.push(`  Warning: ${warning}`);
	}

	for (const failure of inventory.skillDiscoveryFailures) {
		const warning = `Could not inspect Camunda skills for ${failure.harness}: ${failure.message}. Those skills were left untouched.`;
		warnings.push(warning);
		lines.push(`  Warning: ${warning}`);
	}

	if (inventory.modelerInspectionFailure) {
		const warning = `Could not inspect the Camunda Desktop Modeler installation: ${inventory.modelerInspectionFailure.message}. Modeler was left untouched.`;
		warnings.push(warning);
		lines.push(`  Warning: ${warning}`);
	}

	if (inventory.clusterInspectionFailure) {
		const warning = `Could not inspect the local Camunda 8 Run installation: ${inventory.clusterInspectionFailure.message}. The cluster was left untouched.`;
		warnings.push(warning);
		lines.push(`  Warning: ${warning}`);
	}

	for (const failure of inventory.blueprintPlanningFailures) {
		const warning = `Could not inspect setup blueprint marker in ${failure.directory}: ${failure.message}. That project was left untouched.`;
		warnings.push(warning);
		lines.push(`  Warning: ${warning}`);
	}

	for (const skill of inventory.skills) {
		items.push({
			type: "skill",
			harness: skill.harness,
			name: skill.name,
			path: skill.path,
		});
		lines.push(
			`  Remove Camunda skill "${skill.name}" for ${skill.harness} (${skill.path}; all contents will be removed)`,
		);
	}

	if (inventory.modeler) {
		items.push({
			type: "modeler",
			action: "remove",
			message: inventory.modeler.message,
		});
		lines.push(`  ${modelerRemovalLine(inventory.modeler.message)}`);
	}

	for (const blueprint of inventory.blueprints) {
		const files = [...new Set([...blueprint.files, ".c8ctl-blueprint.json"])];
		items.push({
			type: "blueprint",
			id: blueprint.blueprint.id,
			name: blueprint.blueprint.name,
			directory: blueprint.directory,
			files,
		});
		lines.push(
			`  Remove ${blueprint.blueprint.name} blueprint files from ${blueprint.directory}:`,
		);
		for (const file of files) lines.push(`    ${file}`);
	}

	if (inventory.cluster) {
		items.push({
			type: "local-cluster",
			action: "remove",
			versions: [...inventory.cluster.versions],
		});
		if (inventory.cluster.versions.length > 0) {
			lines.push(
				`  Stop the local cluster and remove Camunda 8 Run ${inventory.cluster.versions.join(", ")} (runtime data and downloaded binaries will be deleted)`,
			);
		} else {
			lines.push("  Stop the local cluster");
		}
	}

	if (items.length === 0)
		lines.push("  No setup-managed components were found.");
	lines.push(
		"  Listed skill directories and blueprint files may contain local edits; those contents will be removed. Untracked blueprint files are kept.",
	);

	return {
		text: lines.join("\n"),
		payload: {
			command: "setup",
			action: "remove",
			preview: true,
			items,
			...(warnings.length > 0 ? { warnings } : {}),
		},
	};
}

function removalFailure(ctx: PluginCtx, action: string, error: unknown): void {
	const message = error instanceof Error ? error.message : String(error);
	ctx.logger.error(`Could not ${action}: ${message}`);
}

async function applySetupRemoval(
	ctx: PluginCtx,
	inventory: SetupRemovalInventory,
): Promise<void> {
	const { logger } = ctx;
	let failures =
		inventory.mcpPlanningFailures.length +
		inventory.skillDiscoveryFailures.length +
		inventory.blueprintPlanningFailures.length +
		(inventory.modelerInspectionFailure ? 1 : 0) +
		(inventory.clusterInspectionFailure ? 1 : 0);
	for (const failure of inventory.mcpPlanningFailures) {
		logger.error(
			`Could not inspect MCP configuration for ${failure.harness}: ${failure.message}. That configuration was left untouched.`,
		);
	}
	for (const failure of inventory.skillDiscoveryFailures) {
		logger.error(
			`Could not inspect Camunda skills for ${failure.harness}: ${failure.message}. Those skills were left untouched.`,
		);
	}
	for (const failure of inventory.blueprintPlanningFailures) {
		logger.error(
			`Could not inspect setup blueprint marker in ${failure.directory}: ${failure.message}. That project was left untouched.`,
		);
	}
	if (inventory.modelerInspectionFailure) {
		logger.error(
			`Could not inspect the Camunda Desktop Modeler installation: ${inventory.modelerInspectionFailure.message}. Modeler was left untouched.`,
		);
	}
	if (inventory.clusterInspectionFailure) {
		logger.error(
			`Could not inspect the local Camunda 8 Run installation: ${inventory.clusterInspectionFailure.message}. The cluster was left untouched.`,
		);
	}

	// The cluster plugin owns cluster teardown. Re-probe what is running
	// now: the confirmation may have been open while the cluster changed.
	// stop --purge purges the version it stops, so it may only run when that
	// version was part of the confirmed preview — a version installed and
	// started while the prompt was open keeps its data and stays running.
	// A running cluster without an attributable version (its install dir is
	// gone) gets a plain stop: the owner reaps it via the durable PID
	// record and there is no versioned data left to purge.
	// Then, per previewed version, purge whatever data remains (versions
	// that were not running; the setup-deployed process state goes with it)
	// and delete the downloaded binary. Only the previewed versions are
	// touched: a version installed while the confirmation was open belongs
	// to a target the user never confirmed.
	if (inventory.cluster) {
		const probe = await probeRunningCluster();
		let purgedByStop: string | undefined;
		if (probe === undefined) {
			// The preview promised a stop; without a working probe we cannot
			// verify the target, so fail safe (no stop) but count it — a
			// silent skip would report success over a running cluster.
			failures += 1;
			logger.error(
				"Could not determine whether the local cluster is running (the cluster status probe failed); it was not stopped. Stop it yourself with: c8ctl cluster stop",
			);
		} else if (probe.running) {
			if (probe.version && inventory.cluster.versions.includes(probe.version)) {
				try {
					await spawnClusterStopPurge(ctx);
					purgedByStop = probe.version;
				} catch (error) {
					failures += 1;
					removalFailure(ctx, "stop the local cluster", error);
				}
			} else if (
				probe.version &&
				probe.version !== inventory.cluster.runningVersion
			) {
				failures += 1;
				logger.error(
					`Camunda 8 Run ${probe.version} is running but was not in the removal preview; leaving it running and keeping its data. Stop it yourself with: c8ctl cluster stop`,
				);
			} else {
				// No attributable version, or the confirmed stop-only target
				// whose install dir is gone — plain stop via the owner's
				// durable PID record; there is no versioned data to purge.
				try {
					await spawnClusterStop(ctx);
				} catch (error) {
					failures += 1;
					removalFailure(ctx, "stop the local cluster", error);
				}
			}
		}
		for (const version of inventory.cluster.versions) {
			if (version !== purgedByStop) {
				try {
					await spawnC8ctl(ctx, ["cluster", "purge", version], {
						promoteStdoutLine: () => true,
						stderrPassthrough: true,
					});
				} catch (error) {
					failures += 1;
					removalFailure(
						ctx,
						`delete the runtime data of Camunda 8 Run ${version}`,
						error,
					);
				}
			}
			try {
				await spawnC8ctl(ctx, ["cluster", "delete", version], {
					promoteStdoutLine: () => true,
					stderrPassthrough: true,
				});
			} catch (error) {
				failures += 1;
				removalFailure(ctx, `remove Camunda 8 Run ${version}`, error);
			}
		}
	}

	// The mcp plugin owns MCP teardown. One child per harness keeps a
	// single unreadable config from blocking the other harnesses; the
	// child's own output is redundant next to the per-server lines below,
	// which mirror the previewed inventory. The child is scoped to the
	// previewed targets: a managed entry added while the confirmation was
	// open belongs to a target the user never confirmed, so --docs or
	// --orchestration is omitted accordingly. A selected entry that becomes
	// foreign after the preview makes the child fail instead of being
	// preserved silently and reported as removed.
	for (const { plan, servers } of inventory.mcp) {
		if (servers.length === 0) continue; // preserved-only: nothing to remove
		const targets = [
			servers.includes("camunda-docs") ? "--docs" : undefined,
			servers.some((server) => server !== "camunda-docs")
				? "--orchestration"
				: undefined,
		].filter((flag) => flag !== undefined);
		try {
			await spawnC8ctl(
				ctx,
				["mcp", "uninstall", plan.harness, ...targets],
				// stderr stays visible: a failing child's diagnostics are
				// otherwise suppressed with the rest of the quiet output.
				{ skipStdoutLine: () => true, stderrPassthrough: true },
			);
			for (const server of servers) {
				logger.info(
					`Removed MCP server "${server}" for ${plan.harness} from ${plan.path}.`,
					{ essential: true },
				);
			}
		} catch (error) {
			failures += 1;
			removalFailure(
				ctx,
				`remove MCP configuration for ${plan.harness} (${plan.path})`,
				error,
			);
		}
	}

	// The skills plugin owns skill removal — including its
	// revalidation-before-delete check. One child per harness, mirroring
	// the install step's failure granularity. Pass every confirmed
	// name/path pair: a same-named skill installed while confirmation was
	// open is outside the preview and must remain untouched.
	for (const harness of new Set(
		inventory.skills.map((skill) => skill.harness),
	)) {
		const skills = inventory.skills.filter(
			(skill) => skill.harness === harness,
		);
		const names = skills.map((skill) => skill.name);
		const skillPaths = skills.flatMap((skill) => ["--skill-path", skill.path]);
		try {
			await spawnC8ctl(
				ctx,
				[
					"skills",
					"uninstall",
					...names,
					"--harness",
					harness,
					...skillPaths,
					"--yes",
				],
				{
					skipStdoutLine: (line) =>
						line === "Skills removal preview:" ||
						line.startsWith("  Remove Camunda skill") ||
						line === "Skills removal finished.",
					promoteStdoutLine: (line) => line.startsWith("Removed Camunda skill"),
					stderrPassthrough: true,
				},
			);
		} catch (error) {
			failures += 1;
			removalFailure(ctx, `remove Camunda skills for ${harness}`, error);
		}
	}

	// The modeler plugin owns Modeler teardown. The inventory probe ran
	// its dry run, so a child that now finds nothing reports a no-op
	// instead of failing.
	if (inventory.modeler) {
		try {
			await spawnC8ctl(ctx, ["modeler", "uninstall"], {
				promoteStdoutLine: (line) => line.includes("Modeler"),
				// Registration-cleanup warnings and failure diagnostics ride
				// stderr — keep them visible in quiet removal runs.
				stderrPassthrough: true,
				extraEnv: {
					C8CTL_SETUP_MODELER_REMOVAL_TARGET: JSON.stringify(
						inventory.modeler.target,
					),
				},
			});
		} catch (error) {
			failures += 1;
			removalFailure(ctx, "remove Camunda Desktop Modeler", error);
		}
	}

	for (const blueprint of inventory.blueprints) {
		try {
			const result = removeSetupBlueprint(blueprint);
			if (result.remainingFiles.length > 0) {
				throw new Error(
					`Marker-listed files could not be removed: ${result.remainingFiles.join(", ")}.`,
				);
			}
			logger.info(
				`Removed ${blueprint.blueprint.name} blueprint files from ${blueprint.directory}.`,
				{ essential: true },
			);
			if (result.directoryExists) {
				const message =
					resolve(blueprint.directory) === resolve(process.cwd())
						? `Kept ${blueprint.directory} because it is the current working directory.`
						: `Kept untracked files in ${blueprint.directory}; remove them manually if desired.`;
				logger.info(message, { essential: true });
			}
		} catch (error) {
			failures += 1;
			removalFailure(
				ctx,
				`remove the ${blueprint.blueprint.name} blueprint from ${blueprint.directory}`,
				error,
			);
		}
	}

	if (failures > 0) {
		process.exitCode = 1;
		logger.info(`Setup removal finished with ${failures} failed action(s).`, {
			essential: true,
		});
	} else {
		logger.info("Setup removal finished.", { essential: true });
	}
}

async function runSetupRemoval(ctx: PluginCtx): Promise<void> {
	const { logger } = ctx;
	const inventory = await inspectSetupRemovalInventory({
		detectModeler: detectModelerRemoval,
		detectClusterRunning,
	});
	const preview = setupRemovalPreview(inventory);
	const jsonMode = logger.mode === "json";

	if (ctx.dryRun || jsonMode) {
		logger.json({
			...(ctx.dryRun ? { dryRun: true } : {}),
			...preview.payload,
		});
		return;
	}

	logger.output(preview.text);
	if (preview.payload.items.length === 0) {
		logger.output("Nothing was removed.");
		if (
			inventory.mcpPlanningFailures.length > 0 ||
			inventory.skillDiscoveryFailures.length > 0 ||
			inventory.blueprintPlanningFailures.length > 0 ||
			inventory.modelerInspectionFailure ||
			inventory.clusterInspectionFailure
		) {
			process.exitCode = 1;
		}
		return;
	}

	const interactive = !ctx.quiet && ctx.prompt.isInteractive() && !ctx.yes;
	if (interactive) {
		const confirmation = await ctx.prompt.select({
			message: "Remove the listed setup components?",
			options: [
				{ label: "Keep these components", value: false },
				{ label: "Remove the listed components", value: true },
			],
		});
		if (confirmation.cancelled || !confirmation.value) {
			logger.info("Cancelled — nothing was removed.", { essential: true });
			return;
		}
	} else if (!ctx.yes) {
		logger.info(
			'Nothing was removed. Run "c8ctl setup --remove --yes" to confirm.',
			{ essential: true },
		);
		return;
	}

	await applySetupRemoval(ctx, inventory);
}

// ── The command ────────────────────────────────────────────────────

async function runSetup(
	ctx: PluginCtx,
	flags: SetupFlags,
	execution: SetupExecution,
): Promise<void> {
	const { logger } = ctx;

	if (flags.remove) {
		if (flags.modeler || flags["no-modeler"] || flags["docs-mcp"]) {
			throw new Error(
				"--remove cannot be combined with --modeler, --no-modeler, or --docs-mcp.",
			);
		}
		await runSetupRemoval(ctx);
		return;
	}

	// Custom dry-run payload: setup performs local installs, not one API call.
	if (ctx.dryRun) {
		const selected = applyComponentFlags(defaultSelection(), flags);
		logger.json({
			dryRun: true,
			...setupPlanPayload(selected, {
				blueprint: effectiveBlueprint(selected),
			}),
		});
		return;
	}

	const jsonMode = logger.mode === "json";
	// JSON mode never prompts: the plan payload must not block on a TTY menu.
	const interactive =
		!jsonMode && ctx.prompt.isInteractive() && !ctx.yes && !ctx.quiet;
	// The step report goes to stdout — color its status tags only when
	// stdout is a terminal, so piped output stays plain text.
	const color = process.stdout.isTTY === true;

	if (jsonMode) {
		const selected = applyComponentFlags(defaultSelection(), flags);
		logger.json(
			setupPlanPayload(selected, {
				blueprint: effectiveBlueprint(selected),
			}),
		);
		return;
	}

	// Hide the setup introduction in --quiet and JSON modes.
	if (!ctx.quiet) {
		const guide =
			"Setup guide: https://docs.camunda.io/docs/apis-tools/c8ctl/getting-started/";
		if (interactive) {
			process.stderr.write(`${guide}\n`);
		} else {
			logger.output(guide);
		}

		const banner = renderWelcomeBanner({ color: interactive });
		if (interactive) {
			process.stderr.write(`${banner}\n`);
		} else {
			logger.output(banner);
		}
	}

	let machine: SetupMachineInventory;
	// The handler stays installed through the selection prompt: a Ctrl+C
	// there must reach the same recovery output as one during a step. Every
	// exit path below stops it (removeListener is idempotent).
	const stopInterrupt = execution.installInterruptHandler();
	execution.activeStep = "prerequisites";
	try {
		machine = await detectSetupMachine(execution.signal);
	} catch (error) {
		stopInterrupt();
		if (
			execution.signal.aborted ||
			execution.interrupted ||
			error instanceof SetupInterruptedError
		) {
			execution.interrupted = true;
			reportSetupInterrupted(ctx, execution);
			return;
		}
		throw error;
	} finally {
		execution.activeStep = undefined;
	}
	if (!ctx.quiet) {
		const inventory = renderSetupMachineInventory(machine);
		if (interactive) {
			process.stderr.write(`${inventory}\n`);
		} else {
			logger.output(inventory);
		}
	}

	let selected: ReadonlySet<SetupComponentId>;
	if (interactive) {
		const result = await ctx.prompt.multiSelect({
			message: "What should we set up for you?",
			submitLabel: "Start setup",
			options: SETUP_COMPONENTS.map((c) => ({
				label:
					c.id === "cluster" && machine.cluster.status === "running"
						? machine.cluster.healthy
							? `${c.label} (already running, will be reused)`
							: `${c.label} (running, health check failed)`
						: c.id === "cluster" && machine.cluster.status === "untracked"
							? `${c.label} (untracked processes running)`
							: c.id === "cluster" &&
									machine.cluster.status === "failed-startup"
								? `${c.label} (failed startup needs recovery)`
								: c.id === "cluster" && machine.cluster.status === "starting"
									? `${c.label} (starting or unresponsive)`
									: c.id === "cluster" && machine.c8runVersions?.length
										? `${c.label} (Camunda 8 Run ${machine.c8runVersions.at(-1)} is cached)`
										: c.id === "modeler" &&
												machine.modeler.status === "installed"
											? `${c.label} (already installed, will be reused)`
											: c.label,
				description: c.why,
				value: c.id,
				checked: c.defaultSelected,
				group: c.group,
				requires: c.requires?.map((r) => ({ value: r.id, reason: r.reason })),
			})),
		});
		if (result.cancelled) {
			// Ctrl+C cancels the prompt and re-raises SIGINT; the prompt reports
			// the cause so the interruption reaches the recovery output instead
			// of looking like an Escape cancellation.
			if (
				result.cancelledBy === "ctrl-c" ||
				execution.signal.aborted ||
				execution.interrupted
			) {
				// Keep the handler installed: the prompt's re-raised SIGINT is
				// still in flight — the once-listener absorbs it so the process
				// exits with code 130 instead of dying by the signal.
				execution.interrupted = true;
				reportSetupInterrupted(ctx, execution);
				return;
			}
			stopInterrupt();
			logger.info("Cancelled — nothing was changed.");
			return;
		}
		selected = new Set(result.values);
	} else {
		selected = defaultSelection();
	}
	selected = applyComponentFlags(selected, flags);

	// Without an interactive selection or --yes there is no go-ahead:
	// stop before any work, so a piped run never installs anything.
	if (!interactive && !ctx.yes) {
		stopInterrupt();
		logger.info(
			'Nothing was installed. Run "c8ctl setup --yes" to set everything up, or run interactively to choose what gets installed.',
		);
		return;
	}

	// No surprise browser windows: the docs MCP sign-in opens one when
	// the assistant first connects, so say so before the first step runs.
	// (The cluster start opens Operate the same way a plain "c8ctl
	// cluster start" does.)
	if (selected.has("docs-mcp")) {
		logger.info(
			"Heads up: the docs MCP server needs you to sign in — your AI assistant will open a browser window for it when it connects.",
			{ essential: true },
		);
	}

	let plan: Awaited<ReturnType<typeof executePlan>>;
	try {
		plan = await executePlan(ctx, selected, { color }, execution);
	} finally {
		stopInterrupt();
	}
	if (plan.interrupted || execution.signal.aborted || execution.interrupted) {
		execution.interrupted = true;
		reportSetupInterrupted(ctx, execution);
		return;
	}
	const { steps, run } = plan;
	const completedCount = steps.filter(
		(step) => step.outcome.status === "success",
	).length;
	const reusedCount = steps.filter(
		(step) => step.outcome.status === "reused",
	).length;
	const warningCount = steps.filter(
		(step) =>
			step.outcome.status === "warning" ||
			(step.outcome.status === "reused" && step.outcome.warning !== undefined),
	).length;
	const skippedCount = steps.filter(
		(step) => step.outcome.status === "skipped",
	).length;
	const failedCount = steps.filter(
		(step) => step.outcome.status === "error",
	).length;

	// The takeaway of the whole run, boxed so it stands apart from the
	// step report above it. A blueprint owns its actionable lines (what
	// the run left behind, what to do with it); without one but with a
	// running cluster, point at the first process run instead.
	const nextSteps: string[] = [];
	if (run.blueprintDir) {
		// Outcome lines describe the started instance — claim them only
		// when the deploy step actually started one. On a failed deploy
		// the Project/Guide references below still apply.
		if (run.processInstanceKey !== undefined) {
			nextSteps.push(
				...SETUP_BLUEPRINT.nextSteps({
					projectDir: run.blueprintDir,
					processInstanceKey: run.processInstanceKey,
				}),
			);
		}
		nextSteps.push(`Project: ${run.blueprintDir}`);
		nextSteps.push(`Guide: ${SETUP_BLUEPRINT.guideUrl}`);
	} else if (run.clusterStarted) {
		// Both suggestions pin the local profile and its <default> tenant —
		// the session's active profile and tenant may point at a remote
		// cluster. Two lines: && is a syntax error in Windows
		// PowerShell 5.1.
		nextSteps.push("Run your first process:");
		nextSteps.push('  c8ctl use tenant "<default>"');
		nextSteps.push("  c8ctl run my-process.bpmn --profile local");
		nextSteps.push('Or re-run "c8ctl setup" and include the example project.');
	}
	if (run.clusterStarted) {
		nextSteps.push("Operate: http://localhost:8080/operate (demo/demo)");
	}
	const followUpSteps = steps.filter(
		(step) =>
			step.outcome.status === "skipped" ||
			step.outcome.status === "warning" ||
			step.outcome.status === "error" ||
			(step.outcome.status === "reused" && step.outcome.warning !== undefined),
	);
	if (followUpSteps.length > 0) {
		if (nextSteps.length > 0) nextSteps.push("");
		nextSteps.push("Follow up on skipped, warned, or failed steps:");
		for (const { id, outcome } of followUpSteps) {
			const title = SETUP_STEPS.find((step) => step.id === id)?.title ?? id;
			if (outcome.status === "skipped") {
				nextSteps.push(`${title}: ${outcome.reason}`);
				for (const command of outcome.nextSteps) {
					nextSteps.push(`  ${command}`);
				}
			} else if (outcome.status === "warning") {
				nextSteps.push(`${title}: Warning: ${outcome.reason}`);
				for (const command of outcome.nextSteps ?? []) {
					nextSteps.push(`  ${command}`);
				}
			} else if (outcome.status === "reused") {
				nextSteps.push(`${title}: Warning: ${outcome.warning}`);
				for (const command of outcome.nextSteps ?? []) {
					nextSteps.push(`  ${command}`);
				}
			} else if (outcome.status === "error") {
				nextSteps.push(`${title}: Failed: ${outcome.reason}`);
				for (const command of outcome.nextSteps) {
					nextSteps.push(`  Retry: ${command}`);
				}
			}
		}
	}
	if (nextSteps.length > 0) {
		logger.info(
			`\n${renderNextSteps(nextSteps, { color, maxWidth: process.stdout.columns || undefined })}`,
			{ essential: true },
		);
	}

	if (failedCount > 0) {
		const failedLabel = failedCount === 1 ? "failed step" : "failed steps";
		const warningSummary =
			warningCount === 0
				? ""
				: `, ${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`;
		logger.info(
			`Setup finished with ${failedCount} ${failedLabel}; ${completedCount} completed, ${reusedCount} reused, ${skippedCount} skipped${warningSummary}. Fix the cause and re-run c8ctl setup — finished work is picked up, not repeated.`,
			{ essential: true },
		);
		process.exitCode = 1;
		return;
	}

	if (warningCount > 0) {
		const warningLabel = warningCount === 1 ? "warning" : "warnings";
		logger.warn(
			`Setup finished with warnings: ${warningCount} ${warningLabel}, ${completedCount} completed, ${reusedCount} reused, ${skippedCount} skipped.`,
		);
		return;
	}

	logger.success(
		`Setup finished: ${completedCount} completed, ${reusedCount} reused, ${skippedCount} skipped.`,
	);
}

async function setupHandler(
	_args: string[],
	flagsRecord: Record<string, unknown> | undefined,
	ctx?: PluginCtx,
): Promise<void> {
	if (!ctx) throw new Error("setup requires the plugin host context");
	if (ctx.unrecognizedFlags?.includes("--stop-cluster")) {
		renderCommandFailure(
			ctx.logger,
			"Failed to setup",
			new Error(
				"--stop-cluster no longer exists: c8ctl setup --remove stops the local cluster and deletes its runtime data and downloaded Camunda 8 Run binaries after confirmation.",
			),
			{ verbose: ctx.verbose },
		);
		process.exitCode = 1;
		return;
	}
	const flags: SetupFlags = {
		modeler: flagsRecord?.modeler === true,
		"no-modeler": flagsRecord?.["no-modeler"] === true,
		"docs-mcp": flagsRecord?.["docs-mcp"] === true,
		remove: flagsRecord?.remove === true,
	};
	const controller = new AbortController();
	const execution: SetupExecution = {
		signal: controller.signal,
		interrupted: false,
		installInterruptHandler: () => {
			const onInterrupt = () => {
				execution.interrupted = true;
				controller.abort();
			};
			process.once("SIGINT", onInterrupt);
			return () => process.removeListener("SIGINT", onInterrupt);
		},
	};
	try {
		await runSetup(ctx, flags, execution);
	} catch (error) {
		if (
			execution.signal.aborted ||
			execution.interrupted ||
			error instanceof SetupInterruptedError
		) {
			execution.interrupted = true;
			reportSetupInterrupted(ctx, execution);
			return;
		}
		renderCommandFailure(ctx.logger, "Failed to setup", error, {
			verbose: ctx.verbose,
		});
		process.exitCode = 1;
	}
}

const SETUP_HELP_DESCRIPTION = `Guided first-run setup: install a local cluster, the Rocket Launch example, and AI assistant tooling.

The "Machine check before setup" inventory runs before the wizard asks what to set up: cached Camunda 8 Run versions, local cluster status and version, Desktop Modeler installation, supported AI coding harnesses and MCP clients, and whether GitHub CLI (gh) is on PATH. A healthy local cluster and an existing Modeler installation are reused; the selection labels say so. If cluster status shows untracked processes or a failed startup, setup does not start a second cluster and shows the cluster recovery command.

The wizard can start a local cluster (downloading Camunda 8 Run on first run), install Desktop Modeler, create the Rocket Launch example, deploy and run it, and set up AI assistant tooling. Nothing is installed without your say.

Each step announces its title and ends in [SUCCESS], [REUSED], [WARNING], [ERROR] or [SKIPPED]. Reused work is distinct from newly completed work. Skipped and failed steps include recovery commands; warnings are non-fatal and keep their actionable output visible. A failed step does not stop unrelated steps. The blueprint and the cluster MCP server need the local cluster — deselect the cluster and both options are disabled.

A browser window opens when the local cluster reports healthy; the docs MCP server asks you to sign in in a browser on first use — announced up front.

A run without a selection (piped output, CI) installs nothing unless you pass --yes; --json prints the plan without executing. Setup always uses the Rocket Launch example.

Exit code 0: selected steps succeeded, were reused, were skipped with follow-up instructions, or completed with warnings; warnings and skips do not make setup fail. No work starts without a go-ahead (wizard cancelled with Escape; a piped, --quiet or JSON-mode run without --yes; --json or --dry-run printing the plan). Ctrl+C interrupts the active child, prints a retry command, and exits 130. A re-run reuses finished work where possible; the deploy, process start and skills install repeat by design. Exit code 1: arguments failed validation or a step failed — unrelated steps still run, while dependents and the deploy finale after any failure are skipped; the failed step includes a retry command.

--remove shows setup-managed MCP entries, Camunda skills, a c8ctl-managed Desktop Modeler installation, marker-listed blueprint files, and the local cluster before removing them: the cluster is stopped, and its runtime data and downloaded binaries are deleted — setup-deployed process state goes with the runtime data. Confirm in the interactive prompt or pass --yes in non-interactive use. --json and --dry-run print only the removal preview. Removal runs the owning commands: cluster stop --purge plus per-version cluster purge and delete, mcp uninstall, skills uninstall, and modeler uninstall. Local edits in skill folders and listed blueprint files are removed; untracked blueprint files are kept. --remove cannot be combined with --modeler, --no-modeler, or --docs-mcp.

Removal exits 0 when every requested action succeeds, and 1 if any action fails; the other removal actions still run.`;

export const metadata: PluginMetadata = {
	name: "setup",
	description: "Guided first-run setup for local Camunda 8 development",
	commands: {
		setup: {
			description: "Guided first-run setup for local Camunda 8 development",
			helpDescription: SETUP_HELP_DESCRIPTION,
			examples: [
				{
					command: "c8ctl setup",
					description: "Run the guided setup wizard",
				},
				{
					command: "c8ctl setup --yes",
					description: "Set up the defaults, without prompting",
				},
				{
					command: "c8ctl setup --remove",
					description: "Preview setup-managed components to remove",
				},
				{
					command: "c8ctl setup --remove --yes",
					description: "Remove the previewed setup-managed components",
				},
			],
		},
	},
};

export const commands: PluginCommands = {
	setup: {
		flags: {
			modeler: {
				type: "boolean",
				description: "Install Desktop Modeler, whatever the selection",
			},
			"no-modeler": {
				type: "boolean",
				description: "Do not install Desktop Modeler",
			},
			"docs-mcp": {
				type: "boolean",
				description:
					"Also configure the docs MCP server (off unless selected or flagged)",
			},
			remove: {
				type: "boolean",
				description:
					"Preview and remove setup-managed MCP entries, skills, Modeler, blueprint files, and the local cluster",
			},
		},
		handler: setupHandler,
	},
};
