/**
 * Watch command - monitor files for changes and auto-deploy
 */

import {
	type BigIntStats,
	type Dirent,
	existsSync,
	type FSWatcher,
	lstatSync,
	readdirSync,
	realpathSync,
	statSync,
	watch,
} from "node:fs";
import {
	basename,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import {
	normalizeToError,
	SilentError,
	sanitizeTerminalText,
} from "../core/index.ts";
import { defineCommand } from "../framework/index.ts";
import {
	ALL_DEPLOYABLE_EXTENSIONS,
	CAMUNDA_PROJECT_FILE,
	type CamundaProject,
	contentHash,
	contentHashAsync,
	DEPLOY_COOLDOWN,
	DEPLOY_RESOURCES_FIELD,
	DEPLOYABLE_EXTENSIONS,
	DeployLedger,
	type DeployPathPlan,
	DeployResourcesError,
	deployResourcesStateOf,
	hasProjectMarker,
	type Ignore,
	isCacheableFingerprint,
	isIgnored,
	loadDeployAlwaysRules,
	loadIgnoreRules,
	mapBounded,
	readDeployResourcesState,
	readProjectDescriptor,
	rescanStatStamp,
	resolveDeployResources,
	resolveIgnoreBaseDir,
	startStartupReconcile,
	submittedDiffers,
	usesTreeWatch,
	watchLimitError,
	watchTree,
} from "../utils/index.ts";
import {
	checkServerSupportsExtensions,
	deployResources,
	findProjectRoot,
	logMessage,
	rejectSelectionFlagsForDescriptor,
} from "./helpers/deploy-helpers.ts";

export { DEPLOY_COOLDOWN };

/**
 * The descriptor no longer matches the mode this watch started in, so the
 * watcher cannot keep going — not even with `--force`.
 */
class RestartRequiredError extends Error {}

const DEBOUNCE_DELAY = 200; // ms to wait after last fs event before deploying

// ─── defineCommand ───────────────────────────────────────────────────────────

/**
 * Watch one or more paths for BPMN/DMN/Form changes and auto-deploy.
 *
 * Long-running: stays alive until SIGINT, then closes watchers, cancels
 * any pending debounced deploys AND aborts any in-flight HTTP deploys via
 * AbortController, then resolves so the framework returns naturally with
 * `{ kind: "never" }`. SIGTERM is handled by Node's default behaviour
 * (immediate termination).
 */
export const watchCommand = defineCommand("watch", "", async (ctx, flags) => {
	const { logger } = ctx;
	// File and folder names reach the terminal: strip their control sequences
	// in text mode. JSON output escapes them, so it keeps the real names.
	const forText = (value: string) =>
		logger.mode === "text" ? sanitizeTerminalText(value) : value;

	// Parse --extensions / --all-extensions flags into an array of extensions.
	// --extensions merges with the defaults (same semantics as deploy).
	const watchedExtensions = flags["all-extensions"]
		? ALL_DEPLOYABLE_EXTENSIONS
		: flags.extensions && String(flags.extensions).trim()
			? [
					...new Set([
						...DEPLOYABLE_EXTENSIONS,
						...String(flags.extensions)
							.split(",")
							.map((e) => e.trim())
							.filter(Boolean)
							.map((e) => (e.startsWith(".") ? e : `.${e}`)),
					]),
				]
			: DEPLOYABLE_EXTENSIONS;

	// watch treats resource + positionals as path varargs; default to "."
	const rawPaths = ctx.resource
		? [ctx.resource, ...ctx.positionals]
		: ctx.positionals.length > 0
			? ctx.positionals
			: ["."];

	const resolvedPaths = rawPaths.map((p) => resolve(p));

	for (const path of resolvedPaths) {
		if (!existsSync(path)) {
			throw new Error(`Path does not exist: ${path}`);
		}
	}

	// ── Project mode ───────────────────────────────────────────────────
	// When --project (or the deprecated aliases --process-application /
	// --pa) is set, resolve the project root from the watched paths and
	// expand the watch scope to the project root so the entire Camunda
	// project tree is monitored for changes. A project root is marked by
	// a camunda.json descriptor or a legacy .process-application file.
	const projectMode = Boolean(
		flags.project || flags["process-application"] || flags.pa,
	);
	if (!flags.project && (flags["process-application"] || flags.pa)) {
		logMessage(
			"Warning: --process-application/--pa is deprecated, use --project instead.",
		);
	}
	let projectRoot: string | null = null;
	// The descriptor read while finding the project root: the startup
	// decisions below use this single read, so an edit landing between
	// separate reads can't downgrade a deployResources project to the
	// default scan. Later changes are picked up by the watcher.
	let startupDescriptor: CamundaProject | null = null;
	if (projectMode) {
		// Resolve the project root from every watched path and verify they
		// all belong to the same Camunda project.
		let resolvedRoot: string | undefined;
		// Each path's own descriptor read (or `null` for a legacy marker /
		// no descriptor). Several watched paths read the same descriptor
		// once each; the reads must agree, or an edit between them could
		// start the watch in a different mode than one path's read implies.
		let firstRead: { snapshot: string; path: string } | undefined;
		for (const p of resolvedPaths) {
			const ownDescriptors = new Map<string, CamundaProject>();
			const root = findProjectRoot(p, undefined, ownDescriptors);
			if (!root) {
				throw new Error(
					`--project: no camunda.json or .process-application marker found above ${p}. ` +
						"Place a camunda.json file at the root of your Camunda project.",
				);
			}
			// Normalize via realpathSync so symlinks and equivalent
			// spellings of the same directory compare as equal.
			const normalizedRoot = realpathSync(root);
			if (resolvedRoot && normalizedRoot !== resolvedRoot) {
				throw new Error(
					"--project: all watched paths must belong to the same " +
						`Camunda project. Path ${p} resolves to ${normalizedRoot}, ` +
						`but earlier paths resolved to ${resolvedRoot}`,
				);
			}
			resolvedRoot = normalizedRoot;
			const ownDescriptor = ownDescriptors.get(root) ?? null;
			const snapshot = JSON.stringify(ownDescriptor);
			if (firstRead && snapshot !== firstRead.snapshot) {
				throw new Error(
					`--project: ${CAMUNDA_PROJECT_FILE} in ${normalizedRoot} changed while ` +
						`resolving the watched paths (read for ${firstRead.path} and ${p} ` +
						"differ). Save the file and run `c8 watch` again.",
				);
			}
			firstRead ??= { snapshot, path: p };
			startupDescriptor = ownDescriptor;
		}
		// Invariant: resolvedPaths always has ≥1 entry (defaults to ["."]),
		// so the loop above always runs at least once and sets resolvedRoot.
		// This guard satisfies the type checker — it cannot fire at runtime.
		if (!resolvedRoot) {
			throw new Error("--project requires at least one watch path");
		}
		projectRoot = resolvedRoot;
		// Replace watched paths with the project root so we monitor the
		// entire project tree, not just the user-specified subdirectory.
		resolvedPaths.length = 0;
		resolvedPaths.push(projectRoot);
	}

	// ── deployResources (project mode) ─────────────────────────────────
	// When the project descriptor declares `deployResources`, the watcher
	// tracks the descriptor-selected set instead of an extension list:
	// changes to selected files (create, modify, delete, rename) redeploy
	// the re-resolved set, and a camunda.json edit redeploys only when it
	// changes the set. `--force` keeps its meaning of "continue after
	// errors" (including invalid configuration / empty selection).
	const descriptorMode =
		startupDescriptor !== null &&
		Object.hasOwn(startupDescriptor, DEPLOY_RESOURCES_FIELD);
	if (descriptorMode && projectRoot) {
		rejectSelectionFlagsForDescriptor({
			descriptorRoots: [projectRoot],
			extensions: flags.extensions,
			allExtensions: flags["all-extensions"],
		});
	}
	/**
	 * Resolve the current selection; throws on invalid config / empty set.
	 * Returns `null` while camunda.json is momentarily missing (an editor
	 * saving by delete-and-recreate): the change is resolved again once the
	 * new file appears, never via the default scan.
	 */
	// Descriptor read discipline (see `planDeployPaths`): at startup the
	// descriptor read while finding the project root decides everything;
	// afterwards each re-resolution reads it once (`resolveSelection`) and
	// the redeploy uses exactly that snapshot (`resolvedPatterns`). The
	// polling and the check after arming only detect changes and route
	// them to a re-resolution; they never decide what is deployed.
	// Patterns of the last successful resolution: the redeploy uses them
	// instead of re-reading camunda.json, which may change mid-deploy.
	let resolvedPatterns: string[] = [];
	// `commit: false` is detection only (the nameless-event check): it
	// must not replace the patterns a queued or running deploy uses.
	// Unreadable folders skipped during selection. Selection is
	// re-run on every change, discovery poll and deploy, so each warning is
	// printed once per watch session, in the same form `deploy` prints it.
	const shownSelectionWarnings = new Set<string>();
	const firstShowing = (notice: string): boolean => {
		if (shownSelectionWarnings.has(notice)) return false;
		shownSelectionWarnings.add(notice);
		return true;
	};
	/** Drops repeats of a skipped-folder warning from deploy notices. */
	const filterDeployNotice = (notice: string): boolean =>
		!notice.startsWith("⚠️  Skipping ") || firstShowing(notice);
	const onSelectionWarning = (message: string): void => {
		const notice = `⚠️  ${message}`;
		if (firstShowing(notice)) logMessage(notice);
	};
	const resolveSelection = async (
		root: string,
		commit = true,
	): Promise<string[] | null> => {
		const state = readDeployResourcesState(root);
		if (state.kind === "no-descriptor") return null;
		if (state.kind === "no-field") {
			throw new RestartRequiredError(
				'"deployResources" was removed from camunda.json. ' +
					"Restart `c8 watch --project` to watch the default resource scan.",
			);
		}
		const files = await resolveDeployResources(root, state.patterns, {
			onWarning: onSelectionWarning,
		});
		if (commit) resolvedPatterns = state.patterns;
		return files;
	};
	let selected: string[] = [];
	// Real paths of the selected files, so an event reported under another
	// path of the same file (a symlink alias and its target) still counts
	// as a change to a selected file. Kept from the previous resolution for
	// deletions, whose files can no longer be resolved.
	let selectedIdentities = new Set<string>();
	/** Real path of a project-relative path; for a missing file, its real
	 *  parent joined with the name (best effort). */
	const identityOf = (root: string, rel: string): string => {
		const abs = join(root, ...rel.split("/"));
		try {
			return realpathSync(abs);
		} catch {
			try {
				return join(realpathSync(dirname(abs)), basename(abs));
			} catch {
				return abs;
			}
		}
	};
	if (descriptorMode && projectRoot) {
		try {
			const state = deployResourcesStateOf(startupDescriptor, projectRoot);
			if (state.kind === "patterns") {
				// Keep the patterns even if they select nothing yet (--force),
				// so startup discovery can still find the first matching file.
				resolvedPatterns = state.patterns;
				selected = await resolveDeployResources(projectRoot, state.patterns, {
					onWarning: onSelectionWarning,
				});
			}
			const root = projectRoot;
			selectedIdentities = new Set(
				selected.map((rel) => identityOf(root, rel)),
			);
		} catch (error) {
			if (!flags.force) throw error;
			logger.error(
				"Invalid resource selection",
				normalizeToError(error, "Invalid resource selection"),
			);
		}
	}

	// ── Pre-flight version check ──
	// Always perform the topology check for extension-based watching —
	// --force means "continue after deploy errors", not "bypass extension
	// filtering". A `deployResources` selection is independent of the
	// server version, so it needs no check.
	const serverSupportsExtensions = descriptorMode
		? true
		: await checkServerSupportsExtensions(ctx.profile);

	// Clamp watched extensions on servers that don't support extended types.
	// Note: explicit file paths bypass extension filtering by design, so
	// this only gates which fs events trigger a deploy.
	const userRequestedExtensions =
		!!flags["all-extensions"] ||
		!!(flags.extensions && String(flags.extensions).trim());
	const effectiveExtensions = serverSupportsExtensions
		? watchedExtensions
		: DEPLOYABLE_EXTENSIONS;

	if (!serverSupportsExtensions && userRequestedExtensions) {
		logMessage(
			`Warning: server does not support extended extensions (requires 8.10+). ` +
				`Falling back to default extensions (${DEPLOYABLE_EXTENSIONS.join(", ")}).`,
		);
	}

	// Load .c8ignore rules from the target directory (not cwd) so that
	// `c8 watch <target>` picks up the .c8ignore inside the target. (#258)
	// A `deployResources` selection ignores .c8ignore, so it is not read.
	const ignoreBaseDir = resolveIgnoreBaseDir(resolvedPaths);
	const ig = descriptorMode ? null : loadIgnoreRules(ignoreBaseDir);

	// Keep track of recently deployed files to avoid duplicate deploys
	const recentlyDeployed = new Map<string, number>();
	// Debounce timers per file to let writes settle before deploying
	const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	// AbortControllers for in-flight deploys, so SIGINT can cancel them
	// promptly instead of waiting for the HTTP round-trip to finish.
	const inflightDeploys = new Set<AbortController>();
	// Debounce keys with a deployment in flight. A change reported meanwhile
	// waits for it to finish, so deployments of one key never overlap (an
	// older request must not land after a newer one).
	const deployingKeys = new Set<string>();
	// Set on SIGINT to short-circuit any debounce callback that fires
	// between signal receipt and the synchronous shutdown work below.
	let shuttingDown = false;
	// Rejects the lifecycle promise below — used to stop watching on an
	// invalid `deployResources` configuration when --force is not set.
	let failWatch: ((error: Error) => void) | undefined;
	// Project-relative paths changed since the last descriptor-mode
	// resolution (collapsed by the debounce window).
	const pendingChanges = new Set<string>();
	// Set while the last descriptor-mode resolution failed or found no
	// camunda.json, so the pending changes it kept are retried on recovery.
	let lastResolutionFailed = false;
	// Descriptor-mode resolutions and deploys run one at a time, so a
	// change made during an in-flight deploy is deployed after it and the
	// newest content always lands last.
	let descriptorQueue: Promise<void> = Promise.resolve();
	let descriptorBusy = false;
	// Descriptor mode: content hashes (by real path) of the selected files
	// as of the last deploy, or of startup. A report of content already
	// deployed (or present at startup) is a duplicate.
	const deployedFingerprints = new Map<string, string>();
	// Descriptor mode: stat+content stamps of the files a FAILED deploy
	// attempted. A later report of the very same write (a delayed native
	// event or poll hit) is dropped; saving again (new stat) retries.
	const failedStamps = new Map<string, string>();
	// Descriptor mode: files the startup poll found matching the current
	// patterns that are not (yet) in `selected`, so a newly created
	// matching file is discovered even when its native event is missed.
	let discoveredSelection: string[] = [];
	let discovering = false;
	// Set once a failed discovery was routed to the change path, so a
	// persisting failure is reported once, not on every poll tick.
	let discoveryFailureReported = false;
	// Aborts the in-progress discovery walk on shutdown.
	let discoveryAbort: AbortController | undefined;

	/**
	 * Descriptor mode: re-resolve the selection after a burst of changes
	 * and redeploy when a selected file changed or the selected set did.
	 */
	const onDescriptorModeChange = async (root: string): Promise<void> => {
		// Take the pending changes before the walk: changes that arrive
		// during it stay pending for the next resolution. They are put back
		// until a resolution succeeds, so edits made while the descriptor is
		// invalid (--force) are deployed on recovery.
		const changed = [...pendingChanges];
		pendingChanges.clear();
		const keepPending = () => {
			for (const rel of changed) pendingChanges.add(rel);
		};

		let next: string[];
		try {
			const resolved = await resolveSelection(root);
			if (shuttingDown) return;
			lastResolutionFailed = resolved === null;
			if (resolved === null) {
				// Keep the pending changes: the descriptor is being replaced,
				// and its re-creation triggers another resolution.
				keepPending();
				logger.info(
					"camunda.json is missing — waiting for it to be written again",
				);
				return;
			}
			next = resolved;
		} catch (error) {
			lastResolutionFailed = true;
			keepPending();
			const err = normalizeToError(error, "Invalid resource selection");
			logger.error("Invalid resource selection", err);
			// --force keeps watching after errors, but not after the mode
			// itself is gone: continuing would redeploy a stale selection.
			if (flags.force && !(error instanceof RestartRequiredError)) {
				logger.info("Continuing to watch (--force).");
				return;
			}
			failWatch?.(new SilentError(err.message));
			return;
		}

		const previous = new Set(selected);
		const current = new Set(next);
		selected = next;
		const previousIdentities = selectedIdentities;
		const currentIdentities = new Set(next.map((rel) => identityOf(root, rel)));
		selectedIdentities = currentIdentities;
		const setChanged =
			previous.size !== current.size || next.some((rel) => !previous.has(rel));
		const identities = [...previousIdentities, ...currentIdentities];
		const touches = (rel: string) => {
			if (
				[...previous, ...current].some(
					(file) => file === rel || file.startsWith(`${rel}/`),
				)
			) {
				return true;
			}
			const identity = identityOf(root, rel);
			return identities.some(
				(file) => file === identity || file.startsWith(`${identity}${sep}`),
			);
		};
		// A report of content already deployed (e.g. a delayed native event
		// after a poll-triggered deploy, or the reverse) is not a change.
		const alreadyDeployed = (rel: string) => {
			// Keyed by real path: a native event may name the real file
			// while the selection reaches it through a symlink alias.
			// The fingerprint is taken of the real path too, so a file symlink
			// (whose own lstat differs from its target's) compares equal.
			const identity = identityOf(root, rel);
			const deployed = deployedFingerprints.get(identity);
			if (deployed !== undefined && deployed === contentHash(identity)) {
				return true;
			}
			const failed = failedStamps.get(identity);
			return (
				failed !== undefined && failed === watchedFileFingerprint(identity)
			);
		};
		const selectedFileChanged = changed.some(
			(rel) =>
				rel !== CAMUNDA_PROJECT_FILE && touches(rel) && !alreadyDeployed(rel),
		);
		if (!setChanged && !selectedFileChanged) {
			if (changed.includes(CAMUNDA_PROJECT_FILE)) {
				logger.info(
					"camunda.json changed; the selected resources are unchanged — not redeploying",
				);
			}
			return;
		}

		// Name the files that entered or left the selection too: the report
		// that triggered this resolution may predate them (e.g. a discovery
		// retry that resolves after a new file appeared).
		const reported = [
			...new Set([
				...changed,
				...next.filter((rel) => !previous.has(rel)),
				...[...previous].filter((rel) => !current.has(rel)),
			]),
		];
		// Stamped before the change is reported and before the deploy reads,
		// so a save landing during the attempt never matches and is retried.
		// A save made in reaction to the "Change detected" line (as soon as
		// it is printed) is newer than these stamps: were they taken after
		// the line, a failed deploy would record that save as attempted and
		// every later report of it would be dropped as a duplicate.
		const attemptStamps = new Map(
			[...currentIdentities].map((identity) => [
				identity,
				watchedFileFingerprint(identity),
			]),
		);
		logger.info(
			`\n🔄 Change detected: ${forText(reported.join(", "))} — deploying ${next.length} selected resource(s)`,
		);
		recentlyDeployed.set(root, Date.now());
		// Record what this deploy reads, so a later startup-poll report of
		// the same edit (already deployed via a native event) is dropped.
		// Fingerprints come from the exact buffers the deploy submits (not a
		// separate read), so a save landing between a read here and the
		// deploy's own read can never be recorded as deployed.
		deployedFingerprints.clear();
		const recordFailure = () => {
			failedStamps.clear();
			for (const [identity, stamp] of attemptStamps) {
				failedStamps.set(identity, stamp);
			}
		};
		failedStamps.clear();
		const ac = new AbortController();
		inflightDeploys.add(ac);
		try {
			const ok = await deployResources([root], {
				profile: ctx.profile,
				continueOnError: flags.force,
				continueOnUserError: true,
				signal: ac.signal,
				verbose: ctx.verbose,
				filterNotice: filterDeployNotice,
				plan: [{ kind: "descriptor", path: root, patterns: resolvedPatterns }],
				onSubmitted: (hashes) => {
					deployedFingerprints.clear();
					for (const [path, hash] of hashes) {
						deployedFingerprints.set(realIdentity(path), hash);
					}
				},
			});
			// A failure rendered and continued (--force, INVALID_ARGUMENT)
			// deployed nothing: the same content must deploy on the next report.
			if (!ok) {
				deployedFingerprints.clear();
				recordFailure();
			}
		} catch (error) {
			deployedFingerprints.clear();
			if (ac.signal.aborted) return;
			recordFailure();
			// A selected file that cannot be read is a selection error, not a
			// deployment error: nothing was sent, and it stops watching unless
			// --force is set (same as invalid configuration).
			if (error instanceof DeployResourcesError) {
				logger.error("Invalid resource selection", error);
				if (flags.force) {
					logger.info("Continuing to watch (--force).");
					return;
				}
				failWatch?.(new SilentError(error.message));
				return;
			}
			logger.error(
				"Failed to deploy project",
				normalizeToError(error, "Deployment request failed"),
			);
		} finally {
			inflightDeploys.delete(ac);
		}
	};

	/** Debounce descriptor-mode changes into one re-resolution. */
	const scheduleDescriptorModeChange = (root: string, delay: number): void => {
		const existing = debounceTimers.get(root);
		if (existing) clearTimeout(existing);
		debounceTimers.set(
			root,
			setTimeout(() => {
				debounceTimers.delete(root);
				if (shuttingDown) return;
				// Within the cooldown, postpone rather than drop: the pending
				// changes must still be resolved once the window passes.
				const lastDeploy = recentlyDeployed.get(root);
				const remaining = lastDeploy
					? DEPLOY_COOLDOWN - (Date.now() - lastDeploy)
					: 0;
				if (remaining > 0) {
					scheduleDescriptorModeChange(root, remaining);
					return;
				}
				if (descriptorBusy) {
					logger.info(
						"⏳ Waiting for the in-flight deployment to finish before redeploying",
					);
				}
				descriptorQueue = descriptorQueue.then(async () => {
					if (shuttingDown) return;
					descriptorBusy = true;
					try {
						await onDescriptorModeChange(root);
					} finally {
						descriptorBusy = false;
					}
				});
			}, delay),
		);
	};

	// A recursive watch walks the tree and watches each entry, so one bad
	// entry (a symlink loop, a file without read permission) makes the
	// whole watch throw. Report it and retry until the entry is fixed,
	// instead of failing: the descriptor poll keeps reporting meanwhile.
	// A system limit (ENOSPC, EMFILE, ENFILE) is not a bad entry and fails.
	// An error on the watched path itself still fails the command.
	const retryTimers = new Set<ReturnType<typeof setTimeout>>();
	// Single-file watches by path: re-arm the native watch when the stat poll
	// sees the file was replaced, so it does not depend on which of the poll
	// and the native `rename` event comes first.
	const rearmIfReplaced = new Map<string, () => void>();
	const watchWithRetry = (
		path: string,
		options: { recursive: boolean },
		listener: (eventType: string, filename: string | null) => void,
		onRecovered: () => void,
	): { close: () => void } => {
		let current: FSWatcher | undefined;
		let closed = false;
		let warned = false;
		if (options.recursive && usesTreeWatch()) {
			// Walk the tree and watch each folder on its own, so a bad entry
			// is reported and retried by itself, also when it appears while
			// watching, and the rest of the tree stays watched (#929).
			const tree = watchTree(
				path,
				listener,
				{
					onBadEntry: (failedPath, error) => {
						logger.warn(
							forText(
								`⚠️  Cannot watch ${failedPath}: ${error instanceof Error ? error.message : String(error)}. Retrying until it is fixed.`,
							),
						);
					},
					onHealthy: () => {
						if (shuttingDown) return;
						logger.info(`👁️  Watching ${forText(path)} again`);
						// Changes inside the bad entries produced no events:
						// reconcile so they are deployed now.
						onRecovered();
					},
					onWatcherError: (_failedPath, error) => {
						logger.error("Watcher error", normalizeToError(error));
					},
					onLimit: (error) => {
						if (!failWatch) throw error;
						failWatch(error);
					},
				},
				{ retryMs: WATCH_RETRY_MS },
			);
			return { close: () => tree.close() };
		}
		// A single-file watch follows the inode: after a save that replaces
		// the file (temp file + rename), Node reports one `rename` and then
		// nothing. Re-arm it on the path so later saves are reported again.
		// The identity of the file the native watch follows; `undefined`
		// while nothing is armed.
		let armedOn: string | undefined;
		// Whether the current failure streak of `rearm()` was reported:
		// warn once per streak, not on every retry, and reset on success.
		let rearmWarned = false;
		const fileIdentity = (): string | undefined => {
			try {
				const s = statSync(path, { bigint: true });
				return `${s.dev}:${s.ino}`;
			} catch {
				return undefined;
			}
		};
		const rearm = (): void => {
			if (closed || shuttingDown) return;
			current?.close();
			current = undefined;
			armedOn = undefined;
			try {
				const identity = fileIdentity();
				current = watch(path, options, onEvent);
				armedOn = identity;
				current.on("error", (error) => {
					logger.error("Watcher error", error);
				});
				if (rearmWarned) {
					rearmWarned = false;
					logger.info(`👁️  Watching ${forText(path)} again`);
				}
			} catch (error) {
				// A system limit is not a missing file: retrying hides it.
				// Fail the watch with the same hint `arm()` gives.
				const limitError = watchLimitError(error);
				if (limitError) {
					if (!failWatch) throw limitError;
					failWatch(limitError);
					return;
				}
				// Retry shortly. A missing file is reported by the stat poll;
				// any other failure (a symlink loop, no permission) is warned
				// about once per failure streak, not on every retry.
				const missing =
					error instanceof Error && "code" in error && error.code === "ENOENT";
				if (!missing && !rearmWarned) {
					rearmWarned = true;
					logger.warn(
						forText(
							`⚠️  Cannot watch ${path}: ${error instanceof Error ? error.message : String(error)}. Retrying until it is fixed.`,
						),
					);
				}
				const timer = setTimeout(() => {
					retryTimers.delete(timer);
					rearm();
				}, WATCH_RETRY_MS);
				retryTimers.add(timer);
			}
		};
		const onEvent = (eventType: string, filename: string | null): void => {
			listener(eventType, filename);
			if (!options.recursive && eventType === "rename") rearm();
		};
		const arm = (): void => {
			if (closed || shuttingDown) return;
			try {
				const identity = options.recursive ? undefined : fileIdentity();
				current = watch(path, options, onEvent);
				armedOn = identity;
				current.on("error", (error) => {
					logger.error("Watcher error", error);
				});
				if (warned) {
					logger.info(`👁️  Watching ${forText(path)} again`);
					warned = false;
					// Changes made while the watch was down produced no events:
					// reconcile so they are deployed now.
					onRecovered();
				}
			} catch (error) {
				const failedPath =
					error instanceof Error && "path" in error ? String(error.path) : path;
				// A system limit (inotify watches, open files) is not a bad
				// entry: nothing in the tree can be fixed, every retry walks the
				// whole tree again, and nothing is watched meanwhile. Fail as
				// before the retry existed, and say how to raise the limit —
				// also on the watched path itself or a non-recursive watch.
				const limitError = watchLimitError(error);
				if (limitError) throw limitError;
				if (!options.recursive || resolve(failedPath) === path) throw error;
				if (!warned) {
					logger.warn(
						forText(
							`⚠️  Cannot watch ${failedPath}: ${error instanceof Error ? error.message : String(error)}. Retrying until it is fixed.`,
						),
					);
					warned = true;
				}
				const timer = setTimeout(() => {
					retryTimers.delete(timer);
					// A throw here would escape the timer as an uncaught
					// exception, skipping shutdown and the error output:
					// fail the running watch instead.
					try {
						arm();
					} catch (retryError) {
						const failure = normalizeToError(retryError, "Watch failed");
						if (!failWatch) throw failure;
						failWatch(failure);
					}
				}, WATCH_RETRY_MS);
				retryTimers.add(timer);
			}
		};
		arm();
		if (!options.recursive) {
			rearmIfReplaced.set(path, () => {
				if (closed || shuttingDown || current === undefined) return;
				let identity: string | undefined;
				try {
					const s = statSync(path, { bigint: true });
					identity = `${s.dev}:${s.ino}`;
				} catch (error) {
					// A missing file is left to the `rename` path. Any other
					// failure (a symlink loop, no permission) means the path was
					// replaced by something that cannot be watched: re-arm, so
					// the failure is reported even if no native `rename` event
					// arrives (macOS may drop it).
					const missing =
						error instanceof Error &&
						"code" in error &&
						error.code === "ENOENT";
					if (!missing) rearm();
					return;
				}
				// Replaced by a save (new inode): the native watch still follows
				// the old file.
				if (identity !== armedOn) rearm();
			});
		}
		return {
			close: () => {
				closed = true;
				rearmIfReplaced.delete(path);
				current?.close();
			},
		};
	};

	/** Deploy one batch on behalf of a recovered watch. */
	const deployForRecovery = async (
		target: string,
		key: string,
		extra: { plan?: DeployPathPlan[]; ignoreBaseDir?: string },
		claimed: Map<string, string>,
		watchedRoot?: string,
	): Promise<void> => {
		// `key` is the debounce/ledger key change deploys use (the project
		// root, or the file's real path), so aliases of one file share it.
		// Serialize with change-triggered deploys of the same key, so two
		// requests never overlap and older content cannot land last.
		while (deployingKeys.has(key)) {
			if (shuttingDown) return;
			await new Promise<void>((done) => {
				const timer = setTimeout(() => {
					retryTimers.delete(timer);
					done();
				}, DEBOUNCE_DELAY);
				retryTimers.add(timer);
			});
		}
		if (shuttingDown) return;
		// The wait above can be long: recheck that a file found under a
		// watched folder was not swapped for (or moved under) a symlink.
		if (
			watchedRoot !== undefined &&
			target !== watchedRoot &&
			hasSymlinkBelow(watchedRoot, target)
		) {
			quietRescanStats.delete(key);
			ledger.forget(key);
			return;
		}
		if (target === projectRoot && restartIfDeployResourcesAdded()) return;
		let ok = false;
		let drifted = false;
		let lastSubmitted: Map<string, string> | undefined;
		recentlyDeployed.set(key, Date.now());
		const ac = new AbortController();
		inflightDeploys.add(ac);
		deployingKeys.add(key);
		try {
			ok = await deployResources([target], {
				profile: ctx.profile,
				continueOnError: flags.force,
				continueOnUserError: true,
				signal: ac.signal,
				verbose: ctx.verbose,
				loadDeployAlways: serverSupportsExtensions,
				extensionList: effectiveExtensions,
				filterNotice: filterDeployNotice,
				...extra,
				onSubmitted: (submitted) => {
					lastSubmitted = submitted;
					drifted = submittedDiffers(
						claimed,
						submitted,
						realIdentity,
						isProjectMetadata,
					);
				},
			});
		} catch (error) {
			if (ac.signal.aborted) return;
			logger.error(
				`Failed to deploy ${target}`,
				normalizeToError(error, "Deployment request failed"),
			);
		} finally {
			inflightDeploys.delete(ac);
			deployingKeys.delete(key);
			// Not deployed: the next report must deploy. Deployed content
			// other than the claim (a save landed in between) is recorded as
			// submitted, so the recheck below skips it if still on disk.
			quietRescanStats.delete(key);
			if (!ok) ledger.forget(key);
			else if (drifted && lastSubmitted)
				ledger.recordSubmitted(key, claimed, lastSubmitted, realIdentity);
			// An edit reported while the deploy was pending (e.g. restoring
			// the claimed content) was dropped as a duplicate of the claim,
			// so re-check what is on disk now against what was submitted.
			if (ok && drifted && !shuttingDown) {
				const timer = setTimeout(() => {
					retryTimers.delete(timer);
					void reconcileAfterRecovery(target, watchedRoot);
				}, DEBOUNCE_DELAY);
				retryTimers.add(timer);
			}
		}
	};

	/**
	 * Extension mode: redeploy a path whose watch was down. In project mode
	 * that is the project (as for any change). Otherwise every watched file
	 * is deployed on its own, exactly as a change event would deploy it, so
	 * one bad or clashing file (same name or id in another directory) cannot
	 * fail the others.
	 */
	const reconcileAfterRecovery = async (
		target: string,
		watchedRoot?: string,
	): Promise<void> => {
		if (shuttingDown) return;
		// A drift retry passes a file found under a watched folder: keep that
		// folder as the root, so a symlink swapped in meanwhile is skipped.
		const root = watchedRoot ?? target;
		if (root !== target && hasSymlinkBelow(root, target)) return;
		logger.info(
			`\n🔄 Redeploying ${forText(target)} to catch changes missed while not watching`,
		);
		// Listing files can fail (e.g. .c8ignore became unreadable or a
		// directory): report it like a failed deploy instead of letting the
		// rejection end the watch.
		let files: string[];
		try {
			files = projectMode ? projectFiles(target) : watchedFilesUnder(target);
		} catch (error) {
			logger.error(
				`Failed to list files under ${target}`,
				normalizeToError(error, "Listing files failed"),
			);
			return;
		}
		if (projectMode) {
			const claimed = ledger.record(target, files);
			await deployForRecovery(target, target, {}, claimed);
			return;
		}
		for (const file of files) {
			if (shuttingDown) return;
			// An earlier deployment may have taken a while: recheck that the
			// file was not swapped for (or moved under) a symlink meanwhile.
			if (file !== root && hasSymlinkBelow(root, file)) continue;
			const identity = realIdentity(file);
			const claimed = ledger.record(identity, [identity]);
			await deployForRecovery(
				file,
				identity,
				{
					plan: [{ kind: "file", path: file, inDescriptorProject: false }],
					ignoreBaseDir,
				},
				claimed,
				root,
			);
		}
	};

	/**
	 * Every entry under `dir`, without descending into directories that
	 * match a .c8ignore rule (e.g. node_modules/), so the walk stays cheap.
	 */
	const listTreePruned = (dir: string, rules: Ignore | null): string[] => {
		const out: string[] = [];
		// Symlinks are skipped, files and folders alike, as a deploy scan
		// skips them: a watched folder deploys only what is in it.
		const stack = [dir];
		for (
			let current = stack.pop();
			current !== undefined;
			current = stack.pop()
		) {
			let dirents: Dirent[];
			try {
				dirents = readdirSync(current, { withFileTypes: true });
			} catch (error) {
				if (current === dir) throw error;
				continue;
			}
			for (const dirent of dirents) {
				if (dirent.isSymbolicLink()) continue;
				const full = join(current, dirent.name);
				if (dirent.isDirectory()) {
					if (rules && isIgnored(rules, `${full}/`, ignoreBaseDir)) continue;
					stack.push(full);
				} else {
					out.push(full);
				}
			}
		}
		return out;
	};

	/**
	 * The .c8ignore rules as deployment will apply them now: deployment
	 * reloads them on every attempt, so the files a deploy is claimed to
	 * send must be listed with the current rules, not the startup ones.
	 */
	const currentIgnoreRules = (): Ignore | null =>
		descriptorMode ? null : loadIgnoreRules(ignoreBaseDir);

	/** Watched paths found missing, so their deletion is logged once. */
	const missingTargets = new Set<string>();
	/** The files a change event under `target` would deploy, sorted. */
	const watchedFilesUnder = (target: string): string[] => {
		const rules = currentIgnoreRules();
		let entries: string[];
		try {
			entries = statSync(target).isDirectory()
				? listTreePruned(target, rules)
				: [target];
		} catch (error) {
			// A deleted watched path is not a listing failure: the steady
			// poll would otherwise log it on every tick. Report it once and
			// resume when it reappears (the next poll sees it as a change).
			if (
				error instanceof Error &&
				"code" in error &&
				error.code === "ENOENT"
			) {
				if (!missingTargets.has(target)) {
					missingTargets.add(target);
					logger.info(
						`⚠️  ${forText(basename(target))} no longer exists; waiting for it to reappear`,
					);
				}
				return [];
			}
			logger.error(
				`Cannot list ${target}`,
				normalizeToError(error, "Listing failed"),
			);
			return [];
		}
		missingTargets.delete(target);
		return entries
			.filter((file) => {
				if (!effectiveExtensions.includes(extname(file))) return false;
				if (basename(file) === CAMUNDA_PROJECT_FILE) return false;
				if (rules && isIgnored(rules, file, ignoreBaseDir)) return false;
				// Like a deploy scan, skip symlinks; a watched path named
				// explicitly may be one.
				try {
					return (file === target ? statSync(file) : lstatSync(file)).isFile();
				} catch {
					return false;
				}
			})
			.sort();
	};

	// Startup snapshot (extension and project mode). fs.watch() returning
	// does not mean events are flowing: on macOS FSEvents starts its stream
	// asynchronously, so a change made just after the banner could produce
	// no event at all. A synchronous stat snapshot of every watched file is
	// therefore taken BEFORE arming the watch, and a short-lived stat poll
	// compares against it after the banner. Any difference is fed into the
	// same listener as an fs event, so the debounce and cooldown collapse a
	// poll hit and an fs event for the same change into one deploy, and the
	// .c8ignore / extension filters apply unchanged. In descriptor mode the
	// snapshot covers the descriptor-selected files (no extension or
	// .c8ignore filter); camunda.json itself has its own descriptor poll.
	const startupSnapshots = new Map<string, Map<string, string>>();
	for (const path of resolvedPaths) {
		startupSnapshots.set(path, snapshotWatchedFiles(path));
	}

	// Startup content baseline, also taken BEFORE arming the watch: what is
	// on disk now counts as already deployed, so a delayed native event (or
	// poll hit) for a file whose content has not changed since startup
	// deploys nothing, while a change made before the watch was armed is
	// still seen by the rescan right after arming (see below).
	const ledger = new DeployLedger();
	/** Stat+content stamps of the files of a failed attempt, per key. */
	const failedLedgerStamps = new Map<string, string>();
	// Stat-only stamp (no content read) of a key's files as of the last
	// nameless-event rescan that found nothing to deploy. Writes to ignored
	// files raise nameless events that rescan the project; while no deployed
	// file's stat changed, a rescan stops here instead of reading and
	// hashing every project file again. Named events always hash.
	const quietRescanStats = new Map<string, string>();
	// A stamp is only remembered when it is trustworthy: no stat or read
	// failed (`err:…`, which may clear without a stat change), and no file
	// was modified within the racy window, where a same-size rewrite in the
	// same timestamp tick would leave the stat fingerprint unchanged (as
	// git's racily-clean index entries). Racy files are hashed again on the
	// next rescan, so the cache only applies once files have settled.
	const QUIET_RACY_WINDOW_MS = 2000;
	const rememberQuiet = (
		key: string,
		files: readonly string[],
		statStamp: string,
		stamp: string,
	): void => {
		if (statStamp.includes("err:") || stamp.includes("err:")) return;
		const now = Date.now();
		for (const file of files) {
			try {
				const st = statSync(file);
				if (now - Math.max(st.mtimeMs, st.ctimeMs) < QUIET_RACY_WINDOW_MS)
					return;
			} catch {
				return;
			}
		}
		quietRescanStats.set(key, statStamp);
	};
	const statStampOf = (files: readonly string[]): string =>
		[...new Set(files)]
			.sort()
			.map((file) => `${file}\0${descriptorFingerprint(file)}`)
			.join("\n");
	const stampOf = (files: readonly string[]): string =>
		[...new Set(files)]
			.sort()
			.map((file) => `${file}\0${watchedFileFingerprint(file)}`)
			.join("\n");
	/** Aborted on shutdown: stops in-progress startup snapshots. */
	const snapshotAbort = new AbortController();
	/**
	 * Files outside the extension list that a project deploy still sends
	 * because a `.c8ignore` negation (`!pattern`) marks them deploy-always
	 * (only on clusters that accept extra resources).
	 */
	const deployAlwaysFilesUnder = (root: string): string[] => {
		if (!serverSupportsExtensions) return [];
		const always = loadDeployAlwaysRules(ignoreBaseDir);
		if (!always) return [];
		const rules = currentIgnoreRules();
		let entries: string[];
		try {
			entries = listTreePruned(root, rules);
		} catch {
			return [];
		}
		return entries.filter((file) => {
			const name = basename(file);
			if (name.startsWith(".") || name === CAMUNDA_PROJECT_FILE) return false;
			if (effectiveExtensions.includes(extname(file))) return false;
			if (rules && isIgnored(rules, file, ignoreBaseDir)) return false;
			if (!isIgnored(always, file, ignoreBaseDir)) return false;
			try {
				return lstatSync(file).isFile();
			} catch {
				return false;
			}
		});
	};
	/**
	 * Default-scan project mode: whether `deployResources` was added to
	 * camunda.json since startup. The watcher's claim covers the default
	 * scan while the deploy would submit only the pinned selection, so
	 * every deploy would read as drift and redeploy endlessly. Like the
	 * reverse transition, this needs a restart. An unreadable descriptor
	 * (e.g. mid-save) is left to the deploy to report.
	 */
	const startupHadMarker =
		!descriptorMode && projectRoot
			? hasProjectMarker(projectRoot, new Map())
			: false;
	const restartIfDeployResourcesAdded = (): boolean => {
		if (descriptorMode || !projectRoot) return false;
		// The project marker was removed: a deploy would now expand to an
		// enclosing Camunda project while the ledger covers only this
		// root, so every deploy would read as drift. Require a restart.
		// Strict, guarded check: an unreadable or malformed camunda.json
		// (e.g. mid-save) is not a removed marker — leave it to the
		// deploy's guarded error path instead of terminating the watch.
		let markerPresent: boolean;
		try {
			markerPresent = hasProjectMarker(projectRoot, new Map(), {
				strict: true,
			});
		} catch {
			markerPresent = true;
		}
		if (startupHadMarker && !markerPresent) {
			const message =
				"The Camunda project marker was removed from the watched project. " +
				"Restart `c8 watch --project` to watch the new project layout.";
			logger.error("Invalid resource selection", new Error(message));
			failWatch?.(new SilentError(message));
			return true;
		}
		let added: boolean;
		try {
			added = readDeployResourcesState(projectRoot).kind === "patterns";
		} catch {
			return false;
		}
		if (!added) return false;
		const message =
			'"deployResources" was added to camunda.json. ' +
			"Restart `c8 watch --project` to watch the selected resources.";
		logger.error("Invalid resource selection", new Error(message));
		failWatch?.(new SilentError(message));
		return true;
	};
	/** The files a project deploy would send, as ledger input. */
	// camunda.json is read by a deploy but never submitted as a resource.
	const isProjectMetadata = (path: string): boolean =>
		basename(path) === CAMUNDA_PROJECT_FILE;
	/**
	 * Whether a project deploy of `root` collects `file`: like deployment,
	 * hidden files are skipped, and so is anything inside a nested Camunda
	 * project (a subdirectory with its own project marker). Otherwise a
	 * listed file the deploy never sends would read as drift on every
	 * deploy and trigger an endless redeploy.
	 */
	const projectCollects = (
		root: string,
		file: string,
		markers: Map<string, boolean>,
	): boolean => {
		if (basename(file).startsWith(".")) return false;
		if (!hasProjectMarker(root, markers)) return true;
		const parts = relative(root, dirname(file)).split(sep).filter(Boolean);
		let dir = root;
		for (const part of parts) {
			dir = join(dir, part);
			// Building-block folders (`_bb-`) are collected even when they
			// carry a project marker, exactly as the deploy does.
			if (part.includes("_bb-")) continue;
			if (hasProjectMarker(dir, markers)) return false;
		}
		return true;
	};
	const projectFiles = (root: string): string[] => {
		const markers = new Map<string, boolean>();
		const files = [
			...watchedFilesUnder(root),
			...deployAlwaysFilesUnder(root),
		].filter((file) => projectCollects(root, file, markers));
		const descriptor = join(root, CAMUNDA_PROJECT_FILE);
		if (existsSync(descriptor)) files.push(descriptor);
		return files;
	};
	if (descriptorMode && projectRoot) {
		const root = projectRoot;
		for (const rel of selected) {
			const identity = identityOf(root, rel);
			deployedFingerprints.set(identity, contentHash(identity));
		}
	} else if (projectMode && projectRoot) {
		ledger.record(projectRoot, projectFiles(projectRoot));
	} else {
		for (const path of resolvedPaths) {
			for (const file of watchedFilesUnder(path)) {
				// Keyed by real path: an alias and its target are one resource.
				const identity = realIdentity(file);
				ledger.record(identity, [identity]);
			}
		}
	}

	/** The files a change under `path` would deploy. */
	function watchedSnapshotFiles(path: string): string[] {
		if (descriptorMode) {
			const root = projectRoot ?? path;
			return [...new Set([...selected, ...discoveredSelection])].map((rel) =>
				join(root, ...rel.split("/")),
			);
		}
		const files = watchedFilesUnder(path);
		if (projectMode) {
			const descriptor = join(path, CAMUNDA_PROJECT_FILE);
			if (existsSync(descriptor)) files.push(descriptor);
		}
		return files;
	}

	/** Fingerprints of the files a change under `path` would deploy. */
	function snapshotWatchedFiles(path: string): Map<string, string> {
		return new Map(
			watchedSnapshotFiles(path).map((file) => [
				file,
				watchedFileFingerprint(file),
			]),
		);
	}

	/**
	 * Async snapshot for the startup poll: the content of every watched
	 * file is read and hashed asynchronously, a few files at a time, so
	 * polling never blocks deploy timers or SIGINT handling.
	 */
	async function snapshotWatchedFilesAsync(
		path: string,
		reuseUnchanged = false,
	): Promise<Map<string, string>> {
		const files = watchedSnapshotFiles(path);
		const signal = snapshotAbort.signal;
		const prints = await mapBounded(
			files,
			SNAPSHOT_CONCURRENCY,
			async (file) => {
				// Steady polling: a file whose stat (inode, size, mtime,
				// ctime) is unchanged keeps its last fingerprint, so an idle
				// watch does not re-read and re-hash every file each second.
				// The startup window always hashes (the stronger check).
				const key = statKeyOf(file);
				const cached = steadyFingerprints.get(file);
				if (
					reuseUnchanged &&
					key !== undefined &&
					cached !== undefined &&
					cached.key === key
				) {
					return cached.print;
				}
				const print = await watchedFileFingerprintAsync(file, signal);
				// Only successful reads are cached: a failed read (`err:…`)
				// is retried next poll so recovery is detected even when
				// the stat key does not change.
				if (key === undefined || !isCacheableFingerprint(print))
					steadyFingerprints.delete(file);
				else steadyFingerprints.set(file, { key, print });
				return print;
			},
			signal,
		);
		return new Map(files.map((file, index) => [file, prints[index] ?? ""]));
	}

	const steadyFingerprints = new Map<string, { key: string; print: string }>();
	function statKeyOf(file: string): string | undefined {
		try {
			const s = statSync(file, { bigint: true });
			return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
		} catch {
			return undefined;
		}
	}

	// Last stat key per file seen by the nameless-event fallback, per
	// watched path. A file is reported when its key differs (new,
	// modified, replaced or deleted).
	const namelessStats = new Map<string, Map<string, string | undefined>>();
	function changedSinceNamelessCheck(
		watched: string,
		files: string[],
	): string[] {
		const previous = namelessStats.get(watched) ?? new Map();
		const next = new Map<string, string | undefined>();
		const changed: string[] = [];
		for (const file of files) {
			const key = statKeyOf(file);
			next.set(file, key);
			if (!previous.has(file) || previous.get(file) !== key) changed.push(file);
		}
		for (const file of previous.keys()) {
			if (!next.has(file) && previous.get(file) !== undefined)
				changed.push(file);
		}
		namelessStats.set(watched, next);
		return changed;
	}

	const listeners = new Map<
		string,
		(eventType: string, filename: string | null) => void
	>();

	// Watch each path
	const watchers = resolvedPaths.map((path) => {
		const stats = statSync(path);
		const isDirectory = stats.isDirectory();

		// Candidate files a nameless event may refer to.
		const namelessCandidates = (): string[] => {
			if (descriptorMode && projectRoot) {
				const root = projectRoot;
				return [
					...selected.map((rel) => join(root, rel)),
					join(root, CAMUNDA_PROJECT_FILE),
				];
			}
			// Includes camunda.json in project mode, as the poll does, so a
			// nameless descriptor edit still reaches the project checks.
			return isDirectory ? watchedSnapshotFiles(path) : [path];
		};
		try {
			changedSinceNamelessCheck(path, namelessCandidates());
		} catch {
			// Seeding is best effort: the first nameless event then
			// reports every candidate once.
		}

		// Descriptor mode: a nameless event may be a newly created file
		// that matches `deployResources` but is not selected yet, so the
		// current patterns are resolved again. Checks run one at a time so
		// the stat baseline is never raced.
		// Notifications that arrive while a check is queued coalesce into
		// it, so a burst runs at most one walk after the current one.
		let descriptorNameless: Promise<void> = Promise.resolve();
		let descriptorNamelessQueued = false;
		// Set while the last re-resolution failed, so a failure is routed
		// to the selection-error path once rather than on every event.
		let descriptorResolveFailed = false;
		const descriptorNamelessCheck = (root: string): void => {
			if (descriptorNamelessQueued || shuttingDown) return;
			descriptorNamelessQueued = true;
			descriptorNameless = descriptorNameless.then(async () => {
				descriptorNamelessQueued = false;
				if (shuttingDown) return;
				let current: string[] = [];
				let failed = false;
				try {
					const resolved = await resolveSelection(root, false);
					// A missing camunda.json (null) is not a recovery either.
					if (resolved === null) failed = true;
					else current = resolved;
				} catch {
					// Reported by the change path, which resolves again.
					failed = true;
				}
				if (shuttingDown) return;
				const candidates = [...new Set([...selected, ...current])].map((rel) =>
					join(root, ...rel.split("/")),
				);
				candidates.push(join(root, CAMUNDA_PROJECT_FILE));
				const changed = changedSinceNamelessCheck(path, candidates);
				// A failure-to-success transition also schedules a resolution:
				// edits kept pending while selection failed (--force) are
				// retried even when no stat changed since.
				const transition = failed !== descriptorResolveFailed;
				descriptorResolveFailed = failed;
				if (changed.length === 0 && !transition) {
					// The last resolution failed (possibly seen by the named
					// path, so no transition here) and the selection resolves
					// now: retry the edits it kept pending (--force). The event
					// that fixed it (e.g. a dangling symlink removed) may change
					// no candidate's stat. An already scheduled resolution is
					// not postponed.
					if (
						failed ||
						!lastResolutionFailed ||
						pendingChanges.size === 0 ||
						debounceTimers.has(root)
					)
						return;
				}
				for (const file of changed) {
					pendingChanges.add(relative(root, file).split(sep).join("/"));
				}
				scheduleDescriptorModeChange(root, DEBOUNCE_DELAY);
			});
		};

		const listener = (_eventType: string, reported: string | null): void => {
			let filename = reported;
			if (filename) {
				// The tree watcher reports a nameless event inside a nested
				// folder as that folder's name. A folder is never a resource:
				// treat it as a nameless event and re-check the candidates.
				const absolute = isDirectory ? join(path, filename) : path;
				try {
					if (statSync(absolute).isDirectory()) filename = null;
				} catch {
					// Gone: a deletion, handled as a named event below.
				}
			}
			if (!filename) {
				if (descriptorMode && projectRoot) {
					descriptorNamelessCheck(projectRoot);
					return;
				}
				// Node may report a change without a filename (a supported
				// `fs.watch` callback value). Recover by re-checking the
				// candidate files, but forward only those whose stat changed
				// since the last nameless check: re-forwarding every
				// candidate would reset each debounce timer, so frequent
				// unrelated writes could postpone a real save indefinitely.
				// Each forwarded file still passes the extension, descriptor
				// and .c8ignore checks below.
				let changed: string[];
				try {
					changed = changedSinceNamelessCheck(path, namelessCandidates());
				} catch (error) {
					// Listing can fail (e.g. .c8ignore became unreadable):
					// report it instead of ending the watch.
					logger.error(
						`Failed to list files under ${path}`,
						normalizeToError(error, "Listing files failed"),
					);
					return;
				}
				// Forward the already-diffed files straight to the named
				// path: re-entering the listener would turn a file replaced
				// by a directory into another nameless event and lose it.
				for (const file of changed) {
					handleNamed(isDirectory ? relative(path, file) : basename(path));
				}
				// Project mode: a nameless event may be a deletion of a file
				// created after the last nameless check (reported by a named
				// event), which no stat diff can see, even when the diff
				// holds other (e.g. metadata-only) files the extension filter
				// drops. Rescan the project on every nameless event; the
				// rescan never postpones a scheduled check, and the content
				// ledger drops it when nothing changed.
				if (projectMode && projectRoot) {
					const marker = join(projectRoot, CAMUNDA_PROJECT_FILE);
					handleNamed(
						isDirectory ? relative(path, marker) : basename(path),
						true,
					);
				}
				return;
			}
			handleNamed(filename);
		};

		const handleNamed = (filename: string, rescan = false): void => {
			const file = filename;

			if (descriptorMode && projectRoot) {
				pendingChanges.add(filename.split(sep).join("/"));
				scheduleDescriptorModeChange(projectRoot, DEBOUNCE_DELAY);
				return;
			}

			const ext = extname(filename);
			if (!rescan && !effectiveExtensions.includes(ext)) {
				return;
			}

			// The project descriptor is metadata, never a deployable
			// resource. In project mode a descriptor change still
			// triggers a full project redeploy below.
			if (!projectMode && basename(filename) === CAMUNDA_PROJECT_FILE) {
				return;
			}

			const fullPath = isDirectory ? resolve(path, filename) : path;

			// Skip files matching .c8ignore rules
			if (!rescan && ig && isIgnored(ig, fullPath, ignoreBaseDir)) {
				return;
			}

			// In project mode, key debounce/cooldown by the project root
			// so that a burst of changes to different files collapses
			// into a single full-project deploy within the debounce window.
			// In extension mode, key by the real path so a symlink alias and
			// its target (e.g. both reported by the startup poll) collapse
			// into one deploy instead of two concurrent ones.
			const debounceKey =
				projectMode && projectRoot ? projectRoot : realIdentity(fullPath);
			// A symlink found in a watched folder is never deployed: reject
			// it before it can replace the debounce timer of the real file
			// it aliases (same real-path key) and cancel that deploy.
			if (
				!projectMode &&
				isDirectory &&
				existsSync(fullPath) &&
				hasSymlinkBelow(path, fullPath)
			) {
				return;
			}
			// A rescan never postpones an already scheduled check.
			if (rescan && debounceTimers.has(debounceKey)) return;

			// Clear any pending debounce for this key and restart the timer.
			// This ensures we wait until the file system is quiet before reading.
			const existing = debounceTimers.get(debounceKey);
			if (existing) clearTimeout(existing);

			const fire = async (): Promise<void> => {
				debounceTimers.delete(debounceKey);

				// SIGINT may have fired between the timer being scheduled
				// and this callback running. Bail before doing any I/O.
				if (shuttingDown) return;

				// Within the cooldown, postpone rather than drop: a change
				// made right after a deploy must still be deployed. A
				// duplicate report is dropped by the content check below.
				const lastDeploy = recentlyDeployed.get(debounceKey);
				const remaining = lastDeploy
					? DEPLOY_COOLDOWN - (Date.now() - lastDeploy)
					: 0;
				if (remaining > 0) {
					debounceTimers.set(debounceKey, setTimeout(fire, remaining));
					return;
				}
				// A deployment of this key is still pending: keep the change
				// and re-check once it has finished.
				if (deployingKeys.has(debounceKey)) {
					debounceTimers.set(debounceKey, setTimeout(fire, DEBOUNCE_DELAY));
					return;
				}

				// Check if file still exists (might have been deleted).
				// In project mode, deletions are meaningful changes — the
				// project should be redeployed without the removed file.
				// The poll may already have reported this deletion: log it once.
				if (!projectMode && !existsSync(fullPath)) {
					if (!missingTargets.has(fullPath)) {
						missingTargets.add(fullPath);
						logger.info(
							`⚠️  File deleted, skipping: ${forText(basename(file))}`,
						);
					}
					return;
				}
				missingTargets.delete(fullPath);
				// A directory named like a resource (e.g. `models.bpmn/`) is
				// not a resource: its deploy would scan its files while the
				// claim hashes the directory, so it would drift forever.
				if (!projectMode) {
					try {
						if (statSync(fullPath).isDirectory()) return;
					} catch {
						return;
					}
				}

				// A symlink in a watched folder is not deployed, as in a
				// deploy scan; a watched path named explicitly may be one.
				// Checked right before the deploy: a file can turn into a
				// symlink during the debounce (e.g. a git checkout).
				if (!projectMode && isDirectory && hasSymlinkBelow(path, fullPath)) {
					return;
				}

				// Deduplicate by content: a delayed native event, or a poll
				// hit, for content already deployed (or present at startup)
				// deploys nothing.
				// Listing files can fail (e.g. .c8ignore became unreadable or
				// a directory): log it and keep watching, as for a failed deploy.
				if (projectMode && restartIfDeployResourcesAdded()) return;
				let ledgerFiles: string[];
				try {
					ledgerFiles =
						projectMode && projectRoot
							? projectFiles(projectRoot)
							: [realIdentity(fullPath)];
				} catch (error) {
					logger.error(
						`Failed to list files for ${projectMode ? "project" : basename(file)}`,
						normalizeToError(error, "Listing files failed"),
					);
					return;
				}
				// The same write as a failed attempt (a delayed duplicate
				// report) is not retried; saving again (new stat) is.
				// The stat-only stamp serves rescans alone: a named event
				// (an ordinary save) skips it, so a save does not stat every
				// project file once more on top of hashing it.
				const statStamp = rescanStatStamp(rescan, ledgerFiles, statStampOf);
				if (
					statStamp !== undefined &&
					quietRescanStats.get(debounceKey) === statStamp
				)
					return;
				quietRescanStats.delete(debounceKey);
				const stamp = stampOf(ledgerFiles);
				if (failedLedgerStamps.get(debounceKey) === stamp) {
					if (statStamp !== undefined)
						rememberQuiet(debounceKey, ledgerFiles, statStamp, stamp);
					return;
				}
				failedLedgerStamps.delete(debounceKey);
				const claimed = ledger.claim(debounceKey, ledgerFiles);
				if (!claimed) {
					if (statStamp !== undefined)
						rememberQuiet(debounceKey, ledgerFiles, statStamp, stamp);
					return;
				}

				logger.info(`\n🔄 Change detected: ${forText(basename(file))}`);
				recentlyDeployed.set(debounceKey, Date.now());

				// In project mode, deploy the entire project root instead
				// of the single changed file.
				const deployPaths =
					projectMode && projectRoot ? [projectRoot] : [fullPath];

				const ac = new AbortController();
				inflightDeploys.add(ac);
				deployingKeys.add(debounceKey);
				let deployed = false;
				let drifted = false;
				let lastSubmitted: Map<string, string> | undefined;
				try {
					deployed = await deployResources(deployPaths, {
						profile: ctx.profile,
						continueOnError: flags.force,
						continueOnUserError: true,
						signal: ac.signal,
						verbose: ctx.verbose,
						loadDeployAlways: serverSupportsExtensions,
						extensionList: effectiveExtensions,
						filterNotice: filterDeployNotice,
						onSubmitted: (submitted) => {
							lastSubmitted = submitted;
							drifted = submittedDiffers(
								claimed,
								submitted,
								realIdentity,
								isProjectMetadata,
							);
						},
					});
				} catch (error) {
					// `deployResources()` normally returns early when its signal
					// is aborted, so SIGINT cancellation is not expected to land
					// here. Keep this as a defensive fallback in case an
					// aborted deploy ever re-throws — and never log it as a
					// deploy failure, since the goodbye message is the
					// user-visible shutdown signal.
					if (ac.signal.aborted) return;
					logger.error(
						`Failed to deploy ${projectMode ? "project" : basename(file)}`,
						normalizeToError(error, "Deployment request failed"),
					);
				} finally {
					inflightDeploys.delete(ac);
					deployingKeys.delete(debounceKey);
					// Not deployed (thrown, or rendered and continued under
					// --force / INVALID_ARGUMENT): the same content must deploy
					// on the next report.
					// Content that differs from the claim (a save landed between
					// the claim and the deploy's read) is not what was recorded.
					// Deployed content other than the claim is recorded as
					// submitted, so the recheck below skips it if still on disk.
					quietRescanStats.delete(debounceKey);
					if (!deployed) ledger.forget(debounceKey);
					else if (drifted && lastSubmitted)
						ledger.recordSubmitted(
							debounceKey,
							claimed,
							lastSubmitted,
							realIdentity,
						);
					if (!deployed && !ac.signal.aborted) {
						failedLedgerStamps.set(debounceKey, stamp);
					}
					// An edit reported while the deploy was pending (e.g.
					// restoring the claimed content) was dropped as a duplicate
					// of the claim: re-check the files on disk now, unless a
					// newer report is already scheduled.
					if (
						deployed &&
						drifted &&
						!shuttingDown &&
						!debounceTimers.has(debounceKey)
					) {
						debounceTimers.set(debounceKey, setTimeout(fire, DEBOUNCE_DELAY));
					}
				}
			};
			debounceTimers.set(debounceKey, setTimeout(fire, DEBOUNCE_DELAY));
		};
		listeners.set(path, listener);

		const watcher = watchWithRetry(
			path,
			{ recursive: isDirectory },
			listener,
			() => {
				if (descriptorMode && projectRoot) {
					// Treat every selected file as changed, so edits made while
					// the watch was down are redeployed after re-resolution.
					for (const rel of selected) pendingChanges.add(rel);
					pendingChanges.add(CAMUNDA_PROJECT_FILE);
					scheduleDescriptorModeChange(projectRoot, DEBOUNCE_DELAY);
					return;
				}
				void reconcileAfterRecovery(
					projectMode && projectRoot ? projectRoot : path,
				);
			},
		);

		return watcher;
	});

	// Editors often save by replacing the file (write a temp file, then
	// rename). On some platforms (Linux with Node 22) the recursive watcher
	// then stops reporting later changes to that path, so the descriptor
	// is also polled by path, which survives replacement. Events from both
	// sources collapse in the debounce window.
	const descriptorFile =
		descriptorMode && projectRoot
			? join(projectRoot, CAMUNDA_PROJECT_FILE)
			: null;
	let descriptorPoll: ReturnType<typeof setInterval> | undefined;
	if (descriptorFile && projectRoot) {
		const root = projectRoot;
		// Change detection only (stat polling): never decides the selection.
		// The baseline is taken synchronously, before the check below reads
		// the descriptor, so a change landing after that read is always seen
		// by the next poll. (`fs.watchFile` takes its baseline asynchronously,
		// and on macOS FSEvents may not report a change made just after the
		// watch is armed, so a startup edit could be lost.)
		let lastFingerprint = descriptorFingerprint(descriptorFile);
		descriptorPoll = setInterval(() => {
			const current = descriptorFingerprint(descriptorFile);
			if (current === lastFingerprint) return;
			lastFingerprint = current;
			pendingChanges.add(CAMUNDA_PROJECT_FILE);
			scheduleDescriptorModeChange(root, DEBOUNCE_DELAY);
		}, 250);
		// The startup decisions used the descriptor read while finding the
		// project root. Now that changes are observed, check once whether it
		// changed in between (edited, removed or broken): if so, resolve it
		// again through the normal change path.
		let unchanged = false;
		try {
			unchanged =
				JSON.stringify(readProjectDescriptor(root)) ===
				JSON.stringify(startupDescriptor);
		} catch {
			unchanged = false;
		}
		if (!unchanged) {
			pendingChanges.add(CAMUNDA_PROJECT_FILE);
			scheduleDescriptorModeChange(root, DEBOUNCE_DELAY);
		}
	}

	// Startup reconcile: see the snapshot above. Started right after the
	// watch is armed, it rescans once immediately (a change made between
	// the snapshot and arming is reported even if no native event comes),
	// then polls for STARTUP_RECONCILE_MS while the watch backend may not
	// be delivering events yet. It only detects changes and routes them
	// through the normal listener; the debounce and the content ledger
	// collapse a poll hit and a native event for the same change into one
	// deploy. The duration is a safety net, not a correctness signal.
	const startDiscovery = (): void => {
		if (!descriptorMode || !projectRoot || discovering) return;
		// Re-match the patterns in the background; the next scan then
		// includes newly created matching files.
		const root = projectRoot;
		discovering = true;
		const discoveryAc = new AbortController();
		discoveryAbort = discoveryAc;
		resolveDeployResources(root, resolvedPatterns, {
			signal: discoveryAc.signal,
			onWarning: onSelectionWarning,
		})
			.then((files) => {
				discoveredSelection = files;
				discoveryFailureReported = false;
			})
			.catch(() => {
				// Invalid or empty selection (e.g. a new dangling symlink
				// whose native event was missed): route it once through the
				// change path, which reports it and stops without --force.
				if (
					discoveryAc.signal.aborted ||
					shuttingDown ||
					discoveryFailureReported
				) {
					return;
				}
				discoveryFailureReported = true;
				scheduleDescriptorModeChange(root, DEBOUNCE_DELAY);
			})
			.finally(() => {
				discovering = false;
				if (discoveryAbort === discoveryAc) discoveryAbort = undefined;
			});
	};
	const reconcileStarted = Date.now();
	// Test hook: C8CTL_WATCH_NO_RECONCILE=1 turns polling off so tests can
	// exercise the native-event path on its own.
	const reconcileDisabled = process.env.C8CTL_WATCH_NO_RECONCILE === "1";
	const startupReconcilers = [...startupSnapshots].flatMap(
		([path, baseline], index) => {
			const listener = listeners.get(path);
			if (!listener || reconcileDisabled) return [];
			return [
				startStartupReconcile({
					baseline,
					scan: () =>
						snapshotWatchedFilesAsync(
							path,
							Date.now() - reconcileStarted >= STARTUP_RECONCILE_MS,
						),
					fingerprintOf: watchedFileFingerprint,
					beforeScan: index === 0 ? startDiscovery : undefined,
					onChange: (file) => {
						if (shuttingDown) return;
						// A poll hit for a replaced single file: follow the new
						// file, as the native `rename` event would.
						if (file === path) rearmIfReplaced.get(path)?.();
						if (descriptorMode && projectRoot) {
							// Only a file already in the selection can be a
							// duplicate: a new name (e.g. an alias of a selected
							// file) must still re-resolve the selection.
							const rel = relative(projectRoot, file).split(sep).join("/");
							const identity = identityOf(file, "");
							const deployed = deployedFingerprints.get(identity);
							if (
								selected.includes(rel) &&
								deployed !== undefined &&
								deployed === contentHash(identity)
							) {
								return;
							}
						}
						listener(
							"change",
							file === path ? basename(file) : relative(path, file),
						);
					},
					intervalMs: STARTUP_RECONCILE_INTERVAL_MS,
					durationMs: STARTUP_RECONCILE_MS,
					// Keep polling by path afterwards: a file replaced by a
					// save (temp file + rename) can drop out of the native
					// watch (Linux, Node 22), so later saves produce no event.
					steadyIntervalMs: STEADY_RECONCILE_INTERVAL_MS,
				}),
			];
		},
	);

	// Block until SIGINT, then close watchers, cancel any pending debounced
	// deploys, abort any in-flight HTTP deploys, and resolve so the handler
	// returns naturally. The framework treats this as `{ kind: "never" }`
	// and the process exits with code 0.
	//
	// We deliberately do NOT call `process.exit()` here:
	// - `shuttingDown = true` short-circuits any debounce callback that fires
	//   between SIGINT and this synchronous block.
	// - `clearTimeout(...)` cancels any timer that hasn't fired yet.
	// - `ac.abort()` cancels the underlying SDK CancelablePromise for any
	//   deploy currently waiting on the network — those callsites detect
	//   `signal.aborted` and swallow the AbortError instead of logging.
	// Together these drain the event loop within one tick, so the framework
	// can return naturally and own the exit code.
	await new Promise<void>((resolveSignal, rejectSignal) => {
		const shutdown = () => {
			shuttingDown = true;
			for (const w of watchers) w.close();
			for (const timer of retryTimers) clearTimeout(timer);
			retryTimers.clear();
			if (descriptorPoll) clearInterval(descriptorPoll);
			for (const reconciler of startupReconcilers) reconciler.stop();
			snapshotAbort.abort();
			discoveryAbort?.abort();
			discoveryAbort = undefined;
			for (const timer of debounceTimers.values()) clearTimeout(timer);
			debounceTimers.clear();
			for (const ac of inflightDeploys) ac.abort();
			inflightDeploys.clear();
		};
		const onSigint = () => {
			logger.info("\n\n🍹 - bottoms up.");
			shutdown();
			resolveSignal();
		};
		failWatch = (error) => {
			process.off("SIGINT", onSigint);
			shutdown();
			rejectSignal(error);
		};
		process.once("SIGINT", onSigint);

		// Emit the readiness banner ONLY AFTER both the fs watchers and the
		// SIGINT handler are registered. Tests poll the "Watching for
		// changes" line as a readiness signal before dropping a file or
		// sending SIGINT; emitting it earlier (before fs.watch() returns)
		// races the file-system watcher registration on slow CI runners
		// (fs.watch backends differ per platform — inotify on Linux,
		// FSEvents on macOS, ReadDirectoryChangesW on Windows) and the
		// file event is silently lost.
		logger.info(
			`👁️  Watching for changes in: ${forText(resolvedPaths.join(", "))}`,
		);
		if (descriptorMode) {
			logger.info(
				`📋 Monitoring ${selected.length} resource(s) selected by "deployResources" in camunda.json`,
			);
		} else {
			logger.info(
				`📋 Monitoring extensions: ${effectiveExtensions.join(", ")}`,
			);
		}
		if (projectMode && projectRoot) {
			logger.info(
				`📦 Project mode: deploying all resources from ${forText(projectRoot)}`,
			);
		}
		if (flags.force) {
			logger.info(
				"🔒 Force mode: will continue watching after deployment errors",
			);
		}
		logger.info("Press Ctrl+C to stop watching\n");
	});

	return { kind: "never" };
});

/** How often a watch that failed on a bad entry is retried. */
const WATCH_RETRY_MS = 500;

/**
 * How long, after arming the watch, the startup stat poll keeps
 * reconciling against the pre-arm snapshot, and how often it polls.
 * Safety-net durations: the poll exists because FSEvents (macOS) may not
 * deliver events for a change made right after fs.watch() returns.
 */
const STARTUP_RECONCILE_MS = 5000;
const STARTUP_RECONCILE_INTERVAL_MS = 250;

/**
 * After the startup window, the watched files are still polled by path at
 * this rate, so saves that replace a file (vim, JetBrains safe write) are
 * deployed even when the native watch stopped reporting that file.
 */
const STEADY_RECONCILE_INTERVAL_MS = 1000;

/**
 * Stat fingerprint of the descriptor (and of the link itself, so a dangling
 * symlink differs from a missing file). Never reads the content: the
 * descriptor is read only by the resolution it triggers.
 */
function descriptorFingerprint(path: string): string {
	const part = (stats: BigIntStats | undefined) =>
		stats
			? `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
			: "-";
	// A stat can still throw (symlink loop, permission denied, ...). Map the
	// error to a token so the poll never crashes and the change is still seen.
	const safe = (read: () => BigIntStats | undefined) => {
		try {
			return part(read());
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? String(error.code) : "?";
			return `err:${code}`;
		}
	};
	return [
		safe(() => lstatSync(path, { bigint: true, throwIfNoEntry: false })),
		safe(() => statSync(path, { bigint: true, throwIfNoEntry: false })),
	].join("|");
}

/**
 * Startup-snapshot fingerprint of a watched file: its stat fingerprint plus
 * a content hash, because stat alone misses a same-size rewrite within one
 * timestamp tick.
 */
function watchedFileFingerprint(path: string): string {
	return `${descriptorFingerprint(path)}|${contentHash(path)}`;
}

/** Async `watchedFileFingerprint` (content read off the sync path). */
async function watchedFileFingerprintAsync(
	path: string,
	signal?: AbortSignal,
): Promise<string> {
	return `${descriptorFingerprint(path)}|${await contentHashAsync(path, signal)}`;
}

/** Files read and hashed at once by the startup poll. */
const SNAPSHOT_CONCURRENCY = 4;

/** Real path of `path` (itself if it cannot be resolved). */
function realIdentity(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Whether `file`, or any directory between `root` (exclusive) and it, is a
 * symlink. A path that cannot be checked counts as one (fail closed). The
 * explicitly watched `root` itself may be a symlink.
 */
function hasSymlinkBelow(root: string, file: string): boolean {
	const rel = relative(root, file);
	if (
		rel === "" ||
		rel === ".." ||
		rel.startsWith(`..${sep}`) ||
		isAbsolute(rel)
	)
		return true;
	let current = root;
	for (const part of rel.split(sep)) {
		current = join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return true;
		}
	}
	return false;
}
