/**
 * Run a library that reports on the console without letting it print.
 *
 * Some dependencies (the schema bundler) write progress with `console.log`
 * and have no logger option. A service must never print, so it runs such a
 * call through `withConsoleCaptured` and forwards each line to its host
 * (e.g. as a `ctx.onProgress` notice).
 */

type ConsoleMethod = "log" | "info" | "warn" | "debug" | "error";

const METHODS: readonly ConsoleMethod[] = [
	"log",
	"info",
	"warn",
	"debug",
	"error",
];

/**
 * Call `fn` with `console.log`/`info`/`warn`/`debug`/`error` replaced by
 * `sink`; the originals are restored when `fn` settles. Nested captures
 * restore in order.
 */
export async function withConsoleCaptured<T>(
	sink: (line: string, level: ConsoleMethod) => void,
	fn: () => Promise<T>,
): Promise<T> {
	const target: Record<ConsoleMethod, (...args: unknown[]) => void> = console;
	const saved = METHODS.map((m) => [m, target[m]] as const);
	for (const m of METHODS) {
		target[m] = (...args: unknown[]) => {
			sink(args.map(String).join(" "), m);
		};
	}
	try {
		return await fn();
	} finally {
		for (const [m, original] of saved) target[m] = original;
	}
}
