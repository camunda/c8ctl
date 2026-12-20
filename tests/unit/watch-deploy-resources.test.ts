/**
 * `deployResources` in camunda.json — `c8 watch --project`.
 *
 * Spec, "Watch and live updates": "c8ctl watch --project: watches the
 * resolved selection. Changes to selected files (create, modify, delete,
 * rename) trigger redeployment with the re-resolved set. A camunda.json
 * edit re-resolves the selection and redeploys if the set changed.
 * Invalid configuration or an empty selection surfaces an error; with
 * --force, watching continues."
 *
 * AC: "c8ctl: deploy --dry-run and watch --project reflect the selected
 * set; conflicting CLI selection flags produce actionable errors;
 * watch --force retains its error-continuation behavior."
 *
 * The watcher deploys to a local mock cluster on an ephemeral port, so
 * every assertion checks the file names actually submitted. Readiness
 * and progress are observed through output lines and recorded requests
 * (pollUntil); the deadlines are safety nets, not correctness signals.
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	watch,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { isRecord } from "../../src/core/index.ts";
import { usesTreeWatch } from "../../src/utils/index.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import {
	createProject,
	type MockCluster,
	MUTATE_AFTER_READS,
	startMockCluster,
	writeProjectFile,
} from "../utils/deploy-resources.ts";
import { pollUntil } from "../utils/polling.ts";
import {
	replaceFileAtomically,
	startWatchProcess,
	type WatchProcess,
} from "../utils/watch-process.ts";

// `--import` takes a URL: a bare Windows drive-letter path is rejected.
const EDIT_ON_CHANGE_DETECTED = pathToFileURL(
	join(import.meta.dirname, "..", "fixtures", "edit-on-change-detected.mjs"),
).href;
const CLI_ENTRY = join(import.meta.dirname, "..", "..", "src", "index.ts");
const SAFETY_NET_MS = DEFAULT_CLI_TIMEOUT;
const POLL_MS = 50;

const BPMN = (id: string) =>
	`<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d-${id}"><process id="${id}" isExecutable="true"/></definitions>`;

let tempDir: string;
let dataDir: string;
let mock: MockCluster;
let watcher: WatchProcess | undefined;

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-deploy-resources-"));
	dataDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-deploy-resources-data-"));
	mock = await startMockCluster({ gatewayVersion: "8.8.0" });
});

afterEach(async () => {
	await watcher?.cleanup();
	watcher = undefined;
	await mock.close();
	rmSync(tempDir, { recursive: true, force: true });
	rmSync(dataDir, { recursive: true, force: true });
});

const descriptor = (deployResources: unknown) =>
	JSON.stringify({ deployResources });

/**
 * Rewrite camunda.json in place without truncating it first. A plain
 * truncate-and-write can be observed as an empty descriptor by the
 * watcher's debounced read on a loaded runner, and replacing the file by
 * rename loses the file's watch on Linux (Node 22). Every descriptor is
 * padded to the same size and written with one write at offset 0, so a
 * read sees either the old or the new descriptor and the inode is kept.
 */
const DESCRIPTOR_SIZE = 1024;
function writeDescriptor(root: string, content: string) {
	assert.ok(content.length <= DESCRIPTOR_SIZE, "descriptor too large");
	const fd = openSync(join(root, "camunda.json"), "r+");
	try {
		writeSync(fd, content.padEnd(DESCRIPTOR_SIZE, " "), 0);
	} finally {
		closeSync(fd);
	}
}

function makeProject(): string {
	return createProject(
		join(tempDir, "project"),
		{ deployResources: ["resources/**", "!resources/drafts/"] },
		{
			"resources/main.bpmn": BPMN("main"),
			"resources/prompt.md": "# prompt",
			"resources/drafts/wip.bpmn": BPMN("wip"),
			"README.md": "# readme",
		},
	);
}

async function startWatch(
	root: string,
	extraArgs: string[] = [],
	{
		settled = true,
		mutateAfterReads,
	}: {
		settled?: boolean;
		/** `<path>|<n>|<"delete" or content>`: change a file after n reads. */
		mutateAfterReads?: string;
	} = {},
) {
	watcher = startWatchProcess({
		watchDir: root,
		dataDir,
		extraArgs: ["--project", ...extraArgs],
		env: {
			CAMUNDA_BASE_URL: mock.baseUrl,
			...(mutateAfterReads
				? { C8CTL_TEST_MUTATE_AFTER_READS: mutateAfterReads }
				: {}),
		},
		nodeArgs: mutateAfterReads ? ["--import", MUTATE_AFTER_READS] : [],
	});
	const w = watcher;
	const ready = await pollUntil(
		async () => w.getOutput().includes("Press Ctrl+C to stop watching"),
		SAFETY_NET_MS,
		POLL_MS,
	);
	assert.ok(ready, `watch did not start:\n${w.getOutput()}`);
	const baseline = settled ? await settle(w, root) : 0;
	return { w, baseline };
}

/** Output lines proving a descriptor edit was processed. */
const DESCRIPTOR_PROCESSED =
	/Change detected: [^\n]*camunda\.json|selected resources are unchanged/g;
const countMatches = (w: WatchProcess, pattern: RegExp) =>
	(w.getOutput().match(pattern) ?? []).length;

/**
 * Flush the file-system event stream. Some platforms (macOS FSEvents)
 * may deliver events for the project files created just before the
 * watcher started. We append an unmatched pattern to camunda.json (the
 * selected set is unchanged), wait until that edit is processed, then
 * wait for any deployment that window triggered to reach the mock.
 * Returns the deployment count to use as the test's baseline.
 */
async function settle(w: WatchProcess, root: string): Promise<number> {
	const file = join(root, "camunda.json");
	const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
	assert.ok(isRecord(parsed) && Array.isArray(parsed.deployResources));
	const before = countMatches(w, DESCRIPTOR_PROCESSED);
	writeDescriptor(
		root,
		descriptor([...parsed.deployResources, `settle-${before}/**`]),
	);
	await waitUntil(() => countMatches(w, DESCRIPTOR_PROCESSED) > before, w);
	await waitUntil(
		() => mock.deployments.length >= countMatches(w, /Change detected/g),
		w,
	);
	return mock.deployments.length;
}

