/**
 * Version pins written by `init plugin` (#1587).
 *
 * A scaffold type-checks against the `@camunda8/cli` it installs and declares
 * the c8ctl it runs on (`engines.c8ctl`). Both pin to the c8ctl that created it,
 * so the SDK types a plugin compiles against are the ones its host ships.
 */

import { isUnversionedDevBuild } from "../../core/index.ts";

/**
 * The range `init plugin` writes for `@camunda8/cli` (devDependency) and
 * `engines.c8ctl`: `^<version>` of the running c8ctl. An unpublished
 * development build carries no usable version, so it writes `*` — the scaffold
 * then resolves the latest published c8ctl, and the host skips the
 * `engines.c8ctl` check for such a build anyway.
 */
export function scaffoldC8ctlRange(hostVersion: string): string {
	if (!hostVersion || isUnversionedDevBuild(hostVersion)) return "*";
	return `^${hostVersion}`;
}
