/**
 * `c8 watch` and `c8 deploy` print project file and folder names. A name
 * from a cloned project may carry terminal escape sequences; they must be
 * stripped before the name reaches the terminal, as for extension
 * specs and plugin help (sanitizeTerminalText in src/core/redact.ts).
 */

import assert from "node:assert";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { usesTreeWatch } from "../../src/utils/index.ts";
import { c8WithEnv } from "../utils/cli.ts";
import { DEFAULT_CLI_TIMEOUT } from "../utils/deadline.ts";
import {
	type MockCluster,
	startMockCluster,
} from "../utils/deploy-resources.ts";
import { pollUntil } from "../utils/polling.ts";
import {
	startWatchProcess,
	type WatchProcess,
} from "../utils/watch-process.ts";

const BPMN = (id: string) =>
	`<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d-${id}"><process id="${id}" isExecutable="true"/></definitions>`;

// Sets the window title, clears the screen.
const HOSTILE = "a\u001b]0;title\u0007\u001b[2Jb";
const CLEAN = "ab";
/** Whether `text` carries a C0 (except tab and newline), DEL or C1 character. */
const hasControl = (text: string) =>
	[...text].some((ch) => {
		const code = ch.charCodeAt(0);
		return (
			(code < 0x20 && code !== 0x09 && code !== 0x0a) ||
			(code >= 0x7f && code <= 0x9f)
		);
	});

const skipWindows =
	process.platform === "win32" && "file names cannot hold control characters";

let tempDir: string;
let dataDir: string;
let mock: MockCluster | undefined;
let watcher: WatchProcess | undefined;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-ctrl-"));
	dataDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-ctrl-data-"));
});

afterEach(async () => {
	await watcher?.cleanup();
	watcher = undefined;
	await mock?.close();
	mock = undefined;
	rmSync(tempDir, { recursive: true, force: true });
	rmSync(dataDir, { recursive: true, force: true });
});

async function waitForOutput(pattern: RegExp, w: WatchProcess) {
	const ok = await pollUntil(
		async () => pattern.test(w.getOutput()),
		DEFAULT_CLI_TIMEOUT,
		50,
	);
	assert.ok(ok, `expected ${pattern}:\n${JSON.stringify(w.getOutput())}`);
}

function assertNoControl(output: string) {
	assert.ok(
		!hasControl(output),
		`output carries control characters: ${JSON.stringify(output)}`,
	);
}

async function watchAndEdit(
	root: string,
	file: string,
	extraArgs: string[] = [],
) {
	const w = startWatchProcess({
		watchDir: root,
		dataDir,
		extraArgs,
		env: { CAMUNDA_BASE_URL: mock?.baseUrl ?? "" },
	});
	watcher = w;
	await waitForOutput(/Press Ctrl\+C to stop watching/, w);
	writeFileSync(file, BPMN("edited"));
	return w;
}

describe("watch and deploy strip control sequences from file names", {
	skip: skipWindows,
}, () => {
	test("watch: 'Change detected' and the deployed-resources table", async () => {
		mock = await startMockCluster();
		const file = join(tempDir, `${HOSTILE}.bpmn`);
		writeFileSync(file, BPMN("p"));
		const w = await watchAndEdit(tempDir, file);
		await waitForOutput(/Deployment successful[\s\S]*ab\.bpmn/, w);
		const out = w.getOutput();
		assert.ok(out.includes(`Change detected: ${CLEAN}.bpmn`), out);
		assertNoControl(out);
	});

	test("watch --json: messages keep the real file name", async () => {
		mock = await startMockCluster();
		const file = join(tempDir, `${HOSTILE}.bpmn`);
		writeFileSync(file, BPMN("p"));
		const w = await watchAndEdit(tempDir, file, ["--json"]);
		await waitForOutput(/Change detected/, w);
		const messages = w
			.getOutput()
			.split("\n")
			.flatMap((line) => {
				try {
					const parsed: unknown = JSON.parse(line);
					return parsed !== null &&
						typeof parsed === "object" &&
						"message" in parsed &&
						typeof parsed.message === "string"
						? [parsed.message]
						: [];
				} catch {
					return [];
				}
			});
		assert.ok(
			messages.some((m) => m.includes(`Change detected: ${HOSTILE}.bpmn`)),
			JSON.stringify(w.getOutput()),
		);
	});

	test("watch: 'Failed to deploy' and the 'Resources attempted' list", async () => {
		mock = await startMockCluster({ rejectDeployments: true });
		const file = join(tempDir, `${HOSTILE}.bpmn`);
		writeFileSync(file, BPMN("p"));
		const w = await watchAndEdit(tempDir, file);
		await waitForOutput(/Resources attempted[\s\S]*- ab\.bpmn/, w);
		assertNoControl(w.getOutput());
	});

	test("watch --project: 'Change detected' with the selected resources", async () => {
		mock = await startMockCluster();
		writeFileSync(
			join(tempDir, "camunda.json"),
			JSON.stringify({ deployResources: ["**/*.bpmn"] }),
		);
		const file = join(tempDir, `${HOSTILE}.bpmn`);
		writeFileSync(file, BPMN("p"));
		const w = await watchAndEdit(tempDir, file, ["--project"]);
		await waitForOutput(/Change detected: [^\n]*ab\.bpmn/, w);
		assertNoControl(w.getOutput());
	});

	test("watch: 'Cannot watch' for a self-referencing symlink with a hostile name", {
		skip: !usesTreeWatch() && "c8ctl walks the tree only where Node does",
	}, async () => {
		mock = await startMockCluster();
		mkdirSync(join(tempDir, "sub"));
		writeFileSync(join(tempDir, "sub", "a.bpmn"), BPMN("a"));
		const name = `loop${HOSTILE}`;
		symlinkSync(name, join(tempDir, "sub", name));
		const w = startWatchProcess({
			watchDir: tempDir,
			dataDir,
			env: { CAMUNDA_BASE_URL: mock.baseUrl },
		});
		watcher = w;
		await waitForOutput(/Cannot watch [^\n]*loopab[^\n]*Retrying/, w);
		assertNoControl(w.getOutput());
	});

	test("deploy: the 'Resources attempted' list of a failed deployment", async () => {
		mock = await startMockCluster({ rejectDeployments: true });
		const dir = join(tempDir, `dir${HOSTILE}`);
		mkdirSync(dir);
		writeFileSync(join(dir, `${HOSTILE}.bpmn`), BPMN("p"));
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl, C8CTL_DATA_DIR: dataDir },
			"deploy",
			tempDir,
		);
		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stderr, /Resources attempted[\s\S]*- dirab\/ab\.bpmn/);
		assertNoControl(result.stderr);
		assertNoControl(result.stdout);
	});

	test("deploy: the deployed-resources table", async () => {
		mock = await startMockCluster();
		writeFileSync(join(tempDir, `${HOSTILE}.bpmn`), BPMN("p"));
		const result = await c8WithEnv(
			{ CAMUNDA_BASE_URL: mock.baseUrl, C8CTL_DATA_DIR: dataDir },
			"deploy",
			tempDir,
		);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout, /ab\.bpmn/);
		assertNoControl(result.stdout);
		assertNoControl(result.stderr);
	});
});
