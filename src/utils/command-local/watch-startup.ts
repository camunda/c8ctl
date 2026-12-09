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

	/** Combined fingerprint of a file set (paths and contents). */
	fingerprint(files: Iterable<string>): string {
		return [...new Set(files)]
			.sort()
			.map((file) => `${file}\0${this.#hash(file)}`)
			.join("\n");
	}

	/** Record the current content of `files` under `key` (startup baseline). */
	record(key: string, files: Iterable<string>): void {
		this.#recorded.set(key, this.fingerprint(files));
	}

	/**
	 * Whether `files` differ from what is recorded under `key`. If they do,
	 * the new content is recorded, so a later report of the same content is
	 * a duplicate.
	 */
	claim(key: string, files: Iterable<string>): boolean {
		const fingerprint = this.fingerprint(files);
		if (this.#recorded.get(key) === fingerprint) return false;
		this.#recorded.set(key, fingerprint);
		return true;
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
	/** Take a fresh snapshot of the watched files. */
	scan: () => Map<string, string>;
	/** Current fingerprint of a file that left the snapshot. */
	fingerprintOf: (file: string) => string;
	/** Called for every file whose fingerprint differs from the last scan. */
	onChange: (file: string) => void;
	/** Called before every scan (e.g. to start background discovery). */
	beforeScan?: () => void;
	intervalMs: number;
	durationMs: number;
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
	const tick = () => {
		if (stopped) return;
		options.beforeScan?.();
		const current = options.scan();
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
		if (Date.now() - started >= options.durationMs) stop();
	};
	tick();
	if (!stopped) timer = setInterval(tick, options.intervalMs);
	return { stop };
}
