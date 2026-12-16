/**
 * Deterministic startup and duplicate suppression for `c8 watch`.
 *
 * Kept test-visible (not in `commands/helpers/`) so the startup ordering
 * and the content-hash deduplication can be unit-tested with fake timers
 * in both watch modes: native events, and the stat polling used while a
 * native backend (macOS FSEvents) may not deliver events yet.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

/**
 * SHA-256 of a file's content: `-` for a missing file, `err:<code>` for a
 * file that cannot be read (directory, permission denied, symlink loop).
 */
export function contentHash(path: string): string {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "?";
		return code === "ENOENT" ? "-" : `err:${code}`;
	}
}

/** Async `contentHash`: reads off the main thread's synchronous path. */
export async function contentHashAsync(
	path: string,
	signal?: AbortSignal,
): Promise<string> {
	try {
		return createHash("sha256")
			.update(await readFile(path, { signal }))
			.digest("hex");
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "?";
		return code === "ENOENT" ? "-" : `err:${code}`;
	}
}

/**
 * Map `items` through `fn` with at most `limit` calls in flight, keeping
 * the input order. Once `signal` is aborted no further item is started
 * (items already in flight finish or observe the signal themselves).
 */
export async function mapBounded<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	const queue = items.entries();
	const worker = async (): Promise<void> => {
		for (const [index, item] of queue) {
			if (signal?.aborted) return;
			out[index] = await fn(item);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker),
	);
	return out;
}

/**
 * Whether the content a deploy actually submitted (path → SHA-256 of the
 * exact buffers sent) differs from the content that was claimed before
 * it. Paths are compared after `normalize` (e.g. real path). Both
 * directions count: a submitted file outside the claim, and a claimed file
 * that was not submitted (e.g. removed before collection, then restored).
 * Claimed files for which `isMetadata` holds (e.g. camunda.json, read but
 * never submitted as a resource) are not expected in the submission.
 * A difference means the recorded fingerprint does not describe what was
 * deployed.
 */
export function submittedDiffers(
	claimed: ReadonlyMap<string, string>,
	submitted: ReadonlyMap<string, string>,
	normalize: (path: string) => string = (path) => path,
	isMetadata: (path: string) => boolean = () => false,
): boolean {
	const byKey = new Map<string, string>();
	for (const [path, hash] of claimed) byKey.set(normalize(path), hash);
	const seen = new Set<string>();
	for (const [path, hash] of submitted) {
		const key = normalize(path);
		const expected = byKey.get(key);
		if (expected === undefined || expected !== hash) return true;
		seen.add(key);
	}
	for (const [path] of claimed) {
		if (isMetadata(path)) continue;
		if (!seen.has(normalize(path))) return true;
	}
	return false;
}

/**
 * Content of the files a deploy under one key (a file, or a project root)
 * would send, as of the last deploy or the startup baseline. A change
 * report (native event or poll hit) whose content equals the recorded one
 * is a duplicate and deploys nothing.
 */
export class DeployLedger {
	readonly #recorded = new Map<string, string>();
	readonly #hash: (path: string) => string;

	constructor(hash: (path: string) => string = contentHash) {
		this.#hash = hash;
	}

