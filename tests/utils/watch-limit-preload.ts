/**
 * Preload (`node --import`) that makes recursive `fs.watch` calls fail
 * on a child path, to simulate a system watcher limit. Configured by
 * `C8CTL_TEST_WATCH_LIMIT`: `<code>|<entry errors>`. The first
 * `<entry errors>` recursive calls throw ELOOP (a bad entry, retried);
 * every later one throws `<code>` (ENOSPC, EMFILE or ENFILE). An optional
 * third field `root` reports the error on the watched path itself.
 */

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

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
