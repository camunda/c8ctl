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
	lstatSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
	watch,
} from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	sep,
} from "node:path";
import { watchLimitError } from "./watch-constants.ts";

/**
 * Resolve `path` component by component, following every symlink (the
 * path's own and its folders'), and return the existing folder and the name
 * in it of the first component that does not exist (or that is a file
 * where a folder is needed). `undefined` when the
 * path resolves fully, loops, or cannot be read.
 */
const isDirectory = (path: string): boolean => {
	try {
		return lstatSync(path).isDirectory();
	} catch {
		return true;
	}
};

const splitPath = (path: string): string[] =>
	path.split(/[\\/]+/).filter((c) => c !== "" && c !== ".");

export const findMissing = (
	path: string,
): { folder: string; name: string } | undefined => {
	// Components are kept as written: `..` is applied only once the symlinks
	// before it are followed (`links/sub/../x` with `sub -> ext/shared` is
	// `ext/x`), as the OS does.
	const abs = isAbsolute(path) ? path : join(process.cwd(), path);
	let cur = parse(abs).root;
	let rest = splitPath(abs.slice(cur.length));
	for (let hops = 0; hops < 40; ) {
		const name = rest.shift();
		if (name === undefined) return undefined;
		if (name === "..") {
			cur = dirname(cur);
			continue;
		}
		const next = join(cur, name);
		let isLink: boolean;
		try {
			isLink = lstatSync(next).isSymbolicLink();
		} catch (error) {
			const code = errorCode(error);
			// `cur` exists but is not a folder (a file where a folder should
			// be): it is what has to be replaced, so watch its parent for it.
			// POSIX reports this as ENOTDIR; Windows reports ENOENT.
			const notDir =
				code === "ENOTDIR" ||
				(code === "ENOENT" && cur !== parse(cur).root && !isDirectory(cur));
			if (!notDir && code === "ENOENT") return { folder: cur, name };
			if (notDir && cur !== parse(cur).root)
				return { folder: dirname(cur), name: basename(cur) };
			return undefined;
		}
		if (!isLink) {
			cur = next;
			continue;
		}
		hops++;
		let link: string;
		try {
			link = readlinkSync(next);
		} catch {
			return undefined;
		}
		if (isAbsolute(link)) {
			cur = parse(link).root;
			rest = [...splitPath(link.slice(cur.length)), ...rest];
		} else {
			rest = [...splitPath(link), ...rest];
		}
	}
	return undefined;
};

/**
 * What a symlinked entry currently points at: its real path and the
 * identity (inode and birth time) of the folder watched for it, or where
 * its target is missing. A change means the watch is stale.
 */
const linkSignature = (path: string, isDir: boolean): string => {
	try {
		const real = realpathSync(path);
		const s = statSync(isDir ? real : dirname(real));
		return `${real}|${s.dev}:${s.ino}:${s.birthtimeMs}`;
	} catch {
		return `missing|${JSON.stringify(findMissing(path) ?? null)}`;
	}
};

export interface TreeWatchHooks {
	/** A path inside the tree cannot be watched; called once per path until it is fixed. */
	onBadEntry: (path: string, error: unknown) => void;
	/** Every bad entry reported so far was fixed (or removed). */
	onHealthy: () => void;
	/** A folder watcher failed after it was armed. */
	onWatcherError?: (path: string, error: unknown) => void;
	/**
	 * A system limit (ENOSPC, EMFILE, ENFILE) was hit while watching: the
	 * error carries a hint on how to raise it. The tree watch is closed;
	 * nothing is retried. During the first walk the error is thrown instead.
	 */
	onLimit?: (error: Error) => void;
}

