/**
 * Direct tests of watchTree's per-folder watching (#929, review of
 * https://github.com/camunda/c8ctl/pull/1070).
 */

import assert from "node:assert";
import type { FSWatcher } from "node:fs";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	findMissing,
	usesTreeWatch,
	watchTree,
} from "../../src/utils/index.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import { pollUntil } from "../utils/polling.ts";

const skip = !usesTreeWatch() && "watchTree is used only on Linux";
const WATCH_EVENT_TIMEOUT_MS = DEFAULT_CLI_TIMEOUT;
const WATCH_EVENT_POLL_MS = 10;
const WRITE_RETRY_WINDOW_MS = 100;

describe("watchTree", { skip }, () => {
	let dir: string;
	let handle: { close: () => void } | undefined;
	const events: string[] = [];
	/** Every notification with its type, for checks that must tell a
	 * content edit (`change`) from a structural one (`rename`). */
	const typed: { type: string; file: string }[] = [];
	let lastEventAt = 0;
	const warnings: string[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tree-watch-"));
		events.length = 0;
		typed.length = 0;
		warnings.length = 0;
	});
	afterEach(() => {
		handle?.close();
		handle = undefined;
		rmSync(dir, { recursive: true, force: true });
	});

	const start = (
		root: string,
		watchFn?: Parameters<typeof watchTree>[3]["watchFn"],
	): void => {
		handle = watchTree(
			root,
			(e, f) => {
				lastEventAt = Date.now();
				if (f !== null) {
					events.push(f);
					typed.push({ type: e, file: f });
				}
			},
			{ onBadEntry: (p) => warnings.push(p), onHealthy: () => {} },
			{ retryMs: 20, watchFn },
		);
	};
	const until = async (cond: () => boolean): Promise<void> => {
		const observed = await pollUntil(
			async () => cond(),
			WATCH_EVENT_TIMEOUT_MS,
			WATCH_EVENT_POLL_MS,
		);
		assert.ok(
			observed,
			`No watch event arrived within ${WATCH_EVENT_TIMEOUT_MS}ms; events: ${events.join(", ")}`,
		);
	};

	/**
	 * Write `file` until the write is reported as a `change` of `expected`.
	 * After a structural change the watch on `file` may be re-armed a
	 * moment later, and callbacks from before the change may still be
	 * queued. Clearing the recorded events does not discard those, and
	 * structural notifications (re-arms) report `expected` too, so each
	 * attempt first waits until no notification has arrived for a quiet
	 * period, then writes and accepts only a `change` notification of
	 * `expected`, never a `rename`. A broken re-arm therefore fails.
	 * Each write gets a short retry window; all attempts share a generous safety deadline.
	 */
	const untilWriteReported = async (
		file: string,
		expected: string,
		options: {
			timeoutMs?: number;
			write?: (path: string, contents: string) => void;
		} = {},
	): Promise<void> => {
		const { timeoutMs = WATCH_EVENT_TIMEOUT_MS, write = writeFileSync } =
			options;
		const quietMs = 50;
		const deadline = Date.now() + timeoutMs;
		const sleep = () => new Promise((r) => setTimeout(r, 10));
		const changeReported = () =>
			typed.some((t) => t.type === "change" && t.file === expected);
		for (let attempt = 0; Date.now() < deadline; attempt++) {
			while (Date.now() < deadline && Date.now() - lastEventAt < quietMs)
				await sleep();
			if (Date.now() >= deadline) break;
			// A queued callback can arrive during the quiet period after polling times out.
			if (attempt > 0 && changeReported()) return;
			typed.length = 0;
			write(file, `write-${attempt}`);
			const observationWindow = Math.min(
				deadline - Date.now(),
				WRITE_RETRY_WINDOW_MS,
			);
			if (observationWindow <= 0) break;
			const reported = await pollUntil(
				async () => changeReported(),
				observationWindow,
				WATCH_EVENT_POLL_MS,
			);
			if (reported || changeReported()) return;
		}
		assert.fail(
			`No write to ${file} was reported as a change of ${expected} within ${timeoutMs}ms`,
		);
	};

	test("reports an edit to an external file-symlink target under the link's path", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		writeFileSync(join(dir, "shared", "main.bpmn"), "a");
		symlinkSync(join(dir, "shared", "main.bpmn"), join(root, "alias.bpmn"));
		start(root);
		writeFileSync(join(dir, "shared", "main.bpmn"), "b");
		await until(() => events.includes("alias.bpmn"));
	});

	test("keeps reporting an external file-symlink target after an atomic save", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		const target = join(dir, "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(root);
		writeFileSync(join(dir, "shared", ".tmp"), "b");
		renameSync(join(dir, "shared", ".tmp"), target);
		await until(() => events.includes("alias.bpmn"));
		await untilWriteReported(target, "alias.bpmn");
	});

	test("reports and retries a file-symlink target that cannot be watched", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		writeFileSync(join(dir, "shared", "main.bpmn"), "a");
		symlinkSync(join(dir, "shared", "main.bpmn"), join(root, "alias.bpmn"));
		let failures = 2;
		let healthy = 0;
		handle = watchTree(
			root,
			(_e, f) => {
				if (f !== null) events.push(f);
			},
			{ onBadEntry: (p) => warnings.push(p), onHealthy: () => healthy++ },
			{
				retryMs: 20,
				watchFn: (path, l) => {
					if (path === realpathSync(join(dir, "shared")) && failures-- > 0)
						throw Object.assign(new Error("denied"), { code: "EACCES" });
					return watch(path, l);
				},
			},
		);
		assert.deepStrictEqual(warnings, [join(root, "alias.bpmn")]);
		await until(() => healthy === 1);
		assert.strictEqual(warnings.length, 1);
		writeFileSync(join(dir, "shared", "main.bpmn"), "b");
		await until(() => events.includes("alias.bpmn"));
	});

	for (const code of ["ENOSPC", "EMFILE", "ENFILE"]) {
		test(`fails startup when watching a folder symlink target's parent hits ${code}`, () => {
			const root = join(dir, "w");
			mkdirSync(root, { recursive: true });
			mkdirSync(join(dir, "ext", "target"), { recursive: true });
			symlinkSync(join(dir, "ext", "target"), join(root, "link"));
			const parent = realpathSync(join(dir, "ext"));
			assert.throws(
				() =>
					start(root, (path, l) => {
						if (path === parent)
							throw Object.assign(new Error(`${code}: limit`), { code });
						return watch(path, l);
					}),
				(error: unknown) =>
					error instanceof Error && error.message.startsWith(code),
			);
		});
	}

	test("reports an async limit error on a folder symlink target's parent watcher", async () => {
		const root = join(dir, "w");
		mkdirSync(root, { recursive: true });
		mkdirSync(join(dir, "ext", "target"), { recursive: true });
		symlinkSync(join(dir, "ext", "target"), join(root, "link"));
		const parent = realpathSync(join(dir, "ext"));
		let parentWatcher: FSWatcher | undefined;
		const limits: Error[] = [];
		handle = watchTree(
			root,
			() => {},
			{
				onBadEntry: (p) => warnings.push(p),
				onHealthy: () => {},
				onLimit: (error) => limits.push(error),
			},
			{
				retryMs: 20,
				watchFn: (path, l) => {
					const w = watch(path, l);
					if (path === parent) parentWatcher = w;
					return w;
				},
			},
		);
		assert.ok(parentWatcher, "the target's parent should be watched");
		parentWatcher.emit(
			"error",
			Object.assign(new Error("EMFILE: limit"), { code: "EMFILE" }),
		);
		assert.strictEqual(limits.length, 1);
		assert.deepStrictEqual(warnings, []);
	});

	test("watches a folder reached first through a symlink alias under its own path too", async () => {
		const root = join(dir, "w");
		mkdirSync(join(root, "resources"), { recursive: true });
		symlinkSync(join(root, "resources"), join(root, "a-alias"));
		start(root);
		writeFileSync(join(root, "resources", "main.bpmn"), "b");
		await until(() => events.includes(join("resources", "main.bpmn")));
	});

	test("reports deleting a child named like its folder (models/models)", async () => {
		const root = join(dir, "w");
		mkdirSync(join(root, "models", "models"), { recursive: true });
		start(root);
		rmSync(join(root, "models", "models"), { recursive: true });
		await until(() => events.includes(join("models", "models")));
	});

	test("re-arms a folder renamed away and recreated", async () => {
		const root = join(dir, "w");
		mkdirSync(join(root, "sub"), { recursive: true });
		start(root);
		renameSync(join(root, "sub"), join(dir, "old"));
		mkdirSync(join(root, "sub"));
		await untilWriteReported(
			join(root, "sub", "x.bpmn"),
			join("sub", "x.bpmn"),
		);
	});

	test("keeps a change delivered at the retry-window boundary", async () => {
		const root = join(dir, "w");
		const sub = join(root, "sub");
		mkdirSync(sub, { recursive: true });
		const file = join(sub, "x.bpmn");
		writeFileSync(file, "initial");
		let notifyChange: (() => void) | undefined;
		start(root, (path, listener) => {
			if (path === sub) notifyChange = () => listener("change", "x.bpmn");
			return watch(path, () => {});
		});
		assert.ok(notifyChange, "the file's parent should be watched");
		await untilWriteReported(file, join("sub", "x.bpmn"), {
			write: (path, contents) => {
				writeFileSync(path, contents);
				setTimeout(
					() => notifyChange?.(),
					WRITE_RETRY_WINDOW_MS - WATCH_EVENT_POLL_MS / 2,
				);
			},
		});
	});

	test("reports an unchanged symlink loop once across retries", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		symlinkSync("loop", join(root, "loop"));
		start(root);
		await new Promise((r) => setTimeout(r, 200));
		assert.deepStrictEqual(warnings, [join(root, "loop")]);
	});

	test("reports an unchanged symlink loop once when an event reinspects it", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		symlinkSync("loop", join(root, "loop"));
		let rootListener:
			| ((e: string, f: string | Buffer | null) => void)
			| undefined;
		handle = watchTree(
			root,
			(_e, f) => {
				if (f !== null) events.push(f);
			},
			{ onBadEntry: (p) => warnings.push(p), onHealthy: () => {} },
			{
				retryMs: 1000,
				watchFn: (path, l) => {
					if (path === root) rootListener = l;
					return watch(path, l);
				},
			},
		);
		assert.ok(rootListener);
		rootListener("change", "loop");
		rootListener("rename", "loop");
		assert.deepStrictEqual(warnings, [join(root, "loop")]);
	});

	test("follows a folder-symlink target renamed away and recreated", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		symlinkSync(join("..", "shared"), join(root, "alias"));
		start(root);
		renameSync(join(dir, "shared"), join(dir, "old"));
		await new Promise((r) => setTimeout(r, 100));
		mkdirSync(join(dir, "shared"));
		await untilWriteReported(
			join(dir, "shared", "x.bpmn"),
			join("alias", "x.bpmn"),
		);
	});
	test("follows a folder-symlink target replaced by an atomic rename", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		symlinkSync(join("..", "shared"), join(root, "alias"));
		start(root);
		mkdirSync(join(dir, "shared.new"));
		renameSync(join(dir, "shared"), join(dir, "old"));
		renameSync(join(dir, "shared.new"), join(dir, "shared"));
		await untilWriteReported(
			join(dir, "shared", "x.bpmn"),
			join("alias", "x.bpmn"),
		);
	});

	test("follows a folder-symlink target removed and recreated", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		writeFileSync(join(dir, "shared", "x.bpmn"), "a");
		symlinkSync(join("..", "shared"), join(root, "alias"));
		start(root);
		rmSync(join(dir, "shared"), { recursive: true });
		mkdirSync(join(dir, "shared"));
		writeFileSync(join(dir, "shared", "x.bpmn"), "b");
		await untilWriteReported(
			join(dir, "shared", "x.bpmn"),
			join("alias", "x.bpmn"),
		);
	});

	for (const how of ["removed and recreated", "replaced by an atomic rename"]) {
		test(`keeps reporting an external file-symlink target whose folder is ${how}`, async () => {
			const root = join(dir, "w");
			mkdirSync(root);
			mkdirSync(join(dir, "shared"));
			const target = join(dir, "shared", "main.bpmn");
			writeFileSync(target, "a");
			symlinkSync(target, join(root, "alias.bpmn"));
			start(root);
			if (how === "removed and recreated") {
				rmSync(join(dir, "shared"), { recursive: true });
				mkdirSync(join(dir, "shared"));
			} else {
				mkdirSync(join(dir, "shared.new"));
				writeFileSync(join(dir, "shared.new", "main.bpmn"), "b");
				renameSync(join(dir, "shared"), join(dir, "old"));
				renameSync(join(dir, "shared.new"), join(dir, "shared"));
			}
			writeFileSync(target, "b");
			await untilWriteReported(target, "alias.bpmn");
		});
	}

	test("keeps reporting an external file-symlink target whose folder is replaced by one with a same-named child", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared"));
		const target = join(dir, "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(root);
		mkdirSync(join(dir, "shared.new", "shared"), { recursive: true });
		writeFileSync(join(dir, "shared.new", "main.bpmn"), "b");
		renameSync(join(dir, "shared"), join(dir, "old"));
		renameSync(join(dir, "shared.new"), join(dir, "shared"));
		writeFileSync(target, "b");
		await untilWriteReported(target, "alias.bpmn");
	});

	test("keeps watching an external file-symlink target whose folder is recreated after its removal was seen", async () => {
		// Watchers see real paths; the temp dir may sit behind a symlink.
		const real = realpathSync(dir);
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		const target = join(dir, "ext", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		// Record which folders get watched, so the test waits for the removal
		// to be processed (only the surviving ancestor watched) and then for
		// the re-arm on the recreated folder, instead of sleeping.
		const armed: string[] = [];
		start(root, (path, l) => {
			const w = watch(path, l);
			armed.push(realpathSync(path));
			return w;
		});
		rmSync(join(dir, "ext"), { recursive: true });
		await until(() => armed.at(-1) === real);
		armed.length = 0;
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		writeFileSync(target, "b");
		await until(() => armed.includes(join(real, "ext", "shared")));
		events.length = 0;
		writeFileSync(target, "c");
		await until(() => events.includes("alias.bpmn"));
	});

	test("keeps reporting an external file-symlink target whose folder is removed and recreated with a same-named child", async () => {
		// Watchers see real paths; the temp dir may sit behind a symlink.
		const real = realpathSync(dir);
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared", "shared"), { recursive: true });
		const target = join(dir, "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		const armed: string[] = [];
		start(root, (path, l) => {
			const w = watch(path, l);
			armed.push(realpathSync(path));
			return w;
		});
		armed.length = 0;
		rmSync(join(dir, "shared"), { recursive: true });
		mkdirSync(join(dir, "shared", "shared"), { recursive: true });
		writeFileSync(target, "b");
		await until(() => armed.includes(join(real, "shared")));
		events.length = 0;
		writeFileSync(target, "c");
		await until(() => events.includes("alias.bpmn"));
	});

	test("keeps watching an external file-symlink target whose folders are removed one at a time", async () => {
		// Watchers see real paths; the temp dir may sit behind a symlink.
		const real = realpathSync(dir);
		const root = join(dir, "w");
		mkdirSync(root);
		// `ext/shared` holds a same-named child, so the fallback watch on
		// `ext` must also react to `ext`'s own deletion, not only to `shared`.
		mkdirSync(join(dir, "ext", "shared", "ext"), { recursive: true });
		const target = join(dir, "ext", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		const armed: string[] = [];
		start(root, (path, l) => {
			const w = watch(path, l);
			armed.push(realpathSync(path));
			return w;
		});
		armed.length = 0;
		rmSync(join(dir, "ext", "shared"), { recursive: true });
		await until(() => armed.at(-1) === join(real, "ext"));
		rmSync(join(dir, "ext"), { recursive: true });
		await until(() => armed.at(-1) === real);
		armed.length = 0;
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		writeFileSync(target, "b");
		await until(() => armed.includes(join(real, "ext", "shared")));
		events.length = 0;
		writeFileSync(target, "c");
		await until(() => events.includes("alias.bpmn"));
	});

	test("keeps watching a chained file symlink whose final target folder is recreated", async () => {
		// Watchers see real paths; the temp dir may sit behind a symlink.
		const real = realpathSync(dir);
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "links"));
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		const target = join(dir, "ext", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(dir, "links", "mid.bpmn"));
		symlinkSync(join(dir, "links", "mid.bpmn"), join(root, "alias.bpmn"));
		const armed: string[] = [];
		start(root, (path, l) => {
			const w = watch(path, l);
			armed.push(realpathSync(path));
			return w;
		});
		rmSync(join(dir, "ext"), { recursive: true });
		await until(() => armed.at(-1) === real);
		armed.length = 0;
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		writeFileSync(target, "b");
		await until(() => armed.includes(join(real, "ext", "shared")));
		events.length = 0;
		writeFileSync(target, "c");
		await until(() => events.includes("alias.bpmn"));
	});

	test("keeps watching a file symlink through a folder symlink whose target folder is recreated", async () => {
		// Watchers see real paths; the temp dir may sit behind a symlink.
		const real = realpathSync(dir);
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "links"));
		mkdirSync(join(dir, "external", "shared"), { recursive: true });
		const target = join(dir, "external", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(join(dir, "external", "shared"), join(dir, "links", "sub"));
		symlinkSync(
			join(dir, "links", "sub", "main.bpmn"),
			join(root, "alias.bpmn"),
		);
		const armed: string[] = [];
		start(root, (path, l) => {
			const w = watch(path, l);
			armed.push(realpathSync(path));
			return w;
		});
		rmSync(join(dir, "external"), { recursive: true });
		await until(() => armed.at(-1) === real);
		armed.length = 0;
		mkdirSync(join(dir, "external", "shared"), { recursive: true });
		writeFileSync(target, "b");
		await until(() => armed.includes(join(real, "external", "shared")));
		events.length = 0;
		writeFileSync(target, "c");
		await until(() => events.includes("alias.bpmn"));
	});

	test("re-arms when an intermediate link of a dangling chain is retargeted", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "links"));
		mkdirSync(join(dir, "real"));
		const good = join(dir, "real", "main.bpmn");
		writeFileSync(good, "a");
		symlinkSync(
			join(dir, "missing", "main.bpmn"),
			join(dir, "links", "mid.bpmn"),
		);
		symlinkSync(join(dir, "links", "mid.bpmn"), join(root, "alias.bpmn"));
		start(root);
		rmSync(join(dir, "links", "mid.bpmn"));
		symlinkSync(good, join(dir, "links", "mid.bpmn"));
		await untilWriteReported(good, "alias.bpmn");
	});

	test("re-arms a folder symlink whose target is recreated holding a child named like the alias", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "shared", "alias"), { recursive: true });
		symlinkSync(join(dir, "shared"), join(root, "alias"));
		start(root);
		rmSync(join(dir, "shared"), { recursive: true });
		mkdirSync(join(dir, "shared", "alias"), { recursive: true });
		await untilWriteReported(
			join(dir, "shared", "main.bpmn"),
			join("alias", "main.bpmn"),
		);
	});

	test("re-arms a file symlink whose target's parent folder is swapped atomically", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		mkdirSync(join(dir, "ext", "shared"), { recursive: true });
		const target = join(dir, "ext", "shared", "main.bpmn");
		writeFileSync(target, "a");
		symlinkSync(target, join(root, "alias.bpmn"));
		start(root);
		mkdirSync(join(dir, "ext2", "shared"), { recursive: true });
		writeFileSync(join(dir, "ext2", "shared", "main.bpmn"), "a");
		rmSync(join(dir, "ext"), { recursive: true });
		renameSync(join(dir, "ext2"), join(dir, "ext"));
		await untilWriteReported(target, "alias.bpmn");
	});
});

describe("findMissing", () => {
	test("applies `..` after following the symlink before it", {
		skip: process.platform === "win32" && "symlinks need privileges on Windows",
	}, () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "c8-findmissing-")));
		try {
			mkdirSync(join(dir, "links"));
			mkdirSync(join(dir, "external", "shared"), { recursive: true });
			symlinkSync(join(dir, "external", "shared"), join(dir, "links", "sub"));
			assert.deepStrictEqual(
				findMissing(`${join(dir, "links", "sub")}/../main.bpmn`),
				{ folder: join(dir, "external"), name: "main.bpmn" },
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a file where a folder is needed is reported in its parent", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "c8-findmissing-")));
		try {
			// No symlink needed (creating one needs privileges on Windows).
			writeFileSync(join(dir, "shared"), "");
			assert.deepStrictEqual(findMissing(join(dir, "shared", "main.bpmn")), {
				folder: dir,
				name: "shared",
			});
			rmSync(join(dir, "shared"));
			assert.deepStrictEqual(findMissing(join(dir, "shared", "main.bpmn")), {
				folder: dir,
				name: "shared",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
