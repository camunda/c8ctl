/**
 * Measure c8ctl start-up time.
 *
 * Two modes:
 *
 * 1. Ad hoc (default): runs one command several times through each entry the
 *    CLI is started from — the TypeScript sources with type stripping (what
 *    the `c8()` test helper and the acceptance scenarios spawn) and the
 *    compiled `dist/` (what users run) — with the compile cache off and on.
 *
 *      node --experimental-strip-types scripts/bench-startup.ts [runs] [-- args…]
 *
 * 2. Suite (`--suite`): runs the start-up suite (`--version`, `help`, a
 *    built-in command and a `cluster-api` command, both with `--dry-run`)
 *    against `dist/` and reports the median of N runs of each, next to a bare
 *    `node -e 0` start. Absolute times depend on the machine, so the
 *    regression gate compares each command's median *relative to the bare
 *    Node start on the same machine* ("× node") with a committed baseline
 *    (`scripts/bench-startup-baseline.json`):
 *
 *      … bench-startup.ts --suite [--runs N]
 *      … bench-startup.ts --suite --check [--margin 0.3]   # CI gate (#1494)
 *      … bench-startup.ts --suite --update                 # rewrite baseline
 *
 *    `--check` fails when a command's ratio exceeds its baseline by more than
 *    the margin (default 30%). Update the baseline only for an intended
 *    change (an improvement, or an accepted cost), and say why in the commit.
 *
 * Run it once per Node version (e.g. with `mise exec node@22 -- …`) and
 * compare. Requires `npm run build:dist` for the `dist` rows and the suite.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
const BASELINE = join(root, "scripts", "bench-startup-baseline.json");

/** The commands the suite times (#1494). */
export const SUITE: { name: string; args: string[] }[] = [
	{ name: "--version", args: ["--version"] },
	{ name: "help", args: ["help"] },
	{ name: "list pi --dry-run", args: ["list", "pi", "--dry-run"] },
	{
		name: "cluster-api process-instances search --dry-run",
		args: ["cluster-api", "process-instances", "search", "--dry-run"],
	},
];

export interface Baseline {
	/** Median start-up of each suite command, as a multiple of `node -e 0`. */
	ratios: Record<string, number>;
}

/** The median of `values` (the mean of the middle two for an even count). */
export function median(values: number[]): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? sorted[mid]
		: (sorted[mid - 1] + sorted[mid]) / 2;
}

/** The suite commands whose ratio exceeds the baseline by more than `margin`. */
export function regressions(
	baseline: Baseline,
	ratios: Record<string, number>,
	margin: number,
): string[] {
	const failures: string[] = [];
	for (const [name, ratio] of Object.entries(ratios)) {
		const base = baseline.ratios[name];
		if (base === undefined) {
			failures.push(`${name}: no baseline (run with --update)`);
		} else if (ratio > base * (1 + margin)) {
			failures.push(
				`${name}: ${ratio.toFixed(1)}× node, baseline ${base.toFixed(1)}× (+${Math.round(margin * 100)}% allowed)`,
			);
		}
	}
	return failures;
}

function benchEnv(home: string, cacheDir: string | undefined) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		C8CTL_DATA_DIR: home,
		CAMUNDA_BASE_URL: "http://localhost:1/v2",
	};
	delete env.NODE_OPTIONS;
	delete env.NODE_DISABLE_COMPILE_CACHE;
	if (cacheDir) env.NODE_COMPILE_CACHE = cacheDir;
	else {
		delete env.NODE_COMPILE_CACHE;
		// Also stop the entry point enabling its own cache.
		env.NODE_DISABLE_COMPILE_CACHE = "1";
	}
	return env;
}

/** Spawn `node …argv` once and return its wall time in ms; exit on failure. */
function timeRun(
	argv: string[],
	env: NodeJS.ProcessEnv,
	label: string,
): number {
	const start = performance.now();
	const result = spawnSync(process.execPath, argv, {
		env,
		stdio: ["ignore", "ignore", "pipe"],
		encoding: "utf8",
	});
	const elapsed = performance.now() - start;
	if (result.error || result.status !== 0 || result.signal) {
		const reason = result.error
			? result.error.message
			: result.signal
				? `signal ${result.signal}`
				: `exit code ${result.status}`;
		console.error(`${label} failed (${reason})`);
		if (result.stderr) console.error(result.stderr.trim());
		process.exit(1);
	}
	return elapsed;
}

