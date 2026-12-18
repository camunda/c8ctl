/**
 * Fake-clock tests for watchTree's recovery when a symlink target, or a
 * folder above it, is recreated or replaced while the watcher is being set
 * up.
 *
 * The clock that drives the retry and link-signature timers is faked, so
 * each test decides exactly when the watcher re-checks; file system events
 * still come from the real `fs.watch`, waited for with the real timers.
 */
import assert from "node:assert";
import {
	type FSWatcher,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { usesTreeWatch, watchTree } from "../../src/utils/index.ts";

const skip = !usesTreeWatch() && "watchTree is used only on Linux";

// Captured before the clock is faked.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

const POLL_MS = 1000;
const fsCjs: typeof import("node:fs") = createRequire(import.meta.url)(
	"node:fs",
);

describe("watchTree races during setup (fake clock)", { skip }, () => {
	let dir: string;
	let handle: { close: () => void } | undefined;
	const events: string[] = [];
	/** Every path a watcher was armed on, in order. */
	const armed: string[] = [];

	beforeEach(() => {
		// watchTree records real paths; on macOS TMPDIR is a symlink.
		dir = realpathSync(mkdtempSync(join(tmpdir(), "tree-watch-race-")));
		events.length = 0;
		armed.length = 0;
		fired = false;
		mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	});
	afterEach(() => {
		handle?.close();
		handle = undefined;
		mock.timers.reset();
		rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Start watching `root`; `during(path)` runs right after the watcher
	 * for `path` is armed, i.e. in the middle of the watch's setup.
	 */
	const start = (root: string, during: (path: string) => void): void => {
		handle = watchTree(
			root,
			(_e, f) => {
				if (f !== null) events.push(f);
			},
			{ onBadEntry: () => {}, onHealthy: () => {} },
			{
				retryMs: POLL_MS,
				pollMs: POLL_MS,
				watchFn: (path, l): FSWatcher => {
					const w = watch(path, l);
					armed.push(path);
					during(path);
					return w;
				},
			},
		);
		assert.ok(fired, "the setup race was not triggered");
	};
	let fired = false;
	/** Run `fn` once, right after the first watcher on a path ending in `match` is armed. */
	const once =
		(match: string, fn: () => void): ((path: string) => void) =>
		(path: string) => {
			if (fired || !path.endsWith(match)) return;
			fired = true;
			fn();
		};

	/**
	 * Advance the fake clock before any fs event can be delivered, so that
	 * recovery comes from polling, not from event-driven re-arming; when
	 * `rearmed` is given, assert the tick itself re-armed a watcher on a
	 * path ending in it. Then let events arrive and tick again.
	 */
	const settle = async (rearmed?: string): Promise<void> => {
		const before = armed.length;
		mock.timers.tick(POLL_MS);
		mock.timers.tick(POLL_MS);
		if (rearmed !== undefined) {
			const fresh = armed.slice(before);
			assert.ok(
				fresh.some((p) => p.endsWith(rearmed)),
				`polling did not re-arm "${rearmed}"; re-armed: ${fresh.join(", ")}`,
			);
		}
		await sleep(50);
		mock.timers.tick(POLL_MS);
		await sleep(50);
		mock.timers.tick(POLL_MS);
		await sleep(50);
	};
	const expectSave = async (file: string, event: string): Promise<void> => {
		events.length = 0;
		writeFileSync(file, `${Date.now()}`);
		for (let i = 0; i < 100 && !events.includes(event); i++) await sleep(10);
		assert.ok(
			events.includes(event),
			`no "${event}" event; events: ${events.join(", ")}`,
		);
	};

	test("a file-symlink target deleted and recreated during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		const target = join(dir, "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(
			root,
			once("shared", () => {
				unlinkSync(target);
				writeFileSync(target, "b");
			}),
		);
		await settle();
		await expectSave(target, "alias.bpmn");
	});

	test("a file-symlink target folder removed and recreated during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		const target = join(dir, "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(
			root,
			once("shared", () => {
				rmSync(join(dir, "shared"), { recursive: true });
				mkdirSync(join(dir, "shared"));
				writeFileSync(target, "b");
			}),
		);
		await settle("shared");
		await expectSave(target, "alias.bpmn");
	});

	test("a file-symlink target folder swapped atomically during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		const target = join(dir, "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(
			root,
			once("shared", () => {
				mkdirSync(join(dir, "shared.new"));
				writeFileSync(join(dir, "shared.new", "main.bpmn"), "b");
				renameSync(join(dir, "shared"), join(dir, "old"));
				renameSync(join(dir, "shared.new"), join(dir, "shared"));
			}),
		);
		await settle("shared");
		await expectSave(target, "alias.bpmn");
	});

	test("the parent of a file-symlink target folder replaced during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		const target = join(dir, "ext", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(
			root,
			once("shared", () => {
				mkdirSync(join(dir, "ext2", "shared"), { recursive: true });
				writeFileSync(join(dir, "ext2", "shared", "main.bpmn"), "b");
				rmSync(join(dir, "ext"), { recursive: true });
				renameSync(join(dir, "ext2"), join(dir, "ext"));
			}),
		);
		await settle("shared");
		await expectSave(target, "alias.bpmn");
	});

	test("the parent of a file-symlink target folder replaced while its parent watch is armed", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		const target = join(dir, "ext", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		// `ext` is armed as the target folder's parent watch, after the
		// target folder's own watcher.
		start(
			root,
			once(`${join("ext")}`, () => {
				mkdirSync(join(dir, "ext2", "shared"), { recursive: true });
				writeFileSync(join(dir, "ext2", "shared", "main.bpmn"), "b");
				renameSync(join(dir, "ext"), join(dir, "ext.old"));
				renameSync(join(dir, "ext2"), join(dir, "ext"));
			}),
		);
		await settle("shared");
		await expectSave(target, "alias.bpmn");
	});

	test("a folder-symlink target removed and recreated during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		symlinkSync(join(dir, "shared"), join(root, "alias"));
		start(
			root,
			once("alias", () => {
				rmSync(join(dir, "shared"), { recursive: true });
				mkdirSync(join(dir, "shared"));
			}),
		);
		await settle("alias");
		await expectSave(join(dir, "shared", "x.bpmn"), join("alias", "x.bpmn"));
	});

	test("the parent of a folder-symlink target replaced during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		symlinkSync(join(dir, "ext", "shared"), join(root, "alias"));
		start(
			root,
			once("alias", () => {
				mkdirSync(join(dir, "ext2", "shared"), { recursive: true });
				renameSync(join(dir, "ext"), join(dir, "ext.old"));
				renameSync(join(dir, "ext2"), join(dir, "ext"));
			}),
		);
		await settle("alias");
		await expectSave(
			join(dir, "ext", "shared", "x.bpmn"),
			join("alias", "x.bpmn"),
		);
	});

	test("a symlink retargeted during setup is resolved again", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "a"));
		mkdirSync(join(dir, "b"));
		writeFileSync(join(dir, "a", "main.bpmn"), "a");
		writeFileSync(join(dir, "b", "main.bpmn"), "b");
		const link = join(root, "alias.bpmn");
		symlinkSync(join(dir, "a", "main.bpmn"), link);
		start(
			root,
			once(`${join(dir, "a").slice(-2)}`, () => {
				unlinkSync(link);
				symlinkSync(join(dir, "b", "main.bpmn"), link);
			}),
		);
		await settle(join(dir, "b"));
		await expectSave(join(dir, "b", "main.bpmn"), "alias.bpmn");
	});

	test("a dangling symlink whose target appears during setup", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		const target = join(dir, "shared", "main.bpmn");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(
			root,
			once(dir.slice(-6), () => {
				mkdirSync(join(dir, "shared"));
				writeFileSync(target, "a");
			}),
		);
		await settle("shared");
		await expectSave(target, "alias.bpmn");
	});

	test("a watched target folder replaced with the same inode but a new birth time", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		const shared = join(dir, "shared");
		const target = join(shared, "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(
			root,
			once("shared", () => {}),
		);
		// Simulate inode reuse: same dev and inode, later birth time.
		const realStat = fsCjs.statSync;
		const stat = mock.method(fsCjs, "statSync", (...args: unknown[]) => {
			const s = Reflect.apply(realStat, fsCjs, args);
			if (s && args[0] === shared)
				Object.defineProperty(s, "birthtimeMs", { value: s.birthtimeMs + 1 });
			return s;
		});
		syncBuiltinESMExports();
		try {
			await settle("shared");
			await expectSave(target, "alias.bpmn");
		} finally {
			stat.mock.restore();
			syncBuiltinESMExports();
		}
	});
});

