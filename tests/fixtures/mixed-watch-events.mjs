// Test preload: delivers native watch events with their filename, except
// while the file named by C8CTL_TEST_NAMELESS_MARKER exists. Then every
// event is delivered without a filename (`filename: null`), and a
// nameless event is also injected at a fixed interval, unless
// C8CTL_TEST_NO_INJECT is set. A test switches
// between named and nameless delivery to replay mixed sequences.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const realWatch = fs.watch;
const marker = process.env.C8CTL_TEST_NAMELESS_MARKER;
const nameless = () => marker !== undefined && fs.existsSync(marker);
const callbacks = new Set();
const inject = process.env.C8CTL_TEST_NO_INJECT === undefined;

setInterval(() => {
	if (!inject || !nameless()) return;
	for (const callback of callbacks) callback("change", null);
}, 100).unref();

fs.watch = function watch(path, options, listener) {
	const callback = typeof options === "function" ? options : listener;
	const wrapped = (eventType, filename) =>
		callback?.(eventType, nameless() ? null : filename);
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
