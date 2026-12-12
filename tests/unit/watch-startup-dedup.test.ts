/**
 * Deterministic watch startup: the baseline is recorded before the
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
	contentHashAsync,
	DeployLedger,
	mapBounded,
	startStartupReconcile,
	submittedDiffers,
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

	test("stops after the window even when every scan fails", async () => {
		let scans = 0;
		const r = startStartupReconcile({
			baseline: new Map(),
			scan: () => {
				scans++;
				return Promise.reject(new Error("unreadable .c8ignore"));
			},
			fingerprintOf: () => "-",
			onChange: () => {},
			intervalMs: INTERVAL,
			durationMs: DURATION,
		});
		const run = async (ms: number) => {
			for (let t = 0; t < ms; t += 50) {
				mock.timers.tick(50);
				await new Promise((resolve) => setImmediate(resolve));
			}
		};
		await run(DURATION * 3);
		const after = scans;
		assert.ok(after > 1, `failed scans are retried: ${after}`);
		await run(DURATION);
		assert.strictEqual(scans, after, "stopped after the window");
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

	test("steady mode entered by the initial scan leaves no timer after stop", () => {
		// A leaked interval only keeps the process alive (its tick is a
		// no-op once stopped), so count live intervals directly.
		const live = new Set<unknown>();
		const realSet = globalThis.setInterval;
		const realClear = globalThis.clearInterval;
		const trackedSet = (...args: Parameters<typeof setInterval>) => {
			const handle = realSet(...args);
			live.add(handle);
			return handle;
		};
		const trackedClear = (handle: Parameters<typeof clearInterval>[0]) => {
			live.delete(handle);
			realClear(handle);
		};
		Object.assign(globalThis, {
			setInterval: trackedSet,
			clearInterval: trackedClear,
		});
		try {
			const r = startStartupReconcile({
				baseline: new Map(),
				scan: () => new Map(),
				fingerprintOf: () => "-",
				onChange: () => {},
				intervalMs: INTERVAL,
				durationMs: 0,
				steadyIntervalMs: INTERVAL * 2,
			});
			assert.strictEqual(live.size, 1, "one interval while steady");
			r.stop();
			assert.strictEqual(live.size, 0, "no interval survives stop()");
		} finally {
			Object.assign(globalThis, {
				setInterval: realSet,
				clearInterval: realClear,
			});
		}
	});
});

describe("DeployLedger", () => {
	test("recordSubmitted: content submitted after the claim is not redeployed", () => {
		const hashes: Record<string, string> = { [file]: "A" };
		const ledger = new DeployLedger((f) => hashes[f] ?? "-");
		const claimed = ledger.claim(file, [file]);
		assert.ok(claimed);
		// A save lands before the deploy reads: B is submitted and stays.
		hashes[file] = "B";
		ledger.recordSubmitted(file, claimed, new Map([[file, "B"]]));
		assert.strictEqual(ledger.claim(file, [file]), null, "B is a duplicate");
		// Undo back to the claimed content still deploys.
		hashes[file] = "A";
		assert.ok(ledger.claim(file, [file]), "undo to A deploys");
	});

	test("recordSubmitted: keeps unsubmitted metadata, matches normalized paths", () => {
		const meta = "/p/camunda.json";
		const hashes: Record<string, string> = { "/p/a.bpmn": "A", [meta]: "M" };
		const ledger = new DeployLedger((f) => hashes[f] ?? "-");
		const claimed = ledger.claim("k", ["/p/a.bpmn", meta]);
		assert.ok(claimed);
		hashes["/p/a.bpmn"] = "B";
		ledger.recordSubmitted(
			"k",
			claimed,
			new Map([["/real/a.bpmn", "B"]]),
			(p) => p.replace("/real/", "/p/"),
		);
		assert.strictEqual(ledger.claim("k", ["/p/a.bpmn", meta]), null);
	});

	test("recordSubmitted: an unclaimed submitted file changes the set", () => {
		const hashes: Record<string, string> = { "/p/a.bpmn": "A" };
		const ledger = new DeployLedger((f) => hashes[f] ?? "-");
		const claimed = ledger.claim("k", ["/p/a.bpmn"]);
		assert.ok(claimed);
		ledger.recordSubmitted(
			"k",
			claimed,
			new Map([
				["/p/a.bpmn", "A"],
				["/p/b.bpmn", "X"],
			]),
		);
		hashes["/p/b.bpmn"] = "X";
		assert.strictEqual(ledger.claim("k", ["/p/a.bpmn", "/p/b.bpmn"]), null);
		assert.ok(ledger.claim("k", ["/p/a.bpmn"]), "b removed deploys");
	});

	test("forget makes the same content deploy again", () => {
		const ledger = new DeployLedger();
		assert.strictEqual(ledger.claim(file, [file]) !== null, true);
		assert.strictEqual(ledger.claim(file, [file]) !== null, false);
		ledger.forget(file);
		assert.strictEqual(ledger.claim(file, [file]) !== null, true);
	});

	test("a changed file set (deletion) is not a duplicate", () => {
		const other = join(dir, "b.bpmn");
		writeFileSync(other, "<b/>");
		const ledger = new DeployLedger();
		ledger.record(dir, [file, other]);
		rmSync(other);
		assert.strictEqual(ledger.claim(dir, [file]) !== null, true);
	});

	test("contentHash distinguishes missing and unreadable files", () => {
		assert.strictEqual(contentHash(join(dir, "missing")), "-");
		assert.match(contentHash(dir), /^err:/);
	});
});

describe("submitted-content check", () => {
	test("edit then undo during a deploy: the undo is not a duplicate", () => {
		// Claimed A, the deploy read and sent B, then A was restored.
		writeFileSync(file, "<a/>");
		const ledger = new DeployLedger();
		const claimed = ledger.claim(file, [file]);
		assert.ok(claimed);
		writeFileSync(file, "<b/>");
		const submitted = new Map([[file, contentHash(file)]]);
		assert.strictEqual(submittedDiffers(claimed, submitted), true);
		ledger.forget(file);
		writeFileSync(file, "<a/>");
		assert.notStrictEqual(ledger.claim(file, [file]), null);
	});

	test("save A, deploy reads B, undo to A: the undo deploys and B is a duplicate", () => {
		// The ledger records the buffers the deploy submitted, not the claim.
		writeFileSync(file, "<a/>");
		const ledger = new DeployLedger();
		ledger.record(file, [file]);
		writeFileSync(file, "<a2/>");
		const claimed = ledger.claim(file, [file]);
		assert.ok(claimed, "save A deploys");
		writeFileSync(file, "<b/>");
		const submitted = new Map([[file, contentHash(file)]]);
		assert.strictEqual(submittedDiffers(claimed, submitted), true);
		ledger.recordSubmitted(file, claimed, submitted);
		assert.strictEqual(
			ledger.claim(file, [file]),
			null,
			"B (what was deployed) is a duplicate",
		);
		writeFileSync(file, "<a2/>");
		assert.notStrictEqual(
			ledger.claim(file, [file]),
			null,
			"undo back to A deploys",
		);
	});

	test("the same content submitted as claimed keeps the record", () => {
		const ledger = new DeployLedger();
		const claimed = ledger.record(file, [file]);
		const submitted = new Map([[file, contentHash(file)]]);
		assert.strictEqual(submittedDiffers(claimed, submitted), false);
		assert.strictEqual(ledger.claim(file, [file]), null);
	});

	test("a submitted file that was never claimed is a difference", () => {
		const claimed = new Map([[file, contentHash(file)]]);
		const submitted = new Map([
			[file, contentHash(file)],
			[join(dir, "other.bpmn"), "x"],
		]);
		assert.strictEqual(submittedDiffers(claimed, submitted), true);
	});

	test("a claimed file missing from the submission is a difference", () => {
		// b.bpmn removed before collection (only a.bpmn sent), then restored.
		const claimed = new Map([
			["/p/a.bpmn", "ha"],
			["/p/b.bpmn", "hb"],
		]);
		const submitted = new Map([["/p/a.bpmn", "ha"]]);
		assert.strictEqual(submittedDiffers(claimed, submitted), true);
	});

	test("claimed metadata (camunda.json) need not be submitted", () => {
		const claimed = new Map([
			["/p/a.bpmn", "ha"],
			["/p/camunda.json", "hc"],
		]);
		const submitted = new Map([["/p/a.bpmn", "ha"]]);
		const isMeta = (p: string) => p.endsWith("/camunda.json");
		assert.strictEqual(
			submittedDiffers(claimed, submitted, (p) => p, isMeta),
			false,
		);
	});

	test("paths are compared after normalization (e.g. real path)", () => {
		const claimed = new Map([["/link/a.bpmn", "h"]]);
		const submitted = new Map([["/real/a.bpmn", "h"]]);
		const normalize = (p: string) => p.replace("/link/", "/real/");
		assert.strictEqual(submittedDiffers(claimed, submitted, normalize), false);
	});
});

describe("async startup scan", () => {
	test("contentHashAsync matches contentHash, including missing files", async () => {
		assert.strictEqual(await contentHashAsync(file), contentHash(file));
		const missing = join(dir, "missing.bpmn");
		assert.strictEqual(await contentHashAsync(missing), "-");
	});

	test("mapBounded keeps order and bounds concurrency", async () => {
		mock.timers.reset();
		let active = 0;
		let peak = 0;
		const out = await mapBounded([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((r) => setImmediate(r));
			active--;
			return n * 2;
		});
		assert.deepStrictEqual(out, [2, 4, 6, 8, 10, 12, 14]);
		assert.ok(peak <= 3, `peak ${peak}`);
	});

	test("mapBounded starts no further item once its signal is aborted", async () => {
		mock.timers.reset();
		const ac = new AbortController();
		const started: number[] = [];
		await mapBounded(
			[1, 2, 3, 4, 5, 6],
			2,
			async (n) => {
				started.push(n);
				if (n === 2) ac.abort();
				await new Promise((r) => setImmediate(r));
				return n;
			},
			ac.signal,
		);
		assert.deepStrictEqual(started, [1, 2]);
	});

	test("contentHashAsync stops reading when its signal is aborted", async () => {
		mock.timers.reset();
		const ac = new AbortController();
		ac.abort();
		assert.notStrictEqual(
			await contentHashAsync(file, ac.signal),
			contentHash(file),
		);
	});

	test("a tick never starts while an async scan is still running", async () => {
		let scans = 0;
		let release: (() => void) | undefined;
		const changes: string[] = [];
		const r = startStartupReconcile({
			baseline: new Map([["f", "1"]]),
			scan: () => {
				scans++;
				return new Promise((resolve) => {
					release = () => resolve(new Map([["f", "2"]]));
				});
			},
			fingerprintOf: () => "-",
			onChange: (f) => changes.push(f),
			intervalMs: INTERVAL,
			durationMs: DURATION,
		});
		advance(INTERVAL * 4);
		assert.strictEqual(scans, 1, "no overlapping scan");
		release?.();
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepStrictEqual(changes, ["f"]);
		r.stop();
	});
});
