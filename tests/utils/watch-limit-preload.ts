/**
 * Preload (`node --import`) that makes recursive `fs.watch` calls fail
 * on a child path, to simulate a system watcher limit. Configured by
 * `C8CTL_TEST_WATCH_LIMIT`: `<code>|<entry errors>`. The first
 * `<entry errors>` recursive calls throw ELOOP (a bad entry, retried);
 * every later one throws `<code>` (ENOSPC, EMFILE or ENFILE). An optional
 * third field `root` reports the error on the watched path itself; with
 * `rearm`, a stdin signal emits a synthetic rename event on the first
 * single-file watcher, then the next watch call throws `<code>`. This isolates
 * the re-arm handler from platform-specific rename and open-file semantics.
 *
 * Where `c8 watch` walks the tree itself (Linux, see `usesTreeWatch`),
 * each folder gets a non-recursive watch. There the failures are made by
 * the watch on the `sub` folder (or on the watched folder `w` with
 * `root`), so the test's tree must contain `w/sub`.
 */

import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const spec = process.env.C8CTL_TEST_WATCH_LIMIT;
if (spec) {
	const [code, count, where] = spec.split("|");
	const entryErrors = Number(count);
	let calls = 0;
	const original = fs.watch;
	const patched = (...args: unknown[]): unknown => {
		const [path, options] = args;
		const recursive =
			typeof options === "object" &&
			options !== null &&
			"recursive" in options &&
			options.recursive === true;
		if (where === "rearm" && !recursive && typeof path === "string") {
			calls++;
			if (calls > 1) {
				throw Object.assign(new Error(`${code}: simulated, watch '${path}'`), {
					code,
					path,
				});
			}
			const listener = args[2];
			if (typeof listener !== "function") {
				return Reflect.apply(original, fs, args);
			}
			const watcher = Object.assign(new EventEmitter(), { close: () => {} });
			watcher.on("change", () => {
				Reflect.apply(listener, undefined, ["rename", basename(path)]);
			});
			process.stdin.once("data", () => {
				watcher.emit("change");
			});
			return watcher;
		}
		const treeTarget =
			!recursive &&
			typeof path === "string" &&
			basename(path) === (where === "root" ? "w" : "sub");
		if (treeTarget) {
			calls++;
			const failCode = calls <= entryErrors ? "ELOOP" : code;
			throw Object.assign(
				new Error(`${failCode}: simulated, watch '${path}'`),
				{ code: failCode, path },
			);
		}
		if (recursive && typeof path === "string") {
			calls++;
			const failCode = calls <= entryErrors ? "ELOOP" : code;
			const failedPath = where === "root" ? path : join(path, "sub");
			throw Object.assign(
				new Error(`${failCode}: simulated, watch '${failedPath}'`),
				{ code: failCode, path: failedPath },
			);
		}
		return Reflect.apply(original, fs, args);
	};
	Object.defineProperty(fs, "watch", { value: patched, writable: true });
	syncBuiltinESMExports();
}
