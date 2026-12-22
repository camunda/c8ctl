/**
 * Assigns unit test files to CI shards by recorded duration (#1008).
 *
 * `node --test --test-shard=i/n` splits by file count, so the few very long
 * files land unevenly and one shard takes several times longer than another.
 * This plan uses the durations in `tests/unit/test-durations.json` instead:
 * longest file first, each to the shard with the least work so far (LPT).
 * The plan is deterministic, so every shard computes the same split and each
 * file runs in exactly one shard.
 */

/** Seconds per test file, keyed by the file's base name. */
export type Durations = Readonly<Record<string, number>>;

/** Parses `"i/n"` (1-based), as in `--test-shard`. */
export function parseShard(spec: string): { index: number; total: number } {
	const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
	const index = Number(match?.[1]);
	const total = Number(match?.[2]);
	if (!match || total < 1 || index < 1 || index > total) {
		throw new Error(
			`Invalid shard "${spec}": expected "<index>/<total>" with 1 <= index <= total`,
		);
	}
	return { index, total };
}

function baseName(file: string): string {
	return file.split(/[\\/]/).at(-1) ?? file;
}

/**
 * The weight of a file: its recorded duration, or the median of the recorded
 * ones for a file not measured yet (a new test file).
 */
function weigher(
	durations: Durations,
	keyOf: (file: string) => string,
): (file: string) => number {
	const known = Object.values(durations).sort((a, b) => a - b);
	const median =
		known.length > 0 ? (known[Math.floor(known.length / 2)] ?? 1) : 1;
	return (file) => durations[keyOf(file)] ?? median;
}

/**
 * Splits `files` into `total` shards; returns each shard's files, sorted.
 * `keyOf` maps a file to its key in `durations` (default: its base name; the
 * acceptance scenarios key by repository path, as their base names repeat).
 */
export function planShards(
	files: readonly string[],
	durations: Durations,
	total: number,
	keyOf: (file: string) => string = baseName,
): string[][] {
	const weight = weigher(durations, keyOf);
	const ordered = [...files].sort(
		(a, b) => weight(b) - weight(a) || a.localeCompare(b),
	);
	const shards = Array.from(
		{ length: total },
		(): { load: number; files: string[] } => ({ load: 0, files: [] }),
	);
	for (const file of ordered) {
		// First shard with the least load: ties go to the lower index.
		let target = shards[0];
		for (const shard of shards) {
			if (target === undefined || shard.load < target.load) target = shard;
		}
		if (target === undefined) break;
		target.files.push(file);
		target.load += weight(file);
	}
	return shards.map((shard) => shard.files.sort());
}

/** The files of shard `index` (1-based) of `total`. */
export function shardFiles(
	files: readonly string[],
	durations: Durations,
	index: number,
	total: number,
	keyOf: (file: string) => string = baseName,
): string[] {
	return planShards(files, durations, total, keyOf)[index - 1] ?? [];
}

/**
 * Seconds per file from a `node --test --test-reporter=junit` report: the sum
 * of its test case durations, keyed by the file's base name.
 */
export function durationsFromJunit(xml: string): Record<string, number> {
	const totals: Record<string, number> = {};
	for (const tag of xml.match(/<testcase\b(?:"[^"]*"|'[^']*'|[^'">])*>/g) ??
		[]) {
		const time = Number(/\btime="([\d.]+)"/.exec(tag)?.[1]);
		const file = /\bfile="([^"]+)"/.exec(tag)?.[1];
		if (file === undefined || !Number.isFinite(time)) continue;
		const name = baseName(file);
		totals[name] = (totals[name] ?? 0) + time;
	}
	return Object.fromEntries(
		Object.entries(totals)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, seconds]) => [name, Math.round(seconds * 10) / 10]),
	);
}