async function waitUntil(condition: () => boolean, w: WatchProcess) {
	const ok = await pollUntil(async () => condition(), SAFETY_NET_MS, POLL_MS);
	assert.ok(
		ok,
		`condition not met; deployments ${JSON.stringify(mock.deployments)}:\n${w.getOutput()}`,
	);
}

/** Wait until a deployment after `baseline` submitted exactly `expected`. */
async function waitForDeploymentOf(
	expected: string[],
	baseline: number,
	w: WatchProcess,
) {
	await waitUntil(
		() =>
			mock.deployments
				.slice(baseline)
				.some((names) => JSON.stringify(names) === JSON.stringify(expected)),
		w,
	);
}

async function waitForOutput(pattern: RegExp, w: WatchProcess) {
	await waitUntil(() => pattern.test(w.getOutput()), w);
}

describe('Spec: Watch and live updates — "c8ctl watch --project: watches the resolved selection"', () => {
	test('".c8ignore … do not apply" — a directory named .c8ignore does not prevent watching', async () => {
		const root = makeProject();
		writeProjectFile(root, ".c8ignore/placeholder.txt", "");
		const { w, baseline } = await startWatch(root);
		writeFileSync(join(root, "resources", "prompt.md"), "# edited");
		await waitForDeploymentOf(["main.bpmn", "prompt.md"], baseline, w);
	});

	test("the banner reports the selected set and no server version check is made", async () => {
		const { w } = await startWatch(makeProject(), [], { settled: false });
		assert.match(
			w.getOutput(),
			/Monitoring 2 resource\(s\) selected by "deployResources"/,
		);
		assert.strictEqual(mock.topologyCalls(), 0);
	});

	test('"Changes to selected files (… modify …) trigger redeployment with the re-resolved set"', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		writeFileSync(join(root, "resources", "prompt.md"), "# edited prompt");
		await waitForDeploymentOf(["main.bpmn", "prompt.md"], baseline, w);
	});

	test('"Changes to selected files (create …)" — a new file matching the patterns is deployed with the set', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		writeProjectFile(root, "resources/sub/new-task.md", "# new");
		await waitForDeploymentOf(
			["main.bpmn", "new-task.md", "prompt.md"],
			baseline,
			w,
		);
	});

	test('"Changes to selected files (… delete …)" — the set is redeployed without the deleted file', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		unlinkSync(join(root, "resources", "prompt.md"));
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
	});

	test('"Changes to selected files (… rename)" — renaming a selected file out of the selection redeploys without it', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		renameSync(
			join(root, "resources", "prompt.md"),
			join(root, "resources", "drafts", "prompt.md"),
		);
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
	});

	test("deployments never overlap: a change during an in-flight deploy is deployed after it, so the newest content lands last", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		const release = mock.holdNextDeployment();
		writeFileSync(join(root, "resources", "prompt.md"), "# version-one");
		await waitUntil(() => mock.deployments.length === baseline + 1, w);
		writeFileSync(join(root, "resources", "prompt.md"), "# version-two");
		await waitForOutput(/Waiting for the in-flight deployment/, w);
		assert.strictEqual(
			mock.deployments.length,
			baseline + 1,
			"no second deployment while the first is in flight",
		);
		release();
		await waitUntil(() => mock.deployments.length === baseline + 2, w);
		assert.match(mock.deploymentBodies[baseline], /version-one/);
		assert.match(mock.deploymentBodies[baseline + 1], /version-two/);
	});

	test("a file reached only through a symlink is not selected", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const root = createProject(
			join(tempDir, "aliased"),
			{ deployResources: ["resources/*.bpmn", "alias/*.bpmn"] },
			{
				"resources/main.bpmn": BPMN("main"),
				"other/linked.bpmn": BPMN("linked"),
			},
		);
		symlinkSync(join(root, "other"), join(root, "alias"));
		const { w, baseline } = await startWatch(root);
		writeFileSync(join(root, "resources", "main.bpmn"), BPMN("main-edited"));
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
	});

	test("a file whose name starts with '..' is deployed", async () => {
		const root = createProject(
			join(tempDir, "dotdot"),
			{
				deployResources: [
					"resources/*.bpmn",
					"resources/..drafts/*.bpmn",
					"resources/..y.bpmn",
				],
			},
			{ "resources/main.bpmn": BPMN("main") },
		);
		mkdirSync(join(root, "resources", "..drafts"), { recursive: true });
		const { w, baseline } = await startWatch(root);
		writeFileSync(join(root, "resources", "..drafts", "x.bpmn"), BPMN("x"));
		await waitForDeploymentOf(["main.bpmn", "x.bpmn"], baseline, w);
		writeFileSync(join(root, "resources", "..y.bpmn"), BPMN("y"));
		await waitForDeploymentOf(["..y.bpmn", "main.bpmn", "x.bpmn"], baseline, w);
	});

	test("changes to files outside the selection do not redeploy", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		writeFileSync(join(root, "README.md"), "# edited readme");
		writeFileSync(join(root, "resources", "drafts", "wip.bpmn"), BPMN("wip2"));
		// Events arrive in order, so once a later descriptor edit is
		// processed, the earlier changes have been handled too.
		await settle(w, root);
		assert.strictEqual(mock.deployments.length, baseline);
	});

	test('".c8ignore cannot change descriptor-based selection" — a change to a selected file listed in .c8ignore still redeploys', async () => {
		const root = makeProject();
		writeFileSync(join(root, ".c8ignore"), "resources/prompt.md\n");
		const { w, baseline } = await startWatch(root);
		writeFileSync(join(root, "resources", "prompt.md"), "# edited");
		await waitForDeploymentOf(["main.bpmn", "prompt.md"], baseline, w);
	});

	test('"A camunda.json edit re-resolves the selection and redeploys if the set changed"', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		writeDescriptor(root, descriptor(["resources/**"]));
		await waitForDeploymentOf(
			["main.bpmn", "prompt.md", "wip.bpmn"],
			baseline,
			w,
		);
	});

	test('"A camunda.json edit re-resolves the selection and redeploys if the set changed" — successive editor-style saves (write a temp file, then rename over camunda.json) keep being detected', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		const saveAtomically = (patterns: string[]) => {
			replaceFileAtomically(
				join(root, "camunda.json"),
				descriptor(patterns),
				join(root, ".camunda.json.swp"),
			);
		};
		saveAtomically(["resources/**"]);
		await waitForDeploymentOf(
			["main.bpmn", "prompt.md", "wip.bpmn"],
			baseline,
			w,
		);
		saveAtomically(["resources/*.md"]);
		await waitForDeploymentOf(["prompt.md"], baseline, w);
		saveAtomically(["resources/*.bpmn"]);
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
	});

	test('"A camunda.json edit re-resolves the selection" — a descriptor briefly missing mid-save is re-read from the new file, never replaced by the default scan', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		unlinkSync(join(root, "camunda.json"));
		await waitForOutput(/camunda\.json is missing/, w);
		writeFileSync(join(root, "camunda.json"), descriptor(["resources/*.md"]));
		await waitForDeploymentOf(["prompt.md"], baseline, w);
		assert.ok(
			mock.deployments
				.slice(baseline)
				.every((names) => !names.includes("wip.bpmn")),
			"the default scan must never be deployed",
		);
		assert.strictEqual(w.child.exitCode, null, "watching continues");
	});

	test('"A camunda.json edit … redeploys if the set changed" — an edit that keeps the set does not redeploy', async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		const before = countMatches(w, /selected resources are unchanged/g);
		writeDescriptor(
			root,
			descriptor(["!README.md", "resources/**", "!resources/drafts/"]),
		);
		await waitUntil(
			() => countMatches(w, /selected resources are unchanged/g) > before,
			w,
		);
		assert.strictEqual(mock.deployments.length, baseline);
	});
});