export interface TreeWatchOptions {
	/** How often bad entries are retried. */
	retryMs: number;
	/** How often symlinked entries are checked for a changed target; defaults to `retryMs`. */
	pollMs?: number;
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
 * Whether an event from a watcher on `watchedDir` is about the watched
 * folder itself being removed or moved away. inotify then reports the
 * folder's own name as `filename` (and the watcher stops), which looks like
 * a child of that name, so check that no such child exists. A folder
 * removed and recreated often gets the same inode number back, so the
 * inode alone cannot tell that the folder was replaced.
 */
function isSelfEvent(
	watchedDir: string,
	filename: string | Buffer | null,
): boolean {
	if (filename === null || filename.toString() !== basename(watchedDir))
		return false;
	try {
		lstatSync(join(watchedDir, filename.toString()));
		return false;
	} catch {
		return true;
	}
}

/**
 * Watch `root` and everything below it. `listener` receives events with
 * `filename` relative to `root`, like `fs.watch(root, { recursive: true })`.
 * Fails (throws) when `root` itself cannot be watched, or on a system
 * limit during the first walk (with a hint, see `watchLimitError`).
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
	/** Real paths of watched folders, so a symlink cycle is not followed. */
	const realDirs = new Map<string, string>();
	/** Inode of each watched folder, to notice a folder replaced under the same name. */
	const dirInodes = new Map<string, number>();
	/**
	 * Folder symlinks → a watcher on the parent of their target, filtered to
	 * the target's name. A target folder removed and recreated within one
	 * timestamp tick can get its inode and birth time back, and a child named
	 * like the alias hides the self-event, so neither the folder's own
	 * watcher nor the timer can see the replacement; the parent always
	 * reports the folder's own removal or rename.
	 */
	const targetParentWatchers = new Map<string, FSWatcher>();
	/** Stop watching the folder `dir` (and the parent of its target). */
	const forgetDir = (dir: string): void => {
		watchers.get(dir)?.close();
		watchers.delete(dir);
		realDirs.delete(dir);
		dirInodes.delete(dir);
		targetParentWatchers.get(dir)?.close();
		targetParentWatchers.delete(dir);
	};
	/** File symlinks → the watchers on their target, which may be outside the tree. */
	const linkWatchers = new Map<string, { close: () => void }>();
	/** Bad entries waiting for a retry. */
	const bad = new Set<string>();
	/** Entries whose watcher ended (e.g. removed), looked at once more on the next retry. */
	const ended = new Set<string>();
	/** Bad entries already reported, kept across failed retries so each is reported once. */
	const reported = new Set<string>();
	let hadBad = false;
	let closed = false;
	let armed = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	const emit = (eventType: string, path: string): void => {
		if (closed) return;
		listener(eventType, relative(root, path));
	};

	const markBad = (path: string, error: unknown): void => {
		// A system limit is not a bad entry: nothing in the tree can be
		// fixed, and every retry would hit it again. Fail instead.
		const limitError = watchLimitError(error);
		if (limitError) {
			if (!armed) throw limitError;
			close();
			hooks.onLimit?.(limitError);
			return;
		}
		bad.add(path);
		hadBad = true;
		if (!reported.has(path)) {
			reported.add(path);
			hooks.onBadEntry(path, error);
		}
		scheduleRetry();
	};

	const clearBad = (path: string): void => {
		bad.delete(path);
		reported.delete(path);
	};

	const unwatchLink = (path: string): void => {
		linkWatchers.get(path)?.close();
		linkWatchers.delete(path);
	};

	/**
	 * Watch the target of a file symlink and report its changes under the
	 * link's path. The target's folder is watched (filtered to the target's
	 * name), so an atomic save that replaces the target keeps being seen.
	 * Returns false when the target could not be watched (reported and retried).
	 */
	const watchLinkTarget = (path: string): boolean => {
		unwatchLink(path);
		// Captured before resolving and arming: a target changed during
		// setup then differs from it, and the timer re-arms the watch.
		const sigBefore = linkSignature(path, false);
		let target: string;
		try {
			if (!lstatSync(path).isSymbolicLink()) return true;
			target = realpathSync(path);
		} catch {
			// The target vanished; the link's own folder event covers it.
			return true;
		}
		const name = basename(target);
		const folder = dirname(target);
		let folderIno: number | undefined;
		try {
			folderIno = statSync(folder).ino;
		} catch {
			// Checked again by the first event.
		}
		const handle = { close: () => {} };
		const rearm = (eventType: string): void => {
			if (linkWatchers.get(path) !== handle) return;
			// The target's folder was removed or replaced (rm and recreate, or
			// an atomic rename): the watcher is bound to the old folder.
			// Resolve the link again and re-arm.
			emit(eventType, path);
			unwatchLink(path);
			addEntry(path, false);
		};
		let w: FSWatcher;
		try {
			w = watchFn(folder, (eventType, filename) => {
				if (linkWatchers.get(path) !== handle) return;
				// A same-named child (`shared/shared`) hides the self-event, so
				// also compare the folder's identity, like directory watchers do.
				let replaced: boolean;
				try {
					replaced =
						isSelfEvent(folder, filename) || statSync(folder).ino !== folderIno;
				} catch {
					replaced = true;
				}
				if (replaced) {
					rearm(eventType);
					return;
				}
				if (filename === null || filename.toString() === name)
					emit(eventType, path);
			});
		} catch (error) {
			if (errorCode(error) === "ENOENT") return true;
			markBad(path, error);
			return false;
		}
		// Watch the folder's parent too, filtered to the folder's name: a
		// folder removed and recreated may get its inode back and may contain
		// a same-named child, so neither check above sees the replacement,
		// but the parent always reports the folder's own removal or rename.
		const parent = dirname(folder);
		let pw: FSWatcher | undefined;
		if (parent !== folder) {
			try {
				pw = watchFn(parent, (eventType, filename) => {
					if (filename !== null && filename.toString() !== basename(folder))
						return;
					if (eventType === "rename") rearm(eventType);
				});
				pw.on("error", () => pw?.close());
			} catch (error) {
				const limitError = watchLimitError(error);
				if (limitError) {
					w.close();
					markBad(path, error);
					return false;
				}
				// Best effort: the folder watcher's own checks still apply.
			}
		}
		handle.close = () => {
			w.close();
			pw?.close();
		};
		w.on("error", (error) => {
			handle.close();
			if (linkWatchers.get(path) !== handle) return;
			linkWatchers.delete(path);
			if (errorCode(error) === "ENOENT") scheduleRetry(path);
			else markBad(path, error);
		});
		linkWatchers.set(path, handle);
		remember(path, false, sigBefore);
		return true;
	};