// Node and `node --test` options that take their value as a separate
// argument (`--import x`, `-r x`). Their value is consumed with them, so a
// value that looks like a path is never mistaken for a test file.
const VALUE_OPTIONS = new Set([
	"--test-name-pattern",
	"--test-skip-pattern",
	"--test-reporter",
	"--test-reporter-destination",
	"--test-concurrency",
	"--test-timeout",
	"--test-shard",
	"--test-isolation",
	"--experimental-test-isolation",
	"--test-coverage-include",
	"--test-coverage-exclude",
	"--test-global-setup",
	"--import",
	"--require",
	"-r",
	"--loader",
	"--experimental-loader",
	"--conditions",
	"-C",
	"--env-file",
	"--input-type",
	"--watch-path",
]);

/**
 * Splits the runner's arguments into unit test files and `node --test`
 * options. An option listed in VALUE_OPTIONS consumes the next argument as
 * its value. A remaining positional argument counts as a test file only when
 * `toUnitFile` maps it to an existing unit test file; any other positional is
 * returned in `unknown` so the runner can refuse it, instead of handing it to
 * `node --test` (which would treat it as a file or glob and could run
 * integration tests). A value-taking option at the end, with no value, is
 * returned in `missingValues`: `node --test` would take the first test file
 * as its value.
 */
export function splitRunnerArgs(
	args: readonly string[],
	toUnitFile: (arg: string) => string | undefined,
): {
	namedFiles: string[];
	flags: string[];
	unknown: string[];
	missingValues: string[];
} {
	const namedFiles: string[] = [];
	const missingValues: string[] = [];
	const flags: string[] = [];
	const unknown: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("-") && arg !== "-") {
			flags.push(arg);
			if (VALUE_OPTIONS.has(arg)) {
				if (i + 1 < args.length) flags.push(args[++i]);
				else missingValues.push(arg);
			}
			continue;
		}
		const file = toUnitFile(arg);
		if (file === undefined) unknown.push(arg);
		else namedFiles.push(file);
	}
	return { namedFiles, flags, unknown, missingValues };
}

/**
 * The `--test-concurrency` argument the runner adds: every available CPU,
 * unless the caller already passed `--test-concurrency` (either form).
 */
export function testConcurrencyArgs(flags: string[], cpus: number): string[] {
	const chosen = flags.some(
		(flag) =>
			flag === "--test-concurrency" || flag.startsWith("--test-concurrency="),
	);
	return chosen ? [] : [`--test-concurrency=${Math.max(1, cpus)}`];
}

/**
 * A warning for a local whole-suite run at low concurrency (#1666), or
 * `undefined` when none is due. The full suite is hours of file time; on a
 * one- or two-file-at-a-time run it holds the host for a long time, while CI's
 * shards are the full-suite gate. It only warns and never refuses.
 */
export function slowRunWarning(options: {
	concurrency: number;
	namedFiles: number;
	ci: boolean;
	sharded: boolean;
	durations: Durations;
	files: string[];
}): string | undefined {
	const { concurrency, namedFiles, ci, sharded, durations, files } = options;
	if (ci || sharded || namedFiles > 0 || concurrency > 2) return undefined;
	const known = Object.values(durations).sort((a, b) => a - b);
	const median = known.length > 0 ? known[Math.floor(known.length / 2)] : 0;
	const total = files.reduce((sum, file) => {
		const name = file.split(/[\\/]/).at(-1) ?? file;
		return sum + (durations[name] ?? median);
	}, 0);
	const minutes = Math.round(total / Math.max(1, concurrency) / 60);
	return (
		`Running all ${files.length} unit test files with --test-concurrency=${concurrency}: ` +
		`estimated wall time about ${minutes} min (from tests/unit/test-durations.json).\n` +
		"CI's shards run the full suite. To run only the files for your change:\n" +
		"  node --experimental-strip-types scripts/run-unit-tests.ts tests/unit/<file>.test.ts [...]"
	);
}

/** The `--test-concurrency` value the run uses. */
export function effectiveConcurrency(flags: string[], cpus: number): number {
	const all = [...flags, ...testConcurrencyArgs(flags, cpus)];
	for (let i = 0; i < all.length; i++) {
		const flag = all[i];
		if (flag.startsWith("--test-concurrency=")) {
			return Number(flag.slice("--test-concurrency=".length)) || 1;
		}
		if (flag === "--test-concurrency") return Number(all[i + 1]) || 1;
	}
	return Math.max(1, cpus);
}
