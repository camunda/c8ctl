/**
 * Integration tests for watch command
 * NOTE: These tests require a running Camunda 8 instance at http://localhost:8080
 */

import assert from "node:assert";
import {
	copyFileSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { DEPLOY_COOLDOWN } from "../../src/utils/command-local/watch-constants.ts";
import { pollUntil } from "../utils/polling.ts";
import { startWatchProcess } from "../utils/watch-process.ts";

const PROJECT_ROOT = resolve(import.meta.dirname, "..", "..");
const VALID_BPMN = join(PROJECT_ROOT, "tests", "fixtures", "simple.bpmn");
// Polls synchronize on observable output; these deadlines only guard against
// a stalled CLI or cluster on a loaded integration runner.
const POLL_TIMEOUT_MS = 30_000;
const STARTUP_TIMEOUT_MS = POLL_TIMEOUT_MS;
const POLL_INTERVAL_MS = 500;

// Mirror the watch command's deploy cooldown with a small buffer
const WATCH_COOLDOWN_BUFFER_MS = 500;

/**
 * Generate an invalid BPMN that Camunda will reject during deployment.
 * Uses a sequence flow referencing a non-existent target, making it structurally invalid.
 */
function invalidBpmn(): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  id="Definitions_invalid" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="invalid-process" isExecutable="true">
    <bpmn:startEvent id="Start">
      <bpmn:outgoing>Flow_missing</bpmn:outgoing>
    </bpmn:startEvent>
  </bpmn:process>
</bpmn:definitions>`;
}

/**
 * Generate a valid BPMN that Camunda will accept during deployment.
 * Mirrors simple.bpmn but with a distinct process ID to avoid fixture conflicts.
 */
function validBpmn(): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
  id="Definitions_corrected" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="corrected-process" isExecutable="true">
    <bpmn:startEvent id="Start">
      <bpmn:outgoing>Flow_1</bpmn:outgoing>
    </bpmn:startEvent>
    <bpmn:endEvent id="End">
      <bpmn:incoming>Flow_1</bpmn:incoming>
    </bpmn:endEvent>
    <bpmn:sequenceFlow id="Flow_1" sourceRef="Start" targetRef="End" />
  </bpmn:process>
</bpmn:definitions>`;
}

/** Spawn a watch process and collect its combined stdout+stderr output. */
function startWatch(
	watchDir: string,
	dataDir: string,
	extraArgs: string[] = [],
) {
	return startWatchProcess({ watchDir, dataDir, extraArgs });
}

