/**
 * Shared, side-effect-free test deadlines (importing `cli.ts` creates a
 * temp data dir, so helpers that only need the constant import it here).
 */

/**
 * Safety-net kill deadline for a spawned CLI. Only a hung child ever waits
 * this long, so it is sized for a heavily loaded host (a cold
 * `--experimental-strip-types` start takes tens of seconds there), not for
 * a typical run. Never use it as a correctness signal.
 */
export const DEFAULT_CLI_TIMEOUT = 180_000;
