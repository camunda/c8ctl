// Test preload (#977): simulates a watch backend whose event stream starts
// asynchronously, as FSEvents does on macOS. fs.watch() returns at once,
// but events for changes in the first STARTUP_DEAF_MS after arming are
// never delivered. This makes the startup window deterministic on every OS.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const STARTUP_DEAF_MS = 1500;
const realWatch = fs.watch;

fs.watch = function watch(path, options, listener) {
	const armedAt = Date.now();
	const cb = typeof options === "function" ? options : listener;
	const wrapped = (...args) => {
		if (Date.now() - armedAt < STARTUP_DEAF_MS) return;
		cb?.(...args);
	};
	return typeof options === "function"
		? realWatch.call(fs, path, wrapped)
		: realWatch.call(fs, path, options, wrapped);
};
syncBuiltinESMExports();