describe('Spec: Watch and live updates — "Invalid configuration or an empty selection surfaces an error; with --force, watching continues"', () => {
	test("an invalid deployResources edit without --force surfaces the error and stops watching", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		writeDescriptor(root, descriptor("resources/**"));
		const code = await w.waitForExit(SAFETY_NET_MS);
		// `null` would mean the watcher had to be killed: it must exit on its own.
		assert.strictEqual(code, 1, w.getOutput());
		assert.match(w.getOutput(), /Invalid "deployResources"/);
		assert.strictEqual(mock.deployments.length, baseline);
	});

	for (const [forceLabel, forceArgs] of [
		["without --force", []],
		["with --force", ["--force"]],
	] as const) {
		test(`deployResources added to a default-scan project ${forceLabel} reports the restart requirement instead of redeploying endlessly`, async () => {
			const root = createProject(
				join(tempDir, "default-project"),
				{},
				{ "a.bpmn": BPMN("a"), "b.bpmn": BPMN("b") },
			);
			const { w } = await startWatch(root, [...forceArgs], { settled: false });
			const baseline = mock.deployments.length;
			writeDescriptor(root, descriptor(["a.bpmn"]));
			writeFileSync(join(root, "a.bpmn"), BPMN("a2"));
			const code = await w.waitForExit(SAFETY_NET_MS);
			// `null` would mean the watcher had to be killed: it must exit on its own.
			const output = w.getOutput();
			assert.strictEqual(code, 1, output);
			assert.match(
				output,
				/"deployResources" was added to camunda\.json\. Restart `c8 watch --project`/,
			);
			assert.strictEqual(mock.deployments.length, baseline, output);
		});
	}

	test("removing the project marker of a default-scan project reports the restart requirement instead of deploying an enclosing project", async () => {
		const outer = createProject(join(tempDir, "outer"), {}, {});
		const root = createProject(
			join(outer, "inner"),
			{},
			{ "a.bpmn": BPMN("a") },
		);
		const { w } = await startWatch(root, [], { settled: false });
		const baseline = mock.deployments.length;
		rmSync(join(root, "camunda.json"));
		writeFileSync(join(root, "a.bpmn"), BPMN("a2"));
		const code = await w.waitForExit(SAFETY_NET_MS);
		const output = w.getOutput();
		assert.strictEqual(code, 1, output);
		assert.match(output, /project marker was removed/);
		assert.strictEqual(mock.deployments.length, baseline, output);
	});

	test("a malformed camunda.json in a default-scan project with --force keeps watching and is not read as a removed marker", async () => {
		const root = createProject(
			join(tempDir, "malformed-project"),
			{},
			{ "a.bpmn": BPMN("a") },
		);
		const { w } = await startWatch(root, ["--force"], { settled: false });
		writeFileSync(join(root, "camunda.json"), "{ not json");
		writeFileSync(join(root, "a.bpmn"), BPMN("a2"));
		// Synchronise on the watcher reporting the malformed descriptor, then
		// prove it is still watching by having it deploy a repaired edit. A
		// fixed wall-clock wait would pass vacuously on a loaded host (the
		// edit not processed yet) instead of observing the behaviour.
		await waitUntil(() => w.getOutput().includes("Invalid JSON in"), w);
		const baseline = mock.deployments.length;
		writeFileSync(join(root, "camunda.json"), "{}");
		writeFileSync(join(root, "a.bpmn"), BPMN("a3"));
		await waitUntil(() => mock.deployments.length > baseline, w);
		const output = w.getOutput();
		assert.strictEqual(w.child.exitCode, null, output);
		assert.doesNotMatch(output, /project marker was removed/);
	});

	test("an empty-selection edit without --force surfaces the error and stops watching", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		writeDescriptor(root, descriptor(["nothing/**"]));
		const code = await w.waitForExit(SAFETY_NET_MS);
		// `null` would mean the watcher had to be killed: it must exit on its own.
		assert.strictEqual(code, 1, w.getOutput());
		assert.match(w.getOutput(), /No deployable files found/);
		assert.strictEqual(mock.deployments.length, baseline);
	});

	test("with --force, an invalid edit is reported, watching continues, and the fixed descriptor redeploys", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root, ["--force"]);
		writeDescriptor(root, descriptor([42]));
		await waitForOutput(/Invalid "deployResources"/, w);
		await waitForOutput(/Continuing to watch \(--force\)/, w);
		writeDescriptor(root, descriptor(["resources/*.md"]));
		await waitForDeploymentOf(["prompt.md"], baseline, w);
	});

	test("with --force, an empty selection is reported and watching continues", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root, ["--force"]);
		writeDescriptor(root, descriptor(["nothing/**"]));
		await waitForOutput(/No deployable files found/, w);
		writeProjectFile(root, "nothing/now-something.bpmn", BPMN("n"));
		await waitForDeploymentOf(["now-something.bpmn"], baseline, w);
	});

	test("with --force, file changes made while the descriptor is invalid are deployed once it is fixed", async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root, ["--force"]);
		const continuing = /Continuing to watch \(--force\)/g;
		writeDescriptor(root, descriptor([42]));
		await waitUntil(() => countMatches(w, continuing) >= 1, w);
		writeFileSync(
			join(root, "resources", "prompt.md"),
			"# edited while broken",
		);
		// The edit is processed (and still blocked) by a second resolution.
		await waitUntil(() => countMatches(w, continuing) >= 2, w);
		// Restoring a descriptor with the same selected set must still
		// deploy the edit that happened during recovery.
		writeDescriptor(root, descriptor(["resources/**", "!resources/drafts/"]));
		await waitForDeploymentOf(["main.bpmn", "prompt.md"], baseline, w);
	});

	test("a selected file that becomes unreadable stops watching without --force, with no partial redeploy", {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any file"),
	}, async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root);
		const file = join(root, "resources", "prompt.md");
		writeFileSync(file, "# edited");
		chmodSync(file, 0o000);
		try {
			const code = await w.waitForExit(SAFETY_NET_MS);
			// `null` would mean the watcher had to be killed: it must exit on its own.
			assert.strictEqual(code, 1, w.getOutput());
			assert.match(w.getOutput(), /Cannot read [^\n]*prompt\.md/);
			assert.strictEqual(mock.deployments.length, baseline);
		} finally {
			chmodSync(file, 0o644);
		}
	});

	test("with --force, a selected file that becomes unreadable is reported and watching continues", {
		skip:
			(process.platform === "win32" && "POSIX permissions only") ||
			(process.getuid?.() === 0 && "root can read any file"),
	}, async () => {
		const root = makeProject();
		const { w, baseline } = await startWatch(root, ["--force"]);
		const file = join(root, "resources", "prompt.md");
		writeFileSync(file, "# edited");
		chmodSync(file, 0o000);
		await waitForOutput(/Cannot read [^\n]*prompt\.md/, w);
		assert.strictEqual(mock.deployments.length, baseline);
		chmodSync(file, 0o644);
		writeFileSync(file, "# readable again");
		await waitForDeploymentOf(["main.bpmn", "prompt.md"], baseline, w);
	});

	// c8ctl walks the tree itself where Node's recursive watch is
	// implemented in JavaScript (Linux), and reports bad entries there; on
	// other platforms only a throwing recursive watch reaches the retry path.
	const recursiveWatchThrows =
		!usesTreeWatch() &&
		!recursiveWatchThrowsOnLoop() &&
		"recursive watch does not throw on a symlink loop here";

	test("a bad entry in one folder does not stop changes in another folder from being deployed (#929)", {
		skip: !usesTreeWatch() && "c8ctl walks the tree only where Node does",
	}, async () => {
		const root = join(tempDir, "startup-loop");
		mkdirSync(join(root, "a"), { recursive: true });
		mkdirSync(join(root, "b"), { recursive: true });
		writeFileSync(join(root, "b", "z.bpmn"), BPMN("z"));
		symlinkSync("loop", join(root, "a", "loop"));
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Cannot watch [^\n]*loop[^\n]*Retrying/, w);
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;
		writeFileSync(join(root, "b", "z.bpmn"), BPMN("z-edited"));
		await waitForDeploymentOf(["z.bpmn"], baseline, w);
	});

	for (const [label, makeBad, fixBad, skipReason] of [
		[
			"a symlink loop",
			(dir: string) => symlinkSync("loop", join(dir, "sub", "loop")),
			(dir: string) => unlinkSync(join(dir, "sub", "loop")),
			false,
		],
		[
			"an unreadable folder",
			(dir: string) => mkdirSync(join(dir, "locked"), { mode: 0o000 }),
			(dir: string) => chmodSync(join(dir, "locked"), 0o755),
			process.getuid?.() === 0 && "root can read any folder",
		],
	] as const) {
		test(`${label} that appears while watching is reported and retried, and never ends the watch (#929)`, {
			skip:
				(!usesTreeWatch() && "c8ctl walks the tree only where Node does") ||
				skipReason,
		}, async () => {
			const root = join(tempDir, "appears");
			mkdirSync(join(root, "sub"), { recursive: true });
			writeFileSync(join(root, "sub", "a.bpmn"), BPMN("a"));
			watcher = startWatchProcess({
				watchDir: root,
				dataDir,
				env: { CAMUNDA_BASE_URL: mock.baseUrl },
			});
			const w = watcher;
			await waitForOutput(/Press Ctrl\+C to stop watching/, w);
			makeBad(root);
			await waitForOutput(/Cannot watch [^\n]*Retrying until it is fixed/, w);
			// The rest of the tree is still watched.
			const baseline = mock.deployments.length;
			writeFileSync(join(root, "sub", "a.bpmn"), BPMN("a-edited"));
			await waitForDeploymentOf(["a.bpmn"], baseline, w);
			fixBad(root);
			await waitForOutput(/Watching [^\n]* again/, w);
			assert.strictEqual(w.child.exitCode, null, "the watch must keep running");
		});
	}

	test("a selected file edited while a bad entry blocks watching is deployed once watching resumes", {
		skip: recursiveWatchThrows,
	}, async () => {
		const root = makeProject();
		mkdirSync(join(root, "junk"));
		symlinkSync("loop", join(root, "junk", "loop"));
		const { w } = await startWatch(root, [], { settled: false });
		await waitForOutput(/Cannot watch [^\n]*loop/, w);
		const baseline = mock.deployments.length;
		writeFileSync(join(root, "resources", "prompt.md"), "# edited while blind");
		unlinkSync(join(root, "junk", "loop"));
		await waitForOutput(/Watching [^\n]* again/, w);
		await waitForDeploymentOf(["main.bpmn", "prompt.md"], baseline, w);
	});

	test("a deploy that fails without stopping the watch (INVALID_ARGUMENT) does not mark its content deployed: saving the same content again retries", async () => {
		await mock.close();
		mock = await startMockCluster({
			gatewayVersion: "8.8.0",
			rejectDeployments: true,
		});
		const root = join(tempDir, "retry-after-failure");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "main.bpmn"), BPMN("main"));
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;
		writeFileSync(join(root, "main.bpmn"), BPMN("edited"));
		await waitUntil(() => mock.deployments.length > baseline, w);
		const afterFirst = mock.deployments.length;
		// Same content again: the previous deploy failed, so it must retry.
		writeFileSync(join(root, "main.bpmn"), BPMN("edited"));
		await waitUntil(() => mock.deployments.length > afterFirst, w);
	});

	test("in descriptor mode, a save made as the change is reported is retried after the deploy fails", async () => {
		await mock.close();
		mock = await startMockCluster({
			gatewayVersion: "8.8.0",
			rejectDeployments: true,
		});
		const root = makeProject();
		const prompt = join(root, "resources", "prompt.md");
		// The preload edits prompt.md synchronously when "Change detected" is
		// written: a deterministic replay of a save racing the report. Were
		// the attempt stamped after the line, the failed deploy would record
		// this save as attempted and its own event would be dropped.
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			extraArgs: ["--project"],
			env: {
				CAMUNDA_BASE_URL: mock.baseUrl,
				C8CTL_TEST_EDIT_ON_DETECT: prompt,
				C8CTL_TEST_EDIT_CONTENT: "# saved as the change was reported",
			},
			nodeArgs: ["--import", EDIT_ON_CHANGE_DETECTED],
		});
		const w = watcher;
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;
		writeFileSync(join(root, "resources", "main.bpmn"), BPMN("edited"));
		await waitUntil(() => mock.deployments.length > baseline, w);
		// No further edit: the save's own event must trigger a retry.
		await waitUntil(() => mock.deployments.length > baseline + 1, w);
	});

	test("in extension mode, a file edited while a bad entry blocks watching is deployed once watching resumes", {
		skip: recursiveWatchThrows,
	}, async () => {
		const root = join(tempDir, "plain-loop");
		mkdirSync(join(root, "junk"), { recursive: true });
		writeFileSync(join(root, "main.bpmn"), BPMN("main"));
		symlinkSync("loop", join(root, "junk", "loop"));
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Cannot watch [^\n]*loop/, w);
		const baseline = mock.deployments.length;
		writeFileSync(join(root, "main.bpmn"), BPMN("edited-while-blind"));
		unlinkSync(join(root, "junk", "loop"));
		await waitForOutput(/Watching [^\n]* again/, w);
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
	});

	test("in extension mode, the redeploy after recovery keeps applying the .c8ignore of all watched paths", {
		skip: recursiveWatchThrows,
	}, async () => {
		const parent = join(tempDir, "shared-ignore");
		const a = join(parent, "a");
		const b = join(parent, "b");
		mkdirSync(join(a, "junk"), { recursive: true });
		mkdirSync(b, { recursive: true });
		writeFileSync(join(parent, ".c8ignore"), "a/private.bpmn\n");
		writeFileSync(join(a, "main.bpmn"), BPMN("main"));
		writeFileSync(join(a, "private.bpmn"), BPMN("private"));
		writeFileSync(join(b, "other.bpmn"), BPMN("other"));
		symlinkSync("loop", join(a, "junk", "loop"));
		watcher = startWatchProcess({
			watchDir: b,
			extraArgs: [a],
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Cannot watch [^\n]*loop/, w);
		const baseline = mock.deployments.length;
		writeFileSync(join(a, "main.bpmn"), BPMN("edited-while-blind"));
		unlinkSync(join(a, "junk", "loop"));
		await waitForOutput(/Watching [^\n]* again/, w);
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
		assert.ok(
			!mock.deployments.slice(baseline).flat().includes("private.bpmn"),
			"a file excluded by the shared .c8ignore must not be deployed",
		);
	});

	test("in extension mode, the redeploy after recovery deploys files with the same name from different directories", {
		skip: recursiveWatchThrows,
	}, async () => {
		const root = join(tempDir, "same-names");
		mkdirSync(join(root, "one"), { recursive: true });
		mkdirSync(join(root, "two"), { recursive: true });
		mkdirSync(join(root, "junk"));
		writeFileSync(join(root, "one", "main.bpmn"), BPMN("one"));
		writeFileSync(join(root, "two", "main.bpmn"), BPMN("two"));
		symlinkSync("loop", join(root, "junk", "loop"));
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Cannot watch [^\n]*loop/, w);
		const baseline = mock.deployments.length;
		unlinkSync(join(root, "junk", "loop"));
		await waitForOutput(/Watching [^\n]* again/, w);
		await waitUntil(
			() =>
				mock.deployments
					.slice(baseline)
					.filter((names) => names.includes("main.bpmn")).length >= 2,
			w,
		);
		assert.doesNotMatch(w.getOutput(), /Failed to deploy/);
	});

	test("a camunda.json removed between the re-resolution and the redeploy never switches the project to the default scan", async () => {
		const root = createProject(
			join(tempDir, "racy"),
			{ deployResources: ["*.md"] },
			{ "main.bpmn": BPMN("main"), "notes.md": "# notes" },
		);
		// The watcher reads the descriptor twice at startup (project root,
		// then the check once it is armed) and once when re-resolving after a
		// change: delete it right after that third read, before the redeploy.
		const { w } = await startWatch(root, [], {
			settled: false,
			mutateAfterReads: `${join(root, "camunda.json")}|3|delete`,
		});
		writeFileSync(join(root, "notes.md"), "# edited");
		await waitForDeploymentOf(["notes.md"], 0, w);
		assert.ok(
			mock.deployments.every((names) => !names.includes("main.bpmn")),
			`the default scan must never be deployed: ${JSON.stringify(mock.deployments)}`,
		);
	});

	// Descriptor races. Sets: *.md -> notes.md, *.txt -> prompt.txt. The
	// default scan would deploy main.bpmn, which no descriptor here selects,
	// so any deployment containing it would be a fallback.
	const racyProject = (name: string) =>
		createProject(
			join(tempDir, name),
			{ deployResources: ["*.md"] },
			{
				"main.bpmn": BPMN("main"),
				"notes.md": "# notes",
				"prompt.txt": "prompt",
			},
		);
	const noFallback = () =>
		assert.ok(
			mock.deployments.every((names) => !names.includes("main.bpmn")),
			`never the default scan: ${JSON.stringify(mock.deployments)}`,
		);

	test("descriptor race: an edit landing right after a re-resolution deploys the resolved set, then the new set last", async () => {
		const root = racyProject("race-after-resolution");
		// Two reads at startup (project root, then the check once the watcher
		// is armed); the third is the re-resolution after the notes.md edit:
		// the descriptor changes right after it.
		const { w } = await startWatch(root, [], {
			settled: false,
			mutateAfterReads: `${join(root, "camunda.json")}|3|${descriptor(["*.txt"])}`,
		});
		writeFileSync(join(root, "notes.md"), "# edited");
		await waitForDeploymentOf(["notes.md"], 0, w);
		await waitForDeploymentOf(["prompt.txt"], 0, w);
		assert.deepStrictEqual(mock.deployments.at(-1), ["prompt.txt"]);
		noFallback();
	});

	test("descriptor race: an edit while a deployment is in flight is deployed after it, and its set lands last", async () => {
		const root = racyProject("race-in-flight");
		const { w, baseline } = await startWatch(root);
		const release = mock.holdNextDeployment();
		writeFileSync(join(root, "notes.md"), "# edited");
		await waitUntil(() => mock.deployments.length === baseline + 1, w);
		writeDescriptor(root, descriptor(["*.txt"]));
		await waitForOutput(/Waiting for the in-flight deployment/, w);
		release();
		await waitForDeploymentOf(["prompt.txt"], baseline, w);
		assert.deepStrictEqual(mock.deployments.at(-1), ["prompt.txt"]);
		noFallback();
	});

	test("descriptor race: rapid successive edits end with the latest descriptor's set deployed last", async () => {
		const root = racyProject("race-rapid");
		const { w, baseline } = await startWatch(root);
		writeDescriptor(root, descriptor(["*.txt"]));
		writeDescriptor(root, descriptor(["*.md", "*.txt"]));
		writeDescriptor(root, descriptor(["*.txt"]));
		writeDescriptor(root, descriptor(["*.md", "*.txt", "unmatched/**"]));
		await waitForDeploymentOf(["notes.md", "prompt.txt"], baseline, w);
		// Flush any pending events, then check nothing older landed after.
		await settle(w, root);
		assert.deepStrictEqual(mock.deployments.at(-1), ["notes.md", "prompt.txt"]);
		noFallback();
	});

	// Startup races: the descriptor changes right after the first read
	// (project-root detection) or the second read (the check made once the
	// watcher is armed). A deployResources project must never start in
	// default-scan mode, and the change must be picked up.
	const startupWatch = (
		root: string,
		after: number,
		action: string,
		extraArgs: string[] = [],
	) =>
		startWatch(root, extraArgs, {
			settled: false,
			mutateAfterReads: `${join(root, "camunda.json")}|${after}|${action}`,
		});
	const descriptorBanner = /selected by "deployResources"/;

	// Read 3 (the re-resolution) is covered for replace and delete by the
	// "removed between the re-resolution" and "descriptor race" tests above.
	for (const after of [1, 2]) {
		test(`startup race: camunda.json removed after read ${after} starts in deployResources mode and waits for it`, async () => {
			const root = racyProject(`startup-removed-${after}`);
			const { w } = await startupWatch(root, after, "delete");
			assert.match(w.getOutput(), descriptorBanner);
			assert.doesNotMatch(w.getOutput(), /Monitoring extensions/);
			await waitForOutput(/camunda\.json is missing/, w);
			writeFileSync(join(root, "camunda.json"), descriptor(["*.txt"]));
			await waitForDeploymentOf(["prompt.txt"], 0, w);
			noFallback();
		});
	}

	for (const after of [1, 2]) {
		test(`startup race: camunda.json replaced after read ${after} is picked up and deployed`, async () => {
			const root = racyProject(`startup-replaced-${after}`);
			const { w } = await startupWatch(root, after, descriptor(["*.txt"]));
			assert.match(w.getOutput(), descriptorBanner);
			await waitForDeploymentOf(["prompt.txt"], 0, w);
			noFallback();
		});
	}

	for (const [forceLabel, forceArgs] of [
		["without --force", []],
		["with --force", ["--force"]],
	] as const) {
		test(`startup race: deployResources removed after the first read ${forceLabel} reports the restart requirement and stops watching`, async () => {
			const root = racyProject("startup-field-removed");
			const { w, baseline } = await startupWatch(root, 1, "{}", [...forceArgs]);
			const code = await w.waitForExit(SAFETY_NET_MS);
			// `null` would mean the watcher had to be killed: it must exit on its own.
			const output = w.getOutput();
			assert.strictEqual(code, 1, output);
			assert.match(
				output,
				/"deployResources" was removed from camunda\.json\. Restart `c8 watch --project`/,
			);
			assert.doesNotMatch(output, /Continuing to watch/);
			assert.strictEqual(
				mock.deployments.length,
				baseline,
				"no further deployment should run after the descriptor mode is removed",
			);
			noFallback();
		});
	}

	// Descriptor read discipline: reads at startup (project root, check
	// after arming) and at re-resolution. Whatever the read index and the
	// mutation, a deployment is only ever the snapshot's selection: the
	// startup *.md set or the edited *.txt set, never a mix and never the
	// default scan (main.bpmn).
	for (const [label, action] of [
		["edited to another selection", descriptor(["*.txt"])],
		["removed", "delete"],
		["replaced by {}", "{}"],
		["broken JSON", "{ broken"],
		["replaced by a dangling symlink", "dangling"],
		["replaced by a symlink loop", "loop"],
	] as const) {
		for (const index of [1, 2, 3]) {
			test(`read discipline: descriptor ${label} after read ${index} → only snapshot selections are deployed`, {
				skip:
					(action === "dangling" || action === "loop") &&
					process.platform === "win32" &&
					"symlinks need elevated rights on Windows",
			}, async () => {
				const root = racyProject(`discipline-${index}-${action.length}`);
				const { w } = await startupWatch(root, index, action);
				assert.match(w.getOutput(), descriptorBanner);
				writeFileSync(join(root, "notes.md"), "# edited");
				await waitUntil(
					() =>
						w.child.exitCode !== null ||
						mock.deployments.length > 0 ||
						/is missing|Invalid resource selection/.test(w.getOutput()),
					w,
				);
				for (const names of mock.deployments) {
					assert.ok(
						JSON.stringify(names) === JSON.stringify(["notes.md"]) ||
							JSON.stringify(names) === JSON.stringify(["prompt.txt"]),
						`unexpected deployment ${JSON.stringify(names)}:\n${w.getOutput()}`,
					);
				}
				noFallback();
			});
		}
	}

	// Several watched paths (#758): the descriptor is read once per path at
	// startup, then once after arming and once per re-resolution. A change
	// between the per-path reads (read 1) must fail the startup with an
	// actionable error, never start in another mode; later reads behave as
	// with a single path.
	const changedMidResolution = /changed while resolving the watched paths/;
	for (const [label, action, startupError] of [
		[
			"edited to another selection",
			descriptor(["*.txt"]),
			changedMidResolution,
		],
		[
			"removed",
			"delete",
			/no camunda\.json or \.process-application marker found/,
		],
		["replaced by {}", "{}", changedMidResolution],
		["broken JSON", "{ broken", /Invalid JSON in .*camunda\.json/],
		[
			"replaced by a dangling symlink",
			"dangling",
			/camunda\.json: it is a dangling symlink/,
		],
	] as const) {
		for (const index of [1, 2, 3, 4]) {
			test(`read discipline, two paths: descriptor ${label} after read ${index} → never a different mode`, {
				skip:
					action === "dangling" &&
					process.platform === "win32" &&
					"symlinks need elevated rights on Windows",
			}, async () => {
				const root = racyProject(`multi-${index}-${action.length}`);
				watcher = startWatchProcess({
					watchDir: root,
					dataDir,
					extraArgs: ["--project", join(root, ".")],
					env: {
						CAMUNDA_BASE_URL: mock.baseUrl,
						C8CTL_TEST_MUTATE_AFTER_READS: `${join(root, "camunda.json")}|${index}|${action}`,
					},
					nodeArgs: ["--import", MUTATE_AFTER_READS],
				});
				const w = watcher;
				await waitUntil(
					() =>
						w.child.exitCode !== null ||
						w.getOutput().includes("Press Ctrl+C to stop watching"),
					w,
				);
				if (!w.getOutput().includes("Press Ctrl+C to stop watching")) {
					assert.strictEqual(index, 1, w.getOutput());
					assert.notStrictEqual(await w.waitForExit(SAFETY_NET_MS), 0);
					assert.match(w.getOutput(), startupError);
					assert.strictEqual(mock.deployments.length, 0);
					return;
				}
				// A change between the per-path reads must fail startup: watch
				// must never start with either snapshot.
				assert.notStrictEqual(
					index,
					1,
					`watch started despite a descriptor change between the per-path reads:\n${w.getOutput()}`,
				);
				assert.match(w.getOutput(), descriptorBanner);
				assert.doesNotMatch(w.getOutput(), /Monitoring extensions/);
				writeFileSync(join(root, "notes.md"), "# edited");
				await waitUntil(
					() =>
						w.child.exitCode !== null ||
						mock.deployments.length > 0 ||
						/is missing|Invalid resource selection/.test(w.getOutput()),
					w,
				);
				for (const names of mock.deployments) {
					assert.ok(
						JSON.stringify(names) === JSON.stringify(["notes.md"]) ||
							JSON.stringify(names) === JSON.stringify(["prompt.txt"]),
						`unexpected deployment ${JSON.stringify(names)}:\n${w.getOutput()}`,
					);
				}
				noFallback();
			});
		}
	}

	test("an invalid descriptor at startup fails without --force", () => {
		const root = createProject(
			join(tempDir, "bad"),
			{ deployResources: ["../outside/**"] },
			{ "main.bpmn": BPMN("main") },
		);
		const result = runWatch([root, "--project"]);
		assert.notStrictEqual(result.status, 0);
		assert.match(result.stderr + result.stdout, /'\.\.' is not allowed/);
	});

	test("an empty selection at startup with --force is reported and watching starts", async () => {
		const root = createProject(
			join(tempDir, "empty"),
			{ deployResources: [] },
			{ "main.bpmn": BPMN("main") },
		);
		const { w } = await startWatch(root, ["--force"], { settled: false });
		assert.match(w.getOutput(), /No deployable files found/);
		writeDescriptor(root, descriptor(["*.bpmn"]));
		await waitForDeploymentOf(["main.bpmn"], 0, w);
	});
});

