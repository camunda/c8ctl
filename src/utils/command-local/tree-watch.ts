/**
 * A recursive directory watch built from one non-recursive `fs.watch` per
 * folder, so that each bad entry (a symlink loop, a folder the user cannot
 * read) is reported and retried on its own while the rest of the tree stays
 * watched (#929).
 *
 * Node's own recursive watch on Linux (lib/internal/fs/recursive_watch.js)
 * cannot be relied on for this: on Node 22 a bad entry stops the scan
 * silently (the error is emitted before a listener exists and swallowed),
 * and on Node 24 a bad entry that appears while watching is thrown from an
 * fs event handler, which ends the process.
 */

import {
	type FSWatcher,
	readdirSync,
	realpathSync,
	statSync,
	watch,
} from "node:fs";
import { join, relative, sep } from "node:path";

export interface TreeWatchHooks {
	/** A path inside the tree cannot be watched; called once per path until it is fixed. */
	onBadEntry: (path: string, error: unknown) => void;
	/** Every bad entry reported so far was fixed (or removed). */
	onHealthy: () => void;
	/** A folder watcher failed after it was armed. */
	onWatcherError?: (path: string, error: unknown) => void;
}

export interface TreeWatchOptions {
	/** How often bad entries are retried. */
	retryMs: number;
	/** Injected for tests; defaults to `fs.watch`. */
	watchFn?: (
		path: string,
		listener: (eventType: string, filename: string | Buffer | null) => void,
	) => FSWatcher;
}

/** Whether `c8 watch` uses {@link watchTree} instead of a recursive `fs.watch` on this platform. */
export function usesTreeWatch(
	platform: NodeJS.Platform = process.platform,
): boolean {
	// macOS (FSEvents) and Windows watch recursively in the OS; elsewhere
	// Node walks the tree in JavaScript, with the problems described above.
	return platform !== "darwin" && platform !== "win32";
}

function errorCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error
		? String(error.code)
		: undefined;
}

/**
 * Watch `root` and everything below it. `listener` receives events with
 * `filename` relative to `root`, like `fs.watch(root, { recursive: true })`.
 * Fails (throws) only when `root` itself cannot be watched.
 */
export function watchTree(
	root: string,
	listener: (eventType: string, filename: string | null) => void,
	hooks: TreeWatchHooks,
	options: TreeWatchOptions,
): { close: () => void } {
	const watchFn =
		options.watchFn ??
		((path: string, l: (e: string, f: string | Buffer | null) => void) =>
			watch(path, l));
	/** Watched folder path → its watcher. */
	const watchers = new Map<string, FSWatcher>();
	/** Real paths of watched folders, so a symlink cycle is walked once. */
	const realDirs = new Map<string, string>();
	/** Bad entries waiting for a retry. */
	const bad = new Set<string>();
	let hadBad = false;
	let closed = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	const emit = (eventType: string, path: string): void => {
		if (closed) return;
		listener(eventType, relative(root, path));
	};

	const markBad = (path: string, error: unknown): void => {
		if (bad.has(path)) return;
		bad.add(path);
		hadBad = true;
		hooks.onBadEntry(path, error);
		scheduleRetry();
	};

	const unwatchBelow = (path: string): void => {
		for (const [dir, w] of watchers) {
			if (dir === root) continue;
			if (dir === path || dir.startsWith(path + sep)) {
				w.close();
				watchers.delete(dir);
				realDirs.delete(dir);
			}
		}
		for (const p of bad) {
			if (p === path || p.startsWith(path + sep)) bad.delete(p);
		}
	};

	/**
	 * Inspect one entry: watch it if it is a folder (also through a symlink),
	 * and report it if it cannot be resolved or watched. `announce` emits an
	 * event for every file found, for folders that appeared while watching.
	 */
	const addEntry = (path: string, announce: boolean): void => {
		if (closed) return;
		let isDir: boolean;
		try {
			isDir = statSync(path).isDirectory();
		} catch (error) {
			const code = errorCode(error);
			// Gone, or a dangling symlink: nothing to watch.
			if (code === "ENOENT" || code === "ENOTDIR") {
				bad.delete(path);
				return;
			}
			markBad(path, error);
			return;
		}
		if (!isDir) {
			bad.delete(path);
			if (announce) emit("rename", path);
			return;
		}
		addDir(path, announce);
	};

	const addDir = (dir: string, announce: boolean): void => {
		if (closed || watchers.has(dir)) return;
		let real: string;
		try {
			real = realpathSync(dir);
		} catch (error) {
			if (dir === root) throw error;
			markBad(dir, error);
			return;
		}
		// A symlink back into the tree: its content is already watched.
		for (const r of realDirs.values()) if (r === real) return;
		let watcher: FSWatcher;
		try {
			watcher = watchFn(dir, (eventType, filename) =>
				onEvent(dir, eventType, filename),
			);
		} catch (error) {
			if (dir === root) throw error;
			markBad(dir, error);
			return;
		}
		watcher.on("error", (error) => {
			watcher.close();
			if (watchers.get(dir) === watcher) {
				watchers.delete(dir);
				realDirs.delete(dir);
			}
			if (dir === root) {
				hooks.onWatcherError?.(dir, error);
				return;
			}
			// A removed folder ends its watcher; anything else is retried.
			const code = errorCode(error);
			if (code !== "ENOENT" && code !== "EPERM") markBad(dir, error);
			else scheduleRetry();
		});
		watchers.set(dir, watcher);
		realDirs.set(dir, real);
		bad.delete(dir);
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch (error) {
			if (dir === root) throw error;
			watcher.close();
			watchers.delete(dir);
			realDirs.delete(dir);
			markBad(dir, error);
			return;
		}
		for (const name of entries) addEntry(join(dir, name), announce);
	};

	const onEvent = (
		dir: string,
		eventType: string,
		filename: string | Buffer | null,
	): void => {
		if (closed) return;
		if (filename === null || filename === undefined) {
			emit(eventType, dir);
			return;
		}
		const path = join(dir, filename.toString());
		emit(eventType, path);
		if (watchers.has(path) || bad.has(path)) {
			// A watched folder that was removed or replaced, or a bad entry
			// that changed: look at it again.
			let exists = true;
			try {
				statSync(path);
			} catch {
				exists = false;
			}
			if (!exists || bad.has(path)) {
				unwatchBelow(path);
				addEntry(path, true);
				checkHealthy();
			}
			return;
		}
		addEntry(path, true);
	};

	const checkHealthy = (): void => {
		if (closed || bad.size > 0 || !hadBad) return;
		hadBad = false;
		hooks.onHealthy();
	};

	function scheduleRetry(): void {
		if (closed || retryTimer) return;
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			if (closed) return;
			for (const path of [...bad]) {
				bad.delete(path);
				addEntry(path, true);
			}
			// Folders whose watcher ended may have been recreated.
			for (const dir of [...watchers.keys()]) {
				try {
					for (const name of readdirSync(dir)) {
						const child = join(dir, name);
						if (!watchers.has(child) && !bad.has(child)) {
							try {
								if (statSync(child).isDirectory()) addEntry(child, true);
							} catch {
								// Reported by the retry above or by an event.
							}
						}
					}
				} catch {
					// The folder is gone; its parent's event handles it.
				}
			}
			if (bad.size > 0) scheduleRetry();
			else checkHealthy();
		}, options.retryMs);
	}

	addDir(root, false);

	return {
		close: () => {
			closed = true;
			if (retryTimer) clearTimeout(retryTimer);
			for (const w of watchers.values()) w.close();
			watchers.clear();
		},
	};
}
