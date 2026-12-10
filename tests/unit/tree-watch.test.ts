/**
 * Direct tests of watchTree's per-folder watching (#929, review of
 * https://github.com/camunda/c8ctl/pull/1070).
 */
import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { usesTreeWatch, watchTree } from "../../src/utils/index.ts";

const skip = !usesTreeWatch() && "watchTree is used only on Linux";

describe("watchTree", { skip }, () => {
	let dir: string;
	let handle: { close: () => void } | undefined;
	const events: string[] = [];
	const warnings: string[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tree-watch-"));
		events.length = 0;
		warnings.length = 0;
	});
	afterEach(() => {
		handle?.close();
		handle = undefined;
		rmSync(dir, { recursive: true, force: true });
	});

	const start = (root: string): void => {
		handle = watchTree(
			root,
			(_e, f) => {
				if (f !== null) events.push(f);
			},
			{ onBadEntry: (p) => warnings.push(p), onHealthy: () => {} },
			{ retryMs: 20 },
		);
	};
	const until = async (cond: () => boolean): Promise<void> => {
		for (let i = 0; i < 200 && !cond(); i++)
			await new Promise((r) => setTimeout(r, 10));
		assert.ok(cond(), `timed out; events: ${events.join(", ")}`);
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

	test("watches a folder reached first through a symlink alias under its own path too", async () => {
		const root = join(dir, "w");
		mkdirSync(join(root, "resources"), { recursive: true });
		symlinkSync(join(root, "resources"), join(root, "a-alias"));
		start(root);
		writeFileSync(join(root, "resources", "main.bpmn"), "b");
		await until(() => events.includes(join("resources", "main.bpmn")));
	});

	test("re-arms a folder renamed away and recreated", async () => {
		const root = join(dir, "w");
		mkdirSync(join(root, "sub"), { recursive: true });
		start(root);
		renameSync(join(root, "sub"), join(dir, "old"));
		mkdirSync(join(root, "sub"));
		await new Promise((r) => setTimeout(r, 100));
		events.length = 0;
		writeFileSync(join(root, "sub", "x.bpmn"), "x");
		await until(() => events.includes(join("sub", "x.bpmn")));
	});

	test("reports an unchanged symlink loop once across retries", async () => {
		const root = join(dir, "w");
		mkdirSync(root);
		symlinkSync("loop", join(root, "loop"));
		start(root);
		await new Promise((r) => setTimeout(r, 200));
		assert.deepStrictEqual(warnings, [join(root, "loop")]);
	});
});