describe('Spec: Descriptor precedence — "c8 watch --project --force keeps its separate meaning of continuing after deployment errors; it is not a resource-selection override"', () => {
	for (const flag of ["--extensions=.md", "--all-extensions"]) {
		test(`watch --project ${flag} is rejected with an actionable message`, () => {
			const result = runWatch([makeProject(), "--project", flag]);
			assert.notStrictEqual(result.status, 0);
			const output = result.stderr + result.stdout;
			assert.match(output, new RegExp(`${flag.split("=")[0]} cannot be used`));
			assert.match(output, /deployResources/);
		});
	}

	test("watch --project --force is accepted and announces error continuation", async () => {
		const { w } = await startWatch(makeProject(), ["--force"], {
			settled: false,
		});
		assert.match(
			w.getOutput(),
			/Force mode: will continue watching after deployment errors/,
		);
	});
});

describe('Spec: "When deployResources is absent, the existing scan rules apply"', () => {
	test("watch --project without deployResources keeps monitoring by extension", async () => {
		const root = createProject(
			join(tempDir, "plain"),
			{},
			{
				"main.bpmn": BPMN("main"),
			},
		);
		const { w } = await startWatch(root, [], { settled: false });
		assert.match(w.getOutput(), /Monitoring extensions: \.bpmn, \.dmn, \.form/);
	});

	test("a symlink added to a watched folder is not deployed", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const outside = join(tempDir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "shared.bpmn"), BPMN("shared"));
		const root = join(tempDir, "plain-link");
		mkdirSync(root);
		writeFileSync(join(root, "main.bpmn"), BPMN("main"));
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;

		symlinkSync(join(outside, "shared.bpmn"), join(root, "link.bpmn"));
		writeFileSync(join(root, "main.bpmn"), BPMN("main-edited"));

		// the link's change event came first, so it was handled by now
		await waitForDeploymentOf(["main.bpmn"], baseline, w);
		assert.ok(
			mock.deployments.every((names) => !names.includes("link.bpmn")),
			JSON.stringify(mock.deployments),
		);
	});

	test("a symlink to a watched file does not cancel that file's deploy", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const root = join(tempDir, "plain-alias-order");
		mkdirSync(root);
		writeFileSync(join(root, "main.bpmn"), BPMN("main"));
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;

		// the real file's event first, then an alias with the same real path
		writeFileSync(join(root, "main.bpmn"), BPMN("main-edited"));
		symlinkSync(join(root, "main.bpmn"), join(root, "alias.bpmn"));

		await waitForDeploymentOf(["main.bpmn"], baseline, w);
		assert.ok(
			mock.deployments.every((names) => !names.includes("alias.bpmn")),
			JSON.stringify(mock.deployments),
		);
	});

	test("a file replaced by a symlink before its deploy is not deployed", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const outside = join(tempDir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "private.bpmn"), BPMN("private"));
		const root = join(tempDir, "plain-swap");
		mkdirSync(root);
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;

		// as a git checkout does: the file, then a symlink in its place,
		// within the debounce of the first change
		// (synchronously back to back, so both land within one debounce)
		writeFileSync(join(root, "swapped.bpmn"), BPMN("swapped"));
		unlinkSync(join(root, "swapped.bpmn"));
		symlinkSync(join(outside, "private.bpmn"), join(root, "swapped.bpmn"));
		writeFileSync(join(root, "later.bpmn"), BPMN("later"));

		// the swapped file's deploy was due first, so it was handled by now
		await waitForDeploymentOf(["later.bpmn"], baseline, w);
		assert.ok(
			mock.deployments.every((names) => !names.includes("swapped.bpmn")),
			JSON.stringify(mock.deployments),
		);
	});

	test("a folder replaced by a symlink before its deploy is not followed", {
		skip:
			process.platform === "win32" &&
			"symlinks need elevated rights on Windows",
	}, async () => {
		const outside = join(tempDir, "outside-dir");
		mkdirSync(outside);
		writeFileSync(join(outside, "private.bpmn"), BPMN("private"));
		const root = join(tempDir, "ancestor-swap");
		mkdirSync(join(root, "sub"), { recursive: true });
		watcher = startWatchProcess({
			watchDir: root,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		const w = watcher;
		await waitForOutput(/Press Ctrl\+C to stop watching/, w);
		const baseline = mock.deployments.length;

		// a change under sub/, then sub/ replaced by a link to an outside
		// folder holding a file of the same name, within one debounce
		writeFileSync(join(root, "sub", "private.bpmn"), BPMN("inside"));
		rmSync(join(root, "sub"), { recursive: true, force: true });
		symlinkSync(outside, join(root, "sub"));
		writeFileSync(join(root, "later.bpmn"), BPMN("later"));

		await waitForDeploymentOf(["later.bpmn"], baseline, w);
		assert.ok(
			mock.deployments.every((names) => !names.includes("private.bpmn")),
			JSON.stringify(mock.deployments),
		);
	});
});

