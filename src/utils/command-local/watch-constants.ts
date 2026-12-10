/**
 * Constants extracted from `src/commands/watch.ts` so tests can import
 * them without violating the test→commands import boundary (#291).
 */

/** Cooldown (ms) between successive file-watch deploys for the same resource. */
export const DEPLOY_COOLDOWN = 1000;

/** Error codes that mean a system limit was reached, not a bad entry. */
const WATCH_LIMIT_ERRORS = new Set(["ENOSPC", "EMFILE", "ENFILE"]);

/**
 * If `error` is a system limit error (file watchers, open files), return an
 * error that keeps its message and adds a hint on how to raise the limit.
 * Otherwise return undefined: the error may be a bad entry worth retrying.
 */
export function watchLimitError(error: unknown): Error | undefined {
	if (!(error instanceof Error) || !("code" in error)) return undefined;
	const code = String(error.code);
	if (!WATCH_LIMIT_ERRORS.has(code)) return undefined;
	const hint =
		code === "ENOSPC"
			? "The system limit for file watchers is reached. Raise it (on Linux: sudo sysctl fs.inotify.max_user_watches=524288) or watch a smaller folder."
			: "The limit for open files is reached. Raise it (for example: ulimit -n) or watch a smaller folder.";
	return new Error(`${error.message}\n  ${hint}`, { cause: error });
}