	const unwatchBelow = (path: string): void => {
		for (const dir of [...watchers.keys()]) {
			if (dir === root) continue;
			if (dir === path || dir.startsWith(path + sep)) forgetDir(dir);
		}
		for (const p of [...linkWatchers.keys()]) {
			if (p === path || p.startsWith(path + sep)) unwatchLink(p);
		}
		for (const p of [...linkSigs.keys()]) {
			if (p === path || p.startsWith(path + sep)) linkSigs.delete(p);
		}
		// Only the retry queue is cleared: `reported` is kept, so an entry
		// that is still bad after reinspection is not reported twice. It is
		// cleared when the entry resolves or is removed (see pruneReported).
		for (const p of [...bad]) {
			if (p === path || p.startsWith(path + sep)) bad.delete(p);
		}
	};

	/** Forget reported entries at or below `path` that are no longer bad. */
	const pruneReported = (path: string): void => {
		for (const p of [...reported]) {
			if ((p === path || p.startsWith(path + sep)) && !bad.has(p))
				reported.delete(p);
		}
	};

	/**
	 * A dangling symlink: watch the folder its target would appear in, so
	 * that a target folder renamed away and recreated (`W/alias -> ../shared`)
	 * is watched again once it is back.
	 */
	const watchDanglingLink = (path: string): void => {
		// Follow the chain of links (alias -> intermediate -> target), and
		// symlinked folders on the way (`/links/sub -> /external/shared`), to
		// the first path component that does not exist: that is what has to
		// reappear. Watch the folder it would appear in, filtered to its name.
		try {
			if (!lstatSync(path).isSymbolicLink()) return;
		} catch {
			return;
		}
		// Remembered even when nothing is missing any more (the target came
		// back after the failed stat): the timer then sees it resolve.
		const sigBefore = linkSignature(path, false);
		remember(path, false, sigBefore);
		const found = findMissing(path);
		if (!found) {
			scheduleRetry(path);
			return;
		}
		const { folder, name } = found;
		const handle = { close: () => {} };
		try {
			const w = watchFn(folder, (_eventType, filename) => {
				// Re-resolve on the missing entry, and on the watched folder's
				// own events (it can be deleted next, e.g. `external` after
				// `external/shared`), even when it holds a same-named child.
				if (
					filename !== null &&
					filename.toString() !== name &&
					filename.toString() !== basename(folder)
				)
					return;
				if (linkWatchers.get(path) !== handle) return;
				unwatchLink(path);
				addEntry(path, true);
				checkHealthy();
			});
			handle.close = () => w.close();
			w.on("error", () => {
				w.close();
				if (linkWatchers.get(path) !== handle) return;
				linkWatchers.delete(path);
				scheduleRetry(path);
			});
			linkWatchers.set(path, handle);
			remember(path, false, sigBefore);
		} catch (error) {
			// The folder vanished meanwhile: look again on the next retry.
			// A system limit fails the watch.
			if (watchLimitError(error)) markBad(path, error);
			else scheduleRetry(path);
		}
	};

