// Test preload: delivers every native watch event without a filename
// (`filename: null`), a value Node documents as possible for the
// `fs.watch` callback. Changes must still be detected, and .c8ignore
// rules still applied, when the watcher cannot name the changed file.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realWatch = fs.watch;

fs.watch = function watch(path, options, listener) {
	const callback = typeof options === "function" ? options : listener;
	const nameless = (eventType) => callback?.(eventType, null);
	return typeof options === "function"
		? realWatch.call(fs, path, nameless)
		: realWatch.call(fs, path, options, nameless);
};
syncBuiltinESMExports();
