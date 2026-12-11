/**
 * Constants extracted from `src/commands/watch.ts` so tests can import
 * them without violating the test→commands import boundary (#291).
 */

/** Cooldown (ms) between successive file-watch deploys for the same resource. */
export const DEPLOY_COOLDOWN = 1000;

/** Error codes that mean a system limit was reached, each with how to raise it. */
const WATCH_LIMIT_HINTS: Record<string, string> = {
	ENOSPC:
		"The system limit for file watchers is reached. Raise it (on Linux: sudo sysctl fs.inotify.max_user_watches=524288) or watch a smaller folder.",
	EMFILE:
		"This process has too many open files. Raise its limit in the shell that runs c8ctl (for example: ulimit -n 10240) or watch a smaller folder.",
	ENFILE:
		"The system has too many open files. Close other programs, raise the system limit (Linux: sudo sysctl fs.file-max=<n>; macOS: sudo sysctl kern.maxfiles=<n>) or watch a smaller folder.",
};

/**
 * If `error` is a system limit error (file watchers, open files), return an
 * error that keeps its message and adds a hint, specific to the code, on how
 * to raise the limit. Otherwise return undefined: the error may be a bad
 * entry worth retrying.
 */
export function watchLimitError(error: unknown): Error | undefined {
	if (!(error instanceof Error) || !("code" in error)) return undefined;
	const code = String(error.code);
	if (!Object.hasOwn(WATCH_LIMIT_HINTS, code)) return undefined;
	const hint = WATCH_LIMIT_HINTS[code];
	return new Error(`${error.message}\n  ${hint}`, { cause: error });
}

/**
 * Whether a composite fingerprint (`stat|stat|hash`) may be cached for steady
 * polling: any segment that failed (`err:…`, the content read included, which
 * sits at the end) must be re-read on the next poll.
 */
export function isCacheableFingerprint(print: string): boolean {
	return !print.split("|").some((segment) => segment.startsWith("err:"));
}
