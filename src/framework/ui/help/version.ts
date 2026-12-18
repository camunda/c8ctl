/**
 * Help: version
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getLogger } from "../../../core/index.ts";
import type { ApiCatalog } from "../../../utils/index.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Get package version
 */
export function getVersion(): string {
	const packagePath = join(__dirname, "../../../../package.json");
	const packageJson = JSON.parse(readFileSync(packagePath, "utf-8"));
	return packageJson.version;
}

/**
 * Display version
 */
export function showVersion(): void {
	getLogger().info(`c8ctl v${getVersion()}`, {
		stream: "stdout",
		essential: true,
	});
}

/** The short version note of a field or parameter, e.g. `  (Camunda 8.10+)`. */
export function sinceText(
	catalog: ApiCatalog,
	version: string | undefined,
): string {
	if (!version) return "";
	return catalog.versionProduct
		? `  (${catalog.versionProduct} ${version}+)`
		: `  (version ${version}+)`;
}

/** The help line naming the version (of `catalog`'s product) that added an operation. */
export function addedInLine(catalog: ApiCatalog, version: string): string {
	return catalog.versionProduct
		? `Available from ${catalog.versionProduct} ${version}`
		: `Added in version ${version}`;
}
