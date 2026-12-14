// Test preload: delivers native watch events with their filename, except
// while the file named by C8CTL_TEST_NAMELESS_MARKER exists. Then every
// event is delivered without a filename (`filename: null`), and a
// nameless event is also injected at a fixed interval, unless
// C8CTL_TEST_NO_INJECT is set. A test switches
// between named and nameless delivery to replay mixed sequences.
// While `<marker>.mute` exists, native events are dropped. A file
// `<marker>.emit` is consumed by the injector: its content is delivered
// once as a named event, to replay an event the native watcher would
// report differently (e.g. one below an unreadable folder).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realWatch = fs.watch;
const marker = process.env.C8CTL_TEST_NAMELESS_MARKER;
const nameless = () => marker !== undefined && fs.existsSync(marker);
const callbacks = new Set();
const inject = process.env.C8CTL_TEST_NO_INJECT === undefined;

const muted = () => marker !== undefined && fs.existsSync(`${marker}.mute`);

setInterval(() => {
	if (marker !== undefined && fs.existsSync(`${marker}.emit`)) {
		const name = fs.readFileSync(`${marker}.emit`, "utf8");
		// An empty file may be one the test opened but has not written yet:
		// leave it for the next tick rather than lose the named event.
		if (name !== "") {
			fs.rmSync(`${marker}.emit`);
			for (const callback of callbacks) callback("rename", name, true);
		}
	}
	if (!inject || !nameless()) return;
	for (const callback of callbacks) callback("change", null);
}, 100).unref();

fs.watch = function watch(path, options, listener) {
	const callback = typeof options === "function" ? options : listener;
	const wrapped = (eventType, filename, injected = false) => {
		if (!injected && muted()) return;
		callback?.(eventType, nameless() && !injected ? null : filename);
	};
	const watcher =
		typeof options === "function"
			? realWatch.call(fs, path, wrapped)
			: realWatch.call(fs, path, options, wrapped);
	if (callback) {
		callbacks.add(wrapped);
		const close = watcher.close.bind(watcher);
		watcher.close = () => {
			callbacks.delete(wrapped);
			close();
		};
	}
	return watcher;
};
syncBuiltinESMExports();
