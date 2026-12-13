/**
 * How c8ctl was installed, and the command that upgrades it.
 *
 * Homebrew (`brew install camunda/tap/c8ctl`) installs `@camunda8/cli` under
 * `$(brew --prefix)/Cellar/c8ctl/<version>/libexec/…`, with `bin/c8ctl`
 * symlinked into it. Suggesting `npm install -g` to such a user puts a second
 * c8ctl into npm's global prefix, so upgrade hints must say `brew upgrade`.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GLOBAL_NPM_INSTALL_PERMISSION_HINT } from "./environment.ts";

/** True when `scriptPath` (resolved through symlinks) lies in Homebrew's c8ctl keg. */
export function isHomebrewPath(scriptPath: string | undefined): boolean {
	if (!scriptPath) return false;
	let resolved = scriptPath;
	try {
		resolved = realpathSync(scriptPath);
	} catch {
		// Keep the unresolved path.
	}
	return resolved.replaceAll("\\", "/").includes("/Cellar/c8ctl/");
}

let cachedHomebrew: boolean | undefined;

/** Whether the running c8ctl was installed with Homebrew. */
export function isHomebrewInstall(): boolean {
	if (cachedHomebrew === undefined) {
		cachedHomebrew =
			isHomebrewPath(process.argv[1]) ||
			isHomebrewPath(fileURLToPath(import.meta.url));
	}
	return cachedHomebrew;
}

/** Forget the cached detection (for testing only). */
export function _resetInstallMethodForTesting(): void {
	cachedHomebrew = undefined;
}

/**
 * The upgrade instruction for the given npm dist-tag channel, as a sentence
 * fragment that follows "Upgrade with" / "upgrade c8ctl with". It ends with a period.
 */
export function upgradeCommand(
	channel: string,
	homebrew: boolean = isHomebrewInstall(),
): string {
	if (homebrew) {
		if (channel === "alpha") {
			return "'npm install -g @camunda8/cli@alpha' (the Homebrew formula follows stable releases only).";
		}
		return "'brew upgrade c8ctl'.";
	}
	const tag = channel === "alpha" ? "alpha" : "latest";
	return `'npm install -g @camunda8/cli@${tag}'. ${GLOBAL_NPM_INSTALL_PERMISSION_HINT}`;
}
