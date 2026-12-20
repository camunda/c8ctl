/**
 * Unreadable folders under a widened `deployResources` walk.
 *
 * When a pattern's reach can't be checked segment by segment, pruning
 * walks into folders that may hold nothing selected. An unreadable one
 * of those is skipped with a warning instead of failing the selection; a
 * folder a pattern provably reaches still fails it.
 */

import assert from "node:assert";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	DeployResourcesError,
	resolveDeployResources,
} from "../../src/utils/index.ts";

// chmod does not deny root, and Windows ignores POSIX modes.
const skip =
	process.platform === "win32" || process.getuid?.() === 0
		? "needs POSIX permissions as a non-root user"
		: false;

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "c8ctl-deploy-unreadable-"));
	for (const dir of ["a/b", "c", "locked"]) {
		mkdirSync(join(root, dir), { recursive: true });
	}
	writeFileSync(join(root, "a/b/x.bpmn"), "<a/>");
	writeFileSync(join(root, "c/x.bpmn"), "<c/>");
	chmodSync(join(root, "locked"), 0o000);
});

afterEach(() => {
	chmodSync(join(root, "locked"), 0o755);
	rmSync(root, { recursive: true, force: true });
});

describe("deployResources: unreadable folders", { skip }, () => {
	test("a folder walked only because pruning was widened is skipped with a warning", async () => {
		const warnings: string[] = [];
		const files = await resolveDeployResources(
			root,
			["c/x.bpmn", "@(a/b|c)/x.bpmn"],
			{
				onWarning: (message) => warnings.push(message),
			},
		);
		assert.deepStrictEqual(files, ["c/x.bpmn"]);
		assert.strictEqual(warnings.length, 1);
		assert.match(warnings[0], /Skipping .*locked.*cannot be read/);
	});

	// An ambiguous brace group (a class with `,`, `{` or `}` inside a brace
	// group) or a brace inside a class never selects `locked`: pruning now
	// skips it precisely, or (behind a split group) walks into it and skips
	// it with a warning. Either way the deploy must not fail.
	for (const pattern of [
		"{x,[a{]}/x.bpmn",
		"{x,[a}]}/x.bpmn",
		"[{]x/x.bpmn",
		"[{a,b}-~]/x.bpmn",
		"{[a,b]}/@(a/b)/x.bpmn",
		"{x,[a{]}/@(a/b)/x.bpmn",
	]) {
		test(`an unreadable folder an ambiguous group can't select is not fatal: ${pattern}`, async () => {
			const warnings: string[] = [];
			const files = await resolveDeployResources(root, ["c/x.bpmn", pattern], {
				onWarning: (message) => warnings.push(message),
			});
			assert.ok(files.includes("c/x.bpmn"));
			assert.ok(
				warnings.every((w) => /Skipping .*locked.*cannot be read/.test(w)),
			);
		});
	}

	test("a folder a pattern provably reaches still fails the selection", async () => {
		await assert.rejects(
			resolveDeployResources(root, ["**/x.bpmn"], { onWarning: () => {} }),
			(error: unknown) =>
				error instanceof DeployResourcesError && /locked/.test(error.message),
		);
	});

	for (const pattern of [
		"locked/x(.bpmn",
		"?(l)ocked/x.bpmn",
		"[l(]ocked/x.bpmn",
		"[]l@(]ocked/x.bpm)n",
		"[!]x@(]ocked/x.bpm)n",
		"locked/{x/y}.bpmn",
		"locked/{x../y}.bpmn",
		"locked/\\@(a/b)/x.bpmn",
		"locked/\\!(a/b)/x.bpmn",
		// A real split group below a literal prefix: the matcher may take the
		// group literally, so `locked` is reached.
		"locked/@(a/b)/x.bpmn",
		"locked/+(a/b|c)/x.bpmn",
		"l*/@(a/b)/x.bpmn",
		"**/@(a/b)/x.bpmn",
		// A `(` or `{` in a class or a slash-free extglob before the split
		// group does not end the checked prefix early.
		"[l(]ocked/@(a/b)/x.bpmn",
		"?(l)ocked/@(a/b)/x.bpmn",
		"{locked,other}/@(a/b)/x.bpmn",
		"[l{]ocked/{a/b,c}/x.bpmn",
		// The fixed prefix before a widened group or a brace in a class
		// still provably reaches its folder.
		"locked/{x,[a{]}/x.bpmn",
		"locked/[{]x/x.bpmn",
		"[l{]ocked/x.bpmn",
	]) {
		test(`a literal brace or class member is not a group: ${pattern} still fails`, async () => {
			await assert.rejects(
				resolveDeployResources(root, ["c/x.bpmn", pattern], {
					onWarning: () => {},
				}),
				(error: unknown) =>
					error instanceof DeployResourcesError && /locked/.test(error.message),
			);
		});
	}

	// The matcher may read a group it can't parse literally, so a folder
	// whose names spell the pattern's segments is reached, also inside or
	// before the split group.
	for (const [dir, pattern] of [
		["{locked", "{locked/@(a/b)}/x.bpmn"],
		["locked{", "locked{/@(a/b)/x.bpmn"],
		["locked/@(a", "locked/@(a/b)/x.bpmn"],
		// Wildcards and classes before or inside the split group.
		["locked/@(a", "l*/@(a/b)/x.bpmn"],
		["locked/@(a", "[l]ocked/@(a/b)/x.bpmn"],
		["locked/@(ax", "locked/@(a*/b)/x.bpmn"],
		["locked/@(a", "**/@(a/b)/x.bpmn"],
		// An escaped opener keeps the wildcard after it.
		["locked/@(ax", "locked/\\@(a*/b)/x.bpmn"],
	]) {
		test(`a folder the pattern spells literally still fails: ${dir} for ${pattern}`, async () => {
			const target = join(root, dir);
			chmodSync(join(root, "locked"), 0o755);
			rmSync(join(root, "locked"), { recursive: true });
			mkdirSync(target, { recursive: true });
			mkdirSync(join(root, "locked"), { recursive: true });
			chmodSync(target, 0o000);
			try {
				await assert.rejects(
					resolveDeployResources(root, ["c/x.bpmn", pattern], {
						onWarning: () => {},
					}),
					(error: unknown) =>
						error instanceof DeployResourcesError &&
						error.message.includes(dir.split("/").at(-1) ?? dir),
				);
			} finally {
				chmodSync(target, 0o755);
			}
		});
	}

	// Valid glob syntax outside a split group isn't read literally: `[a]`
	// is a class, so a folder named `[a]` is not reached, even when a split
	// group follows; a `(` inside a class doesn't unbalance an extglob.
	for (const [dir, pattern] of [
		["[a]", "[a]/x.bpmn"],
		["[a]", "[a]/@(x/y)/x.bpmn"],
		["@(a|b)(", "@(a|b)[(]/x.bpmn"],
		// A balanced extglob next to an escape or an unmatched delimiter
		// keeps its glob meaning.
		["@(a|b)(", "@(a|b)\\(/x.bpmn"],
		["@(a|b)(", "@(a|b)(/x.bpmn"],
	]) {
		test(`a folder spelling valid glob syntax literally is not reached: ${dir} for ${pattern}`, async () => {
			const target = join(root, dir);
			mkdirSync(target, { recursive: true });
			chmodSync(target, 0o000);
			try {
				const files = await resolveDeployResources(
					root,
					["c/x.bpmn", pattern],
					{ onWarning: () => {} },
				);
				assert.ok(files.length > 0);
			} finally {
				chmodSync(target, 0o755);
				rmSync(target, { recursive: true });
			}
		});
	}
});