/** Whether `fs.watch(dir, { recursive: true })` throws on a symlink loop. */
function recursiveWatchThrowsOnLoop(): boolean {
	if (process.platform === "win32") return false;
	const dir = mkdtempSync(join(tmpdir(), "c8ctl-watch-probe-"));
	try {
		symlinkSync("loop", join(dir, "loop"));
		watch(dir, { recursive: true }).close();
		return false;
	} catch {
		return true;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runWatch(args: string[]) {
	return spawnSync(
		"node",
		["--experimental-strip-types", CLI_ENTRY, "watch", ...args],
		{
			encoding: "utf-8",
			timeout: SAFETY_NET_MS,
			env: {
				...process.env,
				C8CTL_DATA_DIR: dataDir,
				CAMUNDA_BASE_URL: mock.baseUrl,
			},
		},
	);
}

// chmod does not deny root, and Windows ignores POSIX modes.
const skipUnreadable =
	process.platform === "win32" || process.getuid?.() === 0
		? "needs POSIX permissions as a non-root user"
		: false;

describe("watch --project: unreadable folders skipped by the selection (#1580)", {
	skip: skipUnreadable,
}, () => {
	test("prints the skip warning once, and keeps deploying the selection", async () => {
		const root = createProject(
			join(tempDir, "project"),
			{ deployResources: ["c/x.bpmn", "@(a/b|c)/x.bpmn"] },
			{ "a/b/x.bpmn": BPMN("ab"), "c/x.bpmn": BPMN("c") },
		);
		mkdirSync(join(root, "locked"));
		chmodSync(join(root, "locked"), 0o000);
		try {
			const { w, baseline } = await startWatch(root);
			assert.match(w.getOutput(), /Skipping [^\n]*locked[^\n]*cannot be read/);
			writeFileSync(join(root, "c", "x.bpmn"), BPMN("c2"));
			await waitForDeploymentOf(["x.bpmn"], baseline, w);
			const warnings =
				w.getOutput().match(/Skipping [^\n]*locked[^\n]*cannot be read/g) ?? [];
			assert.strictEqual(warnings.length, 1, w.getOutput());
		} finally {
			chmodSync(join(root, "locked"), 0o755);
		}
	});
});
