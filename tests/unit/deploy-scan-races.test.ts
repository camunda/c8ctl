/**
 * A folder removed while the deploy scan walks the project is removed,
 * not unreadable: the rest of the project still deploys (#1552).
 *
 * The race is made deterministic by deleting the folder from inside a
 * patched `fs/promises` call, just before the scan reaches it.
 */
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { selectResourcesForPaths } from "../../src/utils/index.ts";

const fsp: typeof import("node:fs/promises") = createRequire(import.meta.url)(
	"node:fs/promises",
);
const realReaddir = fsp.readdir;
const realStat = fsp.stat;

const BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d">
  <bpmn:process id="order" isExecutable="true"/>
</bpmn:definitions>`;

describe("deploy scan: folder removed during the walk", () => {
	let dir: string;
	let tmp: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "deploy-scan-race-"));
		writeFileSync(join(dir, "camunda.json"), "{}");
		mkdirSync(join(dir, "sub-folder"));
		writeFileSync(join(dir, "sub-folder", "order.bpmn"), BPMN);
		tmp = join(dir, "sub-folder", "t");
		mkdirSync(join(tmp, "a"), { recursive: true });
	});
	afterEach(() => {
		Object.assign(fsp, { readdir: realReaddir, stat: realStat });
		syncBuiltinESMExports();
		rmSync(dir, { recursive: true, force: true });
	});

	const names = async () =>
		(await selectResourcesForPaths([dir])).resources.map((r) => r.name);

	test("removed before readdir: deploys the rest", async () => {
		const readdir = async (...args: unknown[]) => {
			if (args[0] === tmp) rmSync(tmp, { recursive: true, force: true });
			return Reflect.apply(realReaddir, fsp, args);
		};
		Object.assign(fsp, { readdir });
		syncBuiltinESMExports();
		assert.deepStrictEqual(await names(), ["order.bpmn"]);
	});

	test("removed before stat: deploys the rest", async () => {
		const stat = async (...args: unknown[]) => {
			if (args[0] === tmp) rmSync(tmp, { recursive: true, force: true });
			return Reflect.apply(realStat, fsp, args);
		};
		Object.assign(fsp, { stat });
		syncBuiltinESMExports();
		assert.deepStrictEqual(await names(), ["order.bpmn"]);
	});
});
