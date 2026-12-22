#!/usr/bin/env node
/**
 * c8ctl - Camunda 8 CLI
 * Main entry point.
 *
 * Kept deliberately small: it enables Node's on-disk compile cache first and
 * only then loads the CLI (`src/cli.ts`) with a dynamic import, so every
 * module of the CLI is compiled from the cache on later runs (#1494). A static
 * import would be evaluated before the cache is on.
 */

import { realpathSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { fileURLToPath } from "node:url";

// Run the CLI only when invoked directly (not when imported)
// Use realpathSync to resolve symlinks (e.g. when installed globally via npm link)
let invokedDirectly = false;
try {
	invokedDirectly =
		realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch {
	/* not invoked directly */
}

if (invokedDirectly) {
	try {
		// Honours NODE_COMPILE_CACHE (directory) and NODE_DISABLE_COMPILE_CACHE.
		enableCompileCache();
	} catch {
		/* the cache is an optimisation only */
	}
	const args = process.argv.slice(2);
	// `c8ctl --version` needs none of the CLI's commands, services or the
	// SDK: answer it from a small module (#1651).
	import("./version-cli.ts").then(({ isVersionOnly, runVersion }) =>
		isVersionOnly(args)
			? runVersion(args)
			: import("./cli.ts").then(({ runCli }) => runCli()),
	);
}
