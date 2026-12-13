/**
 * Fake-clock tests for watchTree's recovery when a symlink target, or a
 * folder above it, is recreated or replaced while the watcher is being set
 * up (#1154, review of https://github.com/camunda/c8ctl/pull/1118).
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
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { usesTreeWatch, watchTree } from "../../src/utils/index.ts";

const skip = !usesTreeWatch() && "watchTree is used only on Linux";

// Captured before the clock is faked.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

const POLL_MS = 1000;

describe("watchTree races during setup (fake clock)", { skip }, () => {
	let dir: string;
	let handle: { close: () => void } | undefined;
	const events: string[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tree-watch-race-"));
		events.length = 0;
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

	/** Let pending fs events arrive, then advance the fake clock. */
	const settle = async (): Promise<void> => {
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
		await settle();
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
		await settle();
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
		await settle();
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
		await settle();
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
		await settle();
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
		await settle();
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
		await settle();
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
		await settle();
		await expectSave(target, "alias.bpmn");
	});
});