function option(name: string): string | undefined {
	const at = process.argv.indexOf(name);
	return at === -1 ? undefined : process.argv[at + 1];
}

function runSuite(): void {
	const dist = join(root, "dist/index.js");
	if (!existsSync(dist)) {
		console.error("dist/index.js is missing: run `npm run build:dist` first");
		process.exit(1);
	}
	const runs = Number(option("--runs") ?? 9);
	const margin = Number(option("--margin") ?? 0.3);
	if (!Number.isInteger(runs) || runs < 1) {
		console.error(`--runs must be a positive integer, got ${option("--runs")}`);
		process.exit(1);
	}
	if (!Number.isFinite(margin) || margin < 0) {
		console.error(
			`--margin must be a non-negative number, got ${option("--margin")}`,
		);
		process.exit(1);
	}
	const home = mkdtempSync(join(tmpdir(), "c8ctl-bench-home-"));
	const cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-bench-cache-"));
	const env = benchEnv(home, cacheDir);
	try {
		// Warm the compile cache and the file system once per command.
		for (const { name, args } of SUITE)
			timeRun([dist, ...args], env, `c8 ${name}`);
		const nodeTimes: number[] = [];
		const times = new Map<string, number[]>(SUITE.map((c) => [c.name, []]));
		// Interleave the commands so drift in machine load hits them alike.
		for (let i = 0; i < runs; i++) {
			nodeTimes.push(timeRun(["-e", "0"], env, "node -e 0"));
			for (const { name, args } of SUITE)
				times.get(name)?.push(timeRun([dist, ...args], env, `c8 ${name}`));
		}
		const nodeMedian = median(nodeTimes);
		console.log(
			`node ${process.version}: median of ${runs} runs (warm compile cache)`,
		);
		console.log(`  ${"node -e 0".padEnd(52)} ${Math.round(nodeMedian)} ms`);
		const ratios: Record<string, number> = {};
		for (const { name } of SUITE) {
			const ms = median(times.get(name) ?? []);
			ratios[name] = Number((ms / nodeMedian).toFixed(2));
			console.log(
				`  ${`c8 ${name}`.padEnd(52)} ${Math.round(ms)} ms  (${ratios[name].toFixed(1)}× node)`,
			);
		}
		if (process.argv.includes("--update")) {
			const baseline: Baseline = { ratios };
			writeFileSync(BASELINE, `${JSON.stringify(baseline, null, "\t")}\n`);
			console.log(`baseline written to ${BASELINE}`);
		}
		if (process.argv.includes("--check")) {
			const baseline: Baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
			const failures = regressions(baseline, ratios, margin);
			if (failures.length > 0) {
				console.error("start-up regressed:");
				for (const f of failures) console.error(`  ${f}`);
				process.exitCode = 1;
			} else {
				console.log("start-up within the baseline");
			}
		}
	} finally {
		rmSync(cacheDir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
}

function runAdHoc(): void {
	const separator = process.argv.indexOf("--");
	const runs = Number(
		process.argv[2] && process.argv[2] !== "--" ? process.argv[2] : 5,
	);
	const args =
		separator === -1 ? ["--version"] : process.argv.slice(separator + 1);

	const entries: { name: string; argv: string[] }[] = [
		{
			name: "src (strip-types)",
			argv: ["--experimental-strip-types", join(root, "src/index.ts")],
		},
	];
	if (existsSync(join(root, "dist/index.js"))) {
		entries.push({ name: "dist", argv: [join(root, "dist/index.js")] });
	}

	const home = mkdtempSync(join(tmpdir(), "c8ctl-bench-home-"));
	console.log(`node ${process.version}: c8 ${args.join(" ")} (${runs} runs)`);
	try {
		for (const { name, argv } of entries) {
			for (const cache of [false, true]) {
				const cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-bench-cache-"));
				const env = benchEnv(home, cache ? cacheDir : undefined);
				const times: number[] = [];
				try {
					for (let i = 0; i < runs; i++)
						times.push(
							timeRun([...argv, ...args], env, `${name}: c8 ${args.join(" ")}`),
						);
				} finally {
					rmSync(cacheDir, { recursive: true, force: true });
				}
				const warm = times.slice(1);
				const med = warm.length > 0 ? median(warm) : times[0];
				console.log(
					`  ${name.padEnd(18)} cache=${cache ? "on " : "off"}  first ${Math.round(times[0])} ms, median after ${Math.round(med)} ms`,
				);
			}
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--suite")) runSuite();
	else runAdHoc();
}
