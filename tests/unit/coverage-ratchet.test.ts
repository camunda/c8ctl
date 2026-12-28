import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { compareCoverage, parseLcov } from "../utils/coverage-ratchet.ts";

describe("coverage ratchet helpers", () => {
	test("parseLcov reads LF/LH per file relative to the root", () => {
		const lcov = [
			"TN:",
			"SF:/repo/src/a.ts",
			"LF:3",
			"LH:2",
			"end_of_record",
			"SF:/repo/src/empty.ts",
			"LF:0",
			"LH:0",
			"end_of_record",
		].join("\n");
		assert.deepStrictEqual(parseLcov(lcov, "/repo"), {
			"src/a.ts": 66.66,
			"src/empty.ts": 100,
		});
	});

	test("parseLcov merges several records of one file line by line", () => {
		const lcov = [
			"SF:/repo/src/a.ts",
			"DA:1,1",
			"DA:2,0",
			"DA:3,0",
			"DA:4,0",
			"LF:4",
			"LH:1",
			"end_of_record",
			"SF:/repo/src/a.ts",
			"DA:1,0",
			"DA:2,0",
			"DA:3,2",
			"DA:4,0",
			"LF:4",
			"LH:1",
			"end_of_record",
		].join("\n");
		assert.deepStrictEqual(parseLcov(lcov, "/repo"), { "src/a.ts": 50 });
	});

	test("compareCoverage fails drops beyond the tolerance only", () => {
		const result = compareCoverage(
			{ "src/a.ts": 80, "src/b.ts": 50, "src/gone.ts": 10, "src/up.ts": 10 },
			{ "src/a.ts": 79.6, "src/b.ts": 49, "src/new.ts": 0, "src/up.ts": 20 },
			0.5,
			() => false,
		);
		assert.deepStrictEqual(result, {
			drops: [{ file: "src/b.ts", baseline: 50, current: 49 }],
			added: ["src/new.ts"],
			raised: 1,
		});
	});

	test("compareCoverage treats an existing file missing from the report as 0%", () => {
		const result = compareCoverage(
			{ "src/kept.ts": 40, "src/deleted.ts": 40, "src/zero.ts": 0 },
			{},
			0.5,
			(file) => file !== "src/deleted.ts",
		);
		assert.deepStrictEqual(result.drops, [
			{ file: "src/kept.ts", baseline: 40, current: 0 },
		]);
	});
});

describe("coverage ratchet against the committed baseline", () => {
	const root = resolve(import.meta.dirname, "..", "..");
	const baseline: Record<string, number> = JSON.parse(
		readFileSync(join(root, "tests", "unit", "coverage-baseline.json"), "utf8"),
	);

	/** Runs the ratchet on an lcov report built from `coverage`. */
	function ratchet(coverage: Record<string, number>) {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-ratchet-test-"));
		try {
			const lcov = join(dir, "lcov.info");
			writeFileSync(
				lcov,
				Object.entries(coverage)
					.map(
						([file, pct]) =>
							`SF:${join(root, file)}\nLF:10000\nLH:${Math.round(pct * 100)}\nend_of_record`,
					)
					.join("\n"),
			);
			const env = { ...process.env };
			delete env.GITHUB_STEP_SUMMARY;
			return spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					join(root, "scripts", "coverage-ratchet.ts"),
					"--from",
					lcov,
				],
				{ cwd: root, encoding: "utf8", env },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("the baseline records real coverage", () => {
		const files = Object.keys(baseline);
		assert.ok(files.length > 50, `only ${files.length} files in the baseline`);
		assert.ok(files.some((file) => (baseline[file] ?? 0) > 0));
	});

	test("coverage equal to the baseline passes", () => {
		const result = ratchet(baseline);
		assert.strictEqual(result.status, 0, result.stdout + result.stderr);
	});

	test("lowering one file below its baseline fails", () => {
		const [file, pct] = Object.entries(baseline).find(([, p]) => p >= 2) ?? [];
		assert.ok(file !== undefined && pct !== undefined);
		const result = ratchet({ ...baseline, [file]: pct - 2 });
		assert.strictEqual(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout, /dropped below the baseline/);
		assert.ok(result.stdout.includes(file), result.stdout);
	});
});

describe("in-process coverage preload", () => {
	test("keeps the test process's coverage and drops its children's", () => {
		const dir = mkdtempSync(join(tmpdir(), "c8ctl-cov-preload-"));
		try {
			const coverage = join(dir, "coverage");
			const script = join(dir, "spawns.mjs");
			writeFileSync(
				script,
				[
					'import { spawnSync } from "node:child_process";',
					"const child = spawnSync(process.execPath, [",
					'\t"-e",',
					'\t"process.stdout.write(String(process.env.NODE_V8_COVERAGE))",',
					"]);",
					"process.stdout.write(child.stdout.toString());",
				].join("\n"),
			);
			const preload = pathToFileURL(
				resolve("tests/utils/in-process-coverage.ts"),
			).href;
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--import", preload, script],
				{ env: { ...process.env, NODE_V8_COVERAGE: coverage } },
			);
			assert.strictEqual(result.status, 0, result.stderr.toString());
			assert.strictEqual(result.stdout.toString(), "undefined");
			const dumps = readdirSync(coverage).filter((f) => f.endsWith(".json"));
			assert.strictEqual(dumps.length, 1, dumps.join(", "));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
