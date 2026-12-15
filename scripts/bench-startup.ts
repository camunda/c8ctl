/**
 * Measure c8ctl start-up time.
 *
 * Runs a trivial command several times through each entry the CLI is started
 * from: the TypeScript sources with type stripping (what the `c8()` test
 * helper and the acceptance scenarios spawn) and the compiled `dist/` (what
 * users run). Each entry gets a fresh compile cache directory, so the first
 * run is cold and the rest show the warm cost.
 *
 *   node --experimental-strip-types scripts/bench-startup.ts [runs] [-- args…]
 *
 * Run it once per Node version (e.g. with `mise exec node@22 -- …`) and
 * compare. Requires `npm run build:dist` for the `dist` rows.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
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
for (const { name, argv } of entries) {
	for (const cache of [false, true]) {
		const cacheDir = mkdtempSync(join(tmpdir(), "c8ctl-bench-cache-"));
		const times: number[] = [];
		for (let i = 0; i < runs; i++) {
			const env: NodeJS.ProcessEnv = {
				...process.env,
				HOME: home,
				C8CTL_DATA_DIR: home,
				CAMUNDA_BASE_URL: "http://localhost:1/v2",
			};
			delete env.NODE_OPTIONS;
			if (cache) env.NODE_COMPILE_CACHE = cacheDir;
			else delete env.NODE_COMPILE_CACHE;
			const start = performance.now();
			const result = spawnSync(process.execPath, [...argv, ...args], {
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
				console.error(`${name}: c8 ${args.join(" ")} failed (${reason})`);
				if (result.stderr) console.error(result.stderr.trim());
				rmSync(cacheDir, { recursive: true, force: true });
				rmSync(home, { recursive: true, force: true });
				process.exit(1);
			}
			times.push(elapsed);
		}
		rmSync(cacheDir, { recursive: true, force: true });
		const warm = times.slice(1).sort((a, b) => a - b);
		const median = warm[Math.floor(warm.length / 2)] ?? times[0];
		console.log(
			`  ${name.padEnd(18)} cache=${cache ? "on " : "off"}  first ${Math.round(times[0])} ms, median after ${Math.round(median)} ms`,
		);
	}
}
rmSync(home, { recursive: true, force: true });