describe("watchTree: a folder removed while it is armed (#1446)", {
	skip,
}, () => {
	let dir: string;
	let handle: { close: () => void } | undefined;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "tree-watch-gone-")));
		mkdirSync(join(dir, "logs", "a", "b"), { recursive: true });
	});
	afterEach(() => {
		handle?.close();
		handle = undefined;
		rmSync(dir, { recursive: true, force: true });
	});

	const run = (
		watchFn: (path: string, l: Parameters<typeof watch>[1]) => FSWatcher,
	) => {
		const bad: string[] = [];
		let healthy = 0;
		handle = watchTree(
			dir,
			() => {},
			{
				onBadEntry: (p) => bad.push(p),
				onHealthy: () => healthy++,
			},
			{
				retryMs: 60_000,
				pollMs: 60_000,
				watchFn: (path, l): FSWatcher => watchFn(path, l),
			},
		);
		return { bad, healthy: () => healthy };
	};

	test("removed after the watcher is armed (readdir fails): not reported", () => {
		const r = run((path, l) => {
			const w = watch(path, l);
			if (path.endsWith(join("logs", "a")))
				rmSync(path, { recursive: true, force: true });
			return w;
		});
		assert.deepStrictEqual(r.bad, []);
		assert.strictEqual(r.healthy(), 0);
	});

	test("removed before the watcher is armed (watch fails): not reported", () => {
		const r = run((path, l) => {
			if (path.endsWith(join("logs", "a"))) {
				rmSync(path, { recursive: true, force: true });
				const e = Object.assign(new Error(`ENOENT: ${path}`), {
					code: "ENOENT",
				});
				throw e;
			}
			return watch(path, l);
		});
		assert.deepStrictEqual(r.bad, []);
		assert.strictEqual(r.healthy(), 0);
	});
});
