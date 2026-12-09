/**
 * Deterministic watch startup (#977): the baseline is recorded before the
 * native watch is attached, a rescan right after attaching picks up a
 * change made in between, and every report (native event or poll hit) is
 * deduplicated by content. Exercised in both watch modes — native events
 * and polling only (a backend that delivers no events yet, as FSEvents) —
 * with fake timers, never sleeps.
 */

import assert from "node:assert";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
	contentHash,
	DeployLedger,
	startStartupReconcile,
} from "../../src/utils/index.ts";

const INTERVAL = 250;
const DURATION = 5000;
const DEBOUNCE = 200;

let dir: string;
let file: string;

beforeEach(() => {
	mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	dir = mkdtempSync(join(tmpdir(), "c8ctl-watch-dedup-"));
	file = join(dir, "a.bpmn");
	writeFileSync(file, "<v1/>");
});

afterEach(() => {
	mock.timers.reset();
	rmSync(dir, { recursive: true, force: true });
});

const statOf = (path: string): string => {
	try {
		const s = statSync(path, { bigint: true });
		// Stat alone misses a same-size rewrite within one timestamp tick.
		return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${contentHash(path)}`;
	} catch {
		return "-";
	}
};

/**
 * Advance fake time in small steps: one large `tick` moves `Date` to its
 * end before the interval callbacks run, unlike real time.
 */
const advance = (ms: number): void => {
	for (let t = 0; t < ms; t += 50) mock.timers.tick(50);
};

type Mode = "native" | "polling";

/**
 * A watcher pipeline as `c8 watch` composes it: baseline → attach →
 * reconcile, with every report debounced and gated by the ledger.
 */
function startWatcher(mode: Mode, beforeAttach: () => void = () => {}) {
	const deployed: string[] = [];
	const ledger = new DeployLedger();
	let debounce: ReturnType<typeof setTimeout> | undefined;
	const report = (path: string) => {
		if (debounce) clearTimeout(debounce);
		debounce = setTimeout(() => {
			if (ledger.claim(path, [path])) deployed.push(contentHash(path));
		}, DEBOUNCE);
	};
	// 1. Initial discovery: record the file set (stat + content hash).
	const baseline = new Map([[file, statOf(file)]]);
	ledger.record(file, [file]);
	// A change landing between discovery and attaching the watch.
	beforeAttach();
	// 2. Attach the native watch (polling mode: no events are delivered).
	const nativeEvent = (path: string) => {
		if (mode === "native") report(path);
	};
	// 3. Rescan after attach, then poll for the startup window.
	const reconciler = startStartupReconcile({
		baseline,
		scan: () => new Map([[file, statOf(file)]]),
		fingerprintOf: statOf,
		onChange: report,
		intervalMs: INTERVAL,
		durationMs: DURATION,
	});
	return { deployed, nativeEvent, stop: reconciler.stop };
}

for (const mode of ["native", "polling"] as const) {
	describe(`watch startup (${mode} mode)`, () => {
		test("a change between discovery and attach deploys exactly once", () => {
			const w = startWatcher(mode, () => writeFileSync(file, "<v2/>"));
			// The change's own native event arrives late, after the rescan.
			advance(INTERVAL);
			w.nativeEvent(file);
			advance(DURATION * 2);
			w.nativeEvent(file);
			advance(DEBOUNCE * 2);
			w.stop();
			assert.deepStrictEqual(w.deployed, [contentHash(file)]);
		});

		test("a change during the startup window deploys exactly once", () => {
			const w = startWatcher(mode);
			advance(INTERVAL);
			writeFileSync(file, "<v2/>");
			w.nativeEvent(file);
			advance(DURATION * 2);
			w.stop();
			assert.strictEqual(w.deployed.length, 1);
		});

		test("delayed duplicate events for unchanged content deploy nothing", () => {
			const w = startWatcher(mode);
			for (let i = 0; i < 5; i++) {
				w.nativeEvent(file);
				advance(DEBOUNCE * 2);
			}
			advance(DURATION * 2);
			w.nativeEvent(file);
			advance(DEBOUNCE * 2);
			w.stop();
			assert.deepStrictEqual(w.deployed, []);
		});
	});
}

describe("startStartupReconcile", () => {
	test("rescans synchronously on start and stops after the window", () => {
		const scans: number[] = [];
		const r = startStartupReconcile({
			baseline: new Map(),
			scan: () => {
				scans.push(Date.now());
				return new Map();
			},
			fingerprintOf: () => "-",
			onChange: () => {},
			intervalMs: INTERVAL,
			durationMs: DURATION,
		});
		assert.strictEqual(scans.length, 1, "rescan right after attach");
		advance(DURATION * 3);
		const after = scans.length;
		assert.ok(after <= DURATION / INTERVAL + 2, `scans: ${after}`);
		advance(DURATION);
		assert.strictEqual(scans.length, after, "stopped after the window");
		r.stop();
	});

	test("reports a file that left the snapshot only if it changed on disk", () => {
		const changes: string[] = [];
		startStartupReconcile({
			baseline: new Map([
				["kept", "1"],
				["gone", "2"],
			]),
			scan: () => new Map(),
			fingerprintOf: (f) => (f === "kept" ? "1" : "-"),
			onChange: (f) => changes.push(f),
			intervalMs: INTERVAL,
			durationMs: 0,
		});
		assert.deepStrictEqual(changes, ["gone"]);
	});
});

describe("DeployLedger", () => {
	test("forget makes the same content deploy again", () => {
		const ledger = new DeployLedger();
		assert.strictEqual(ledger.claim(file, [file]), true);
		assert.strictEqual(ledger.claim(file, [file]), false);
		ledger.forget(file);
		assert.strictEqual(ledger.claim(file, [file]), true);
	});

	test("a changed file set (deletion) is not a duplicate", () => {
		const other = join(dir, "b.bpmn");
		writeFileSync(other, "<b/>");
		const ledger = new DeployLedger();
		ledger.record(dir, [file, other]);
		rmSync(other);
		assert.strictEqual(ledger.claim(dir, [file]), true);
	});

	test("contentHash distinguishes missing and unreadable files", () => {
		assert.strictEqual(contentHash(join(dir, "missing")), "-");
		assert.match(contentHash(dir), /^err:/);
	});
});
