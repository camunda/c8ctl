// Test preload: delivers every native watch event without a filename
// (`filename: null`), a value Node documents as possible for the
// `fs.watch` callback. Changes must still be detected, and .c8ignore
// rules still applied, when the watcher cannot name the changed file.
//
// Native delivery may start late (macOS FSEvents), so the preload also
// injects a nameless event into every registered listener at a fixed
// interval: a test does not depend on native startup timing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realWatch = fs.watch;
const callbacks = new Set();

setInterval(() => {
	for (const callback of callbacks) callback("change", null);
}, 100).unref();

fs.watch = function watch(path, options, listener) {
	const callback = typeof options === "function" ? options : listener;
	const nameless = (eventType) => callback?.(eventType, null);
	const watcher =
		typeof options === "function"
			? realWatch.call(fs, path, nameless)
			: realWatch.call(fs, path, options, nameless);
	if (callback) {
		callbacks.add(nameless);
		const close = watcher.close.bind(watcher);
		watcher.close = () => {
			callbacks.delete(nameless);
			close();
		};
	}
	return watcher;
};
syncBuiltinESMExports();