	/** Content hash of every file in the set. */
	hashes(files: Iterable<string>): Map<string, string> {
		return new Map(
			[...new Set(files)].sort().map((file) => [file, this.#hash(file)]),
		);
	}

	/** Combined fingerprint of a file set (paths and contents). */
	fingerprint(files: Iterable<string>): string {
		return DeployLedger.#combine(this.hashes(files));
	}

	static #combine(hashes: ReadonlyMap<string, string>): string {
		return [...hashes].map(([file, hash]) => `${file}\0${hash}`).join("\n");
	}

	/**
	 * Record the current content of `files` under `key` (startup baseline,
	 * or before a forced redeploy). Returns the recorded hashes, so the
	 * caller can check them against what the deploy actually submitted.
	 */
	record(key: string, files: Iterable<string>): Map<string, string> {
		const hashes = this.hashes(files);
		this.#recorded.set(key, DeployLedger.#combine(hashes));
		return hashes;
	}

	/**
	 * Whether `files` differ from what is recorded under `key`. If they do,
	 * the new content is recorded and its hashes are returned (check them
	 * against what the deploy submitted); `null` means a duplicate.
	 */
	claim(key: string, files: Iterable<string>): Map<string, string> | null {
		const hashes = this.hashes(files);
		const fingerprint = DeployLedger.#combine(hashes);
		if (this.#recorded.get(key) === fingerprint) return null;
		this.#recorded.set(key, fingerprint);
		return hashes;
	}

	/**
	 * Record what a successful deploy actually submitted under `key`, when it
	 * differs from the claim (a save landed between the claim and the read).
	 * Each claimed file takes its submitted hash; claimed files that were not
	 * submitted (project metadata) keep their claimed hash, and submitted
	 * files that were never claimed are added. A later claim of the content
	 * still on disk is then a duplicate, while any other content (e.g. an
	 * undo back to the claim) deploys.
	 */
	recordSubmitted(
		key: string,
		claimed: ReadonlyMap<string, string>,
		submitted: ReadonlyMap<string, string>,
		normalize: (path: string) => string = (path) => path,
	): void {
		const byKey = new Map<string, [string, string]>();
		for (const [path, hash] of submitted) {
			byKey.set(normalize(path), [path, hash]);
		}
		const hashes = new Map<string, string>();
		for (const [path, hash] of claimed) {
			const norm = normalize(path);
			const sent = byKey.get(norm);
			hashes.set(path, sent ? sent[1] : hash);
			byKey.delete(norm);
		}
		for (const [path, hash] of byKey.values()) hashes.set(path, hash);
		const sorted = new Map(
			[...hashes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		);
		this.#recorded.set(key, DeployLedger.#combine(sorted));
	}

	/** Drop the record for `key` (e.g. after a failed deploy, so a retry deploys). */
	forget(key: string): void {
		this.#recorded.delete(key);
	}
}

export interface StartupReconcileOptions {
	/**
	 * The snapshot taken BEFORE the native watch was attached (file →
	 * stat fingerprint).
	 */
	baseline: Map<string, string>;
	/**
	 * Take a fresh snapshot of the watched files. May be asynchronous (so
	 * hashing large files does not block the event loop); a tick never
	 * starts while the previous scan is still running.
	 */
	scan: () => Map<string, string> | Promise<Map<string, string>>;
	/** Current fingerprint of a file that left the snapshot. */
	fingerprintOf: (file: string) => string;
	/** Called for every file whose fingerprint differs from the last scan. */
	onChange: (file: string) => void;
	/** Called before every scan (e.g. to start background discovery). */
	beforeScan?: () => void;
	intervalMs: number;
	durationMs: number;
	/**
	 * If set, keep polling at this (slower) interval after `durationMs`
	 * instead of stopping. Native watches can silently stop reporting a
	 * file that an editor replaced (temp file + rename, e.g. vim or
	 * JetBrains safe write; Linux with Node 22), so a steady path poll
	 * is the only reliable way to see later saves of that file.
	 */
	steadyIntervalMs?: number;
}

/**
 * Start reconciling against the pre-attach baseline. Call it right AFTER
 * attaching the native watch: it rescans once synchronously, so a change
 * made between the baseline and the attach is reported even if its native
 * event never comes, then keeps polling for `durationMs` while the native
 * backend may still be starting. Reports are change detection only; the
 * caller deduplicates them against native events (debounce + ledger).
 */
export function startStartupReconcile(options: StartupReconcileOptions): {
	stop: () => void;
} {
	let previous = options.baseline;
	let timer: ReturnType<typeof setInterval> | undefined;
	let stopped = false;
	const started = Date.now();
	const stop = () => {
		stopped = true;
		if (timer) clearInterval(timer);
		timer = undefined;
	};
	let scanning = false;
	const tick = () => {
		if (stopped || scanning) return;
		options.beforeScan?.();
		const result = options.scan();
		if (result instanceof Map) {
			compare(result);
			return;
		}
		scanning = true;
		result
			.then(compare, () => {
				// A failed scan reports nothing; the next tick rescans.
			})
			.finally(() => {
				scanning = false;
			});
	};
	const compare = (current: Map<string, string>) => {
		if (stopped) return;
		const changed = new Set<string>();
		for (const [file, fingerprint] of current) {
			if (previous.get(file) !== fingerprint) changed.add(file);
		}
		for (const [file, fingerprint] of previous) {
			if (!current.has(file) && options.fingerprintOf(file) !== fingerprint) {
				changed.add(file);
			}
		}
		previous = current;
		for (const file of changed) {
			if (stopped) return;
			options.onChange(file);
		}
		if (Date.now() - started >= options.durationMs) enterSteady();
	};
	let steady = false;
	const enterSteady = () => {
		if (stopped || steady) return;
		if (options.steadyIntervalMs === undefined) {
			stop();
			return;
		}
		steady = true;
		if (timer) clearInterval(timer);
		timer = setInterval(tick, options.steadyIntervalMs);
	};
	tick();
	// Check the deadline on every interval tick too: a scan that keeps
	// failing never reaches compare(), and must not poll past durationMs.
	// Skip if the initial scan already entered steady mode: a second
	// interval would overwrite (and leak) the steady timer.
	if (!stopped && !steady)
		timer = setInterval(() => {
			if (Date.now() - started >= options.durationMs) enterSteady();
			else tick();
		}, options.intervalMs);
	return { stop };
}

/**
 * The stat-only stamp of a ledger's files, computed only for a rescan (an
 * event without a filename). The quiet-rescan cache is its sole reader, so
 * a named event (an ordinary save) skips the extra stat pass over every
 * project file and gets `undefined`.
 */
export function rescanStatStamp(
	rescan: boolean,
	files: readonly string[],
	statStampOf: (files: readonly string[]) => string,
): string | undefined {
	return rescan ? statStampOf(files) : undefined;
}
