/**
 * Preload for the CLI subprocess that replaces the browser launcher
 * (`open` / `xdg-open` / `rundll32.exe`) with a stub that reports its arguments
 * on stderr, so a command can run its real path without opening a browser.
 */
export const BROWSER_STUB = `data:text/javascript,${encodeURIComponent(`
import cp from "node:child_process";
import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const realSpawn = cp.spawn;
cp.spawn = (command, args, options) => {
	if (!["open", "xdg-open", "rundll32.exe"].includes(command)) {
		return realSpawn(command, args, options);
	}
	writeSync(2, "BROWSER-STUB " + JSON.stringify(args) + "\\n");
	return Object.assign(new EventEmitter(), { unref() {} });
};
syncBuiltinESMExports();
`)}`;