describe("Watch Command Integration Tests (requires Camunda 8 at localhost:8080)", () => {
	let dataDir: string;
	let watchDir: string;

	before(() => {
		dataDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-test-"));
		watchDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-dir-"));
	});

	after(() => {
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(watchDir, { recursive: true, force: true });
	});

	test("watch deploys a valid BPMN file on change", async () => {
		const testWatchDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-valid-"));
		const watch = startWatch(testWatchDir, dataDir);

		try {
			const ready = await pollUntil(
				async () => watch.getOutput().includes("Watching for changes"),
				STARTUP_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);
			assert.ok(
				ready,
				`Expected watcher readiness before the safety net.\nActual output:\n${watch.getOutput()}`,
			);

			// Copy a valid BPMN file into the watched directory to trigger deploy
			copyFileSync(VALID_BPMN, join(testWatchDir, "simple.bpmn"));

			// Wait for the deployment success message
			const deployed = await pollUntil(
				async () => watch.getOutput().includes("Deployment successful"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			assert.ok(
				deployed,
				`Expected successful deployment in watch output.\nActual output:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.kill();
			rmSync(testWatchDir, { recursive: true, force: true });
		}
	});

	test("watch --force continues watching after invalid BPMN deployment error", async () => {
		const testWatchDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-force-"));
		const bpmnFile = join(testWatchDir, "process.bpmn");
		const watch = startWatch(testWatchDir, dataDir, ["--force"]);

		try {
			const ready = await pollUntil(
				async () => watch.getOutput().includes("Force mode"),
				STARTUP_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);
			assert.ok(
				ready,
				`Expected force-mode readiness before the safety net.\nActual output:\n${watch.getOutput()}`,
			);

			// Step 1: write an invalid BPMN to trigger a deployment error.
			// On some file systems, creating a new file via rename can occasionally
			// miss the first watch event, so we retry with an in-place rewrite.
			const tmpInvalid = `${bpmnFile}.tmp`;
			writeFileSync(tmpInvalid, invalidBpmn());
			renameSync(tmpInvalid, bpmnFile);

			let changeDetected = await pollUntil(
				async () => watch.getOutput().includes("Change detected: process.bpmn"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			if (!changeDetected) {
				writeFileSync(bpmnFile, `${invalidBpmn()}\n<!-- retrigger -->`);
				changeDetected = await pollUntil(
					async () =>
						watch.getOutput().includes("Change detected: process.bpmn"),
					POLL_TIMEOUT_MS,
					POLL_INTERVAL_MS,
				);
			}

			assert.ok(
				changeDetected,
				`Expected watch to detect BPMN change.\nActual output:\n${watch.getOutput()}`,
			);

			// Step 2: watch mode continues — wait for the deployment error message
			const errorSeen = await pollUntil(
				async () => watch.getOutput().includes("Deployment failed"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			assert.ok(
				errorSeen,
				`Expected deployment error in watch output.\nActual output:\n${watch.getOutput()}`,
			);

			// Step 3: correct the same file in place with valid BPMN content
			// Wait for the cooldown to elapse before triggering the next deploy
			const cooldownStart = Date.now();
			const cooldownElapsed = await pollUntil(
				async () =>
					Date.now() - cooldownStart >=
					DEPLOY_COOLDOWN + WATCH_COOLDOWN_BUFFER_MS,
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);
			assert.ok(
				cooldownElapsed,
				`Expected cooldown to elapse before correcting BPMN file.\nActual output:\n${watch.getOutput()}`,
			);
			const tmpValid = `${bpmnFile}.tmp`;
			writeFileSync(tmpValid, validBpmn());
			renameSync(tmpValid, bpmnFile);

			// Step 4: watch detects the correction and deploys again — successfully
			const deployed = await pollUntil(
				async () => watch.getOutput().includes("Deployment successful"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			assert.ok(
				deployed,
				`Expected successful deployment after correcting the file.\nActual output:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.kill();
			rmSync(testWatchDir, { recursive: true, force: true });
		}
	});

	test("watch without --force continues watching after INVALID_ARGUMENT", async () => {
		const testWatchDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-userok-"));
		const bpmnFile = join(testWatchDir, "process.bpmn");
		// No --force flag: watch should still survive INVALID_ARGUMENT errors
		const watch = startWatch(testWatchDir, dataDir);

		try {
			const ready = await pollUntil(
				async () => watch.getOutput().includes("Watching for changes"),
				STARTUP_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);
			assert.ok(
				ready,
				`Expected watcher readiness before the safety net.\nActual output:\n${watch.getOutput()}`,
			);

			// Step 1: write an invalid BPMN to trigger an INVALID_ARGUMENT deployment error
			const tmpInvalid = `${bpmnFile}.tmp`;
			writeFileSync(tmpInvalid, invalidBpmn());
			renameSync(tmpInvalid, bpmnFile);

			let changeDetected = await pollUntil(
				async () => watch.getOutput().includes("Change detected: process.bpmn"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			if (!changeDetected) {
				writeFileSync(bpmnFile, `${invalidBpmn()}\n<!-- retrigger -->`);
				changeDetected = await pollUntil(
					async () =>
						watch.getOutput().includes("Change detected: process.bpmn"),
					POLL_TIMEOUT_MS,
					POLL_INTERVAL_MS,
				);
			}

			assert.ok(
				changeDetected,
				`Expected watch to detect BPMN change.\nActual output:\n${watch.getOutput()}`,
			);

			// Step 2: watch should report the error but keep running
			const errorSeen = await pollUntil(
				async () => watch.getOutput().includes("Deployment failed"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			assert.ok(
				errorSeen,
				`Expected deployment error in watch output.\nActual output:\n${watch.getOutput()}`,
			);

			// Step 3: correct the file — watch should still be alive and detect the fix
			const cooldownStart = Date.now();
			const cooldownElapsed = await pollUntil(
				async () =>
					Date.now() - cooldownStart >=
					DEPLOY_COOLDOWN + WATCH_COOLDOWN_BUFFER_MS,
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			assert.ok(
				cooldownElapsed,
				`Timed out waiting for deployment cooldown before correcting the file.\nActual output:\n${watch.getOutput()}`,
			);
			const tmpValid = `${bpmnFile}.tmp`;
			writeFileSync(tmpValid, validBpmn());
			renameSync(tmpValid, bpmnFile);

			// Step 4: watch deploys successfully — proving it survived the INVALID_ARGUMENT
			const deployed = await pollUntil(
				async () => watch.getOutput().includes("Deployment successful"),
				POLL_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);

			assert.ok(
				deployed,
				`Expected successful deployment after correcting the file (watch should survive INVALID_ARGUMENT).\nActual output:\n${watch.getOutput()}`,
			);
		} finally {
			await watch.kill();
			rmSync(testWatchDir, { recursive: true, force: true });
		}
	});

	test("watch --extensions merges custom extensions with defaults", async () => {
		const testWatchDir = mkdtempSync(join(tmpdir(), "c8ctl-watch-ext-"));
		// --extensions=.xml merges with defaults (.bpmn, .dmn, .form, .rpa).
		// On servers <8.10, extensions are clamped to defaults and a
		// warning is shown — the test asserts that fallback instead.
		const watch = startWatch(testWatchDir, dataDir, ["--extensions=.xml"]);

		try {
			// Wait for the watcher to initialise
			const initialized = await pollUntil(
				async () => watch.getOutput().includes("Monitoring extensions:"),
				STARTUP_TIMEOUT_MS,
				POLL_INTERVAL_MS,
			);
			assert.ok(
				initialized,
				`Expected watcher to show monitored extensions.\nActual output:\n${watch.getOutput()}`,
			);

			const output = watch.getOutput();
			const supportsExtended = output.includes(".xml");

			if (supportsExtended) {
				// Server ≥8.10: .xml is accepted and merged with defaults
				copyFileSync(VALID_BPMN, join(testWatchDir, "process.xml"));
				const detected = await pollUntil(
					async () =>
						watch.getOutput().includes("Change detected: process.xml"),
					POLL_TIMEOUT_MS,
					POLL_INTERVAL_MS,
				);
				assert.ok(
					detected,
					`Expected watcher to detect .xml file change.\nActual output:\n${watch.getOutput()}`,
				);

				const deployed = await pollUntil(
					async () => watch.getOutput().includes("Deployment successful"),
					POLL_TIMEOUT_MS,
					POLL_INTERVAL_MS,
				);
				assert.ok(
					deployed,
					`Expected successful deployment of .xml file.\nActual output:\n${watch.getOutput()}`,
				);
			} else {
				// Server <8.10: extensions clamped to defaults, warning shown
				assert.ok(
					output.includes("does not support extended extensions"),
					`Expected fallback warning on <8.10 server.\nActual output:\n${output}`,
				);
				assert.ok(
					output.includes(".bpmn"),
					`Expected default extensions in monitoring list.\nActual output:\n${output}`,
				);
			}
		} finally {
			await watch.kill();
			rmSync(testWatchDir, { recursive: true, force: true });
		}
	});
});
