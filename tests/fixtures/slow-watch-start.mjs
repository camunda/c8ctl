// Test preload: simulates a watch backend whose event stream has not
// started yet, as FSEvents on macOS right after fs.watch() returns. The
// watch is armed but no native event is ever delivered, so a change made
// after the readiness banner can only be reported by the startup
// reconciliation. This makes the missed-event path deterministic on every
// OS, independent of timing.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realWatch = fs.watch;

fs.watch = function watch(path, options, _listener) {
	const dropped = () => {};
	return typeof options === "function"
		? realWatch.call(fs, path, dropped)
		: realWatch.call(fs, path, options, dropped);
};
syncBuiltinESMExports();