	/**
	 * A folder or entry that vanished (or is a dangling symlink) is removed,
	 * not broken: nothing to watch, no warning and no recovery.
	 * Returns false for any other error.
	 */
	const gone = (path: string, error: unknown): boolean => {
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR") return false;
		clearBad(path);
		unwatchLink(path);
		watchDanglingLink(path);
		return true;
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
			if (gone(path, error)) return;
			markBad(path, error);
			return;
		}
		if (!isDir) {
			if (watchLinkTarget(path)) clearBad(path);
			if (announce) emit("rename", path);
			return;
		}
		addDir(path, announce);
	};

	const addDir = (dir: string, announce: boolean): void => {
		if (closed || watchers.has(dir)) return;
		// Captured before resolving and arming (see watchLinkTarget).
		const sigBefore = dir === root ? undefined : linkSignature(dir, true);
		let real: string;
		try {
			real = realpathSync(dir);
		} catch (error) {
			if (dir === root) throw error;
			if (!gone(dir, error)) markBad(dir, error);
			return;
		}
		// A symlink to one of its own ancestors is a cycle: do not follow it.
		// Other aliases are watched under their own path, so each keeps its
		// own ignore rules.
		for (let a = dirname(dir); a !== dir && a.startsWith(root); ) {
			if (realDirs.get(a) === real) return;
			const up = dirname(a);
			if (up === a) break;
			a = up;
		}
		let watcher: FSWatcher;
		try {
			watcher = watchFn(dir, (eventType, filename) =>
				onEvent(dir, eventType, filename),
			);
		} catch (error) {
			if (dir === root) throw error;
			if (!gone(dir, error)) markBad(dir, error);
			return;
		}
		watcher.on("error", (error) => {
			watcher.close();
			if (watchers.get(dir) === watcher) forgetDir(dir);
			if (dir === root) {
				hooks.onWatcherError?.(dir, error);
				return;
			}
			// A removed folder ends its watcher; anything else is retried.
			const code = errorCode(error);
			if (code !== "ENOENT" && code !== "EPERM") markBad(dir, error);
			else scheduleRetry(dir);
		});
		watchers.set(dir, watcher);
		realDirs.set(dir, real);
		try {
			dirInodes.set(dir, statSync(dir).ino);
		} catch {
			// Checked again by the next event or retry.
		}
		clearBad(dir);
		let isLink = false;
		try {
			isLink = dir !== root && lstatSync(dir).isSymbolicLink();
		} catch {
			// Checked again by the next event or retry.
		}
		if (isLink) {
			remember(dir, true, sigBefore);
			// Outside the lstat catch: a system limit must fail startup or
			// close an active watch (markBad), not be swallowed.
			watchTargetParent(dir, real, watcher);
			if (closed) return;
		}
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch (error) {
			if (dir === root) throw error;
			forgetDir(dir);
			if (!gone(dir, error)) markBad(dir, error);
			return;
		}
		for (const name of entries) addEntry(join(dir, name), announce);
	};

	/**
	 * Watch the parent of a folder symlink's target, filtered to the
	 * target's name, and re-arm `dir` when the target is removed or renamed
	 * (see targetParentWatchers). Best effort: the folder's own watcher and
	 * the timer still apply when it cannot be watched.
	 */
	const watchTargetParent = (
		dir: string,
		real: string,
		watcher: FSWatcher,
	): void => {
		const parent = dirname(real);
		if (parent === real) return;
		const name = basename(real);
		let pw: FSWatcher;
		try {
			pw = watchFn(parent, (eventType, filename) => {
				if (filename !== null && filename.toString() !== name) return;
				if (eventType !== "rename" || closed) return;
				if (watchers.get(dir) !== watcher) return;
				emit(eventType, dir);
				unwatchBelow(dir);
				addEntry(dir, true);
				pruneReported(dir);
				checkHealthy();
			});
		} catch (error) {
			// A system limit fails the watch; anything else is best effort.
			if (watchLimitError(error)) markBad(dir, error);
			return;
		}
		pw.on("error", (error) => {
			pw.close();
			if (targetParentWatchers.get(dir) === pw)
				targetParentWatchers.delete(dir);
			// A system limit is reported like the synchronous path does.
			if (!closed && watchLimitError(error)) markBad(dir, error);
		});
		targetParentWatchers.set(dir, pw);
	};

	const onEvent = (
		dir: string,
		eventType: string,
		filename: string | Buffer | null,
	): void => {
		if (closed) return;
		if (dir !== root && watchers.has(dir)) {
			// The watched folder itself was removed or replaced (e.g. the
			// target of a folder symlink renamed away and recreated): the
			// event names the folder, not a child. Re-arm it.
			let replaced: boolean;
			try {
				replaced =
					isSelfEvent(dir, filename) ||
					statSync(dir).ino !== dirInodes.get(dir);
			} catch {
				replaced = true;
			}
			if (replaced) {
				// A child with the folder's own name (`models/models`) that was
				// deleted looks the same as a self-event: report it too.
				if (filename !== null && filename.toString() === basename(dir))
					emit(eventType, join(dir, filename.toString()));
				emit(eventType, dir);
				unwatchBelow(dir);
				addEntry(dir, true);
				pruneReported(dir);
				checkHealthy();
				return;
			}
		}
		if (filename === null || filename === undefined) {
			emit(eventType, dir);
			return;
		}
		const path = join(dir, filename.toString());
		emit(eventType, path);
		if (watchers.has(path) || bad.has(path)) {
			// A watched folder that was removed or replaced, or a bad entry
			// that changed: look at it again.
			// A folder renamed away and recreated has a new inode: re-arm it.
			let replaced = false;
			try {
				replaced =
					watchers.has(path) && statSync(path).ino !== dirInodes.get(path);
			} catch {
				replaced = true;
			}
			if (replaced || bad.has(path)) {
				unwatchBelow(path);
				addEntry(path, true);
				pruneReported(path);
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

	/**
	 * Symlinked entries (file links, dangling links, folder links) → what
	 * they pointed at when watched. Events alone cannot see every
	 * replacement (inode reuse, a parent swapped atomically, an
	 * intermediate link retargeted, a race with the first resolution), so
	 * these are compared on a timer and re-armed when they change.
	 */
	const linkSigs = new Map<string, { isDir: boolean; sig: string }>();
	const remember = (path: string, isDir: boolean, sig?: string): void => {
		linkSigs.set(path, { isDir, sig: sig ?? linkSignature(path, isDir) });
	};
	const pollTimer = setInterval(() => {
		if (closed) return;
		for (const [path, { isDir, sig }] of [...linkSigs]) {
			if (!linkSigs.has(path)) continue;
			let stillLink: boolean;
			try {
				stillLink = lstatSync(path).isSymbolicLink();
			} catch {
				stillLink = false;
			}
			if (!stillLink) {
				linkSigs.delete(path);
				continue;
			}
			if (linkSignature(path, isDir) === sig) continue;
			linkSigs.delete(path);
			emit("rename", path);
			unwatchBelow(path);
			unwatchLink(path);
			addEntry(path, true);
			pruneReported(path);
			checkHealthy();
		}
	}, options.pollMs ?? options.retryMs);
	pollTimer.unref?.();

	/** Retry bad entries soon; `endedPath` is also looked at once more. */
	function scheduleRetry(endedPath?: string): void {
		if (endedPath !== undefined) ended.add(endedPath);
		if (closed || retryTimer) return;
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			if (closed) return;
			// Only the failed or ended entries are looked at again; the
			// healthy part of the tree is not rescanned.
			const again = new Set([...bad, ...ended]);
			ended.clear();
			for (const path of again) {
				bad.delete(path);
				addEntry(path, true);
			}
			for (const p of [...reported]) if (!bad.has(p)) reported.delete(p);
			if (bad.size > 0 || ended.size > 0) scheduleRetry();
			else checkHealthy();
		}, options.retryMs);
	}

	function close(): void {
		closed = true;
		clearInterval(pollTimer);
		linkSigs.clear();
		if (retryTimer) clearTimeout(retryTimer);
		for (const w of watchers.values()) w.close();
		watchers.clear();
		for (const w of targetParentWatchers.values()) w.close();
		targetParentWatchers.clear();
		for (const w of linkWatchers.values()) w.close();
		linkWatchers.clear();
	}

	try {
		addDir(root, false);
	} catch (error) {
		close();
		throw watchLimitError(error) ?? error;
	}
	armed = true;

	return { close };
}
