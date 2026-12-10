/**
 * Run a library that reports on the console without letting it print.
 *
 * Some dependencies (the schema bundler) write progress with `console.log`
 * and have no logger option. A service must never print, so it runs such a
 * call through `withConsoleCaptured` and forwards each line to its host
 * (e.g. as a `ctx.onProgress` notice).
 */

import { AsyncLocalStorage } from "node:async_hooks";

type ConsoleMethod = "log" | "info" | "warn" | "debug" | "error";
type Sink = (line: string, level: ConsoleMethod) => void;

const METHODS: readonly ConsoleMethod[] = [
	"log",
	"info",
	"warn",
	"debug",
	"error",
];

/** The sink of the capture the current async context runs in. */
const activeSink = new AsyncLocalStorage<Sink>();
/** Captures in progress, and the console methods to restore after the last. */
let active = 0;
let originals: Array<readonly [ConsoleMethod, (...args: unknown[]) => void]> =
	[];

function install(): void {
	const target: Record<ConsoleMethod, (...args: unknown[]) => void> = console;
	originals = METHODS.map((m) => [m, target[m]] as const);
	for (const [m, original] of originals) {
		target[m] = (...args: unknown[]) => {
			const sink = activeSink.getStore();
			// The sink runs outside the capture, so a host that logs from it
			// reaches the real console instead of recursing.
			if (sink) activeSink.exit(() => sink(args.map(String).join(" "), m));
			else Reflect.apply(original, console, args);
		};
	}
}

function uninstall(): void {
	const target: Record<ConsoleMethod, (...args: unknown[]) => void> = console;
	for (const [m, original] of originals) target[m] = original;
	originals = [];
}

/**
 * Call `fn` with `console.log`/`info`/`warn`/`debug`/`error` output of its
 * async context sent to `sink`. Output of other code (including other,
 * overlapping captures) is routed by async context, so concurrent captures
 * never see each other's lines and the console is restored once the last
 * capture settles.
 */
export async function withConsoleCaptured<T>(
	sink: Sink,
	fn: () => Promise<T>,
): Promise<T> {
	if (active === 0) install();
	active++;
	try {
		return await activeSink.run(sink, fn);
	} finally {
		active--;
		if (active === 0) uninstall();
	}
}
