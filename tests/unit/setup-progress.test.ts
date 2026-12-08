import assert from "node:assert";
import { test } from "node:test";
import { formatSetupProgressEvent } from "../../default-plugins/setup/helpers.ts";
import {
	parseSetupProgressLine,
	serializeSetupProgressEvent,
} from "../../default-plugins/shared/setup-progress.js";

test("setup progress events use a versioned stderr line protocol", () => {
	const event = {
		version: 1,
		type: "download",
		phase: "progress",
		label: "Camunda 8.10 for darwin",
		received: 43_000_000,
		total: 100_000_000,
	} as const;
	const line = serializeSetupProgressEvent(event);

	assert.ok(line.startsWith("\x1eC8CTL_PROGRESS_V1 "));
	assert.deepStrictEqual(parseSetupProgressLine(line), event);
	assert.strictEqual(parseSetupProgressLine("ordinary child stderr\n"), null);
	assert.strictEqual(
		parseSetupProgressLine('\x1eC8CTL_PROGRESS_V1 {"version":2}\n'),
		null,
	);
	assert.strictEqual(
		parseSetupProgressLine("\x1eC8CTL_PROGRESS_V1 {invalid json\n"),
		null,
	);
});

test("formats download and long-running activity updates for setup", () => {
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "download",
				phase: "progress",
				label: "Camunda 8.10 for darwin",
				received: 43_000_000,
				total: 100_000_000,
			},
			{ elapsedMs: 10_000 },
		),
		"Downloading Camunda 8.10 for darwin: 43% (43.0 MB / 100.0 MB) | 10s elapsed",
	);
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "activity",
				phase: "start",
				label: "Installing Camunda Modeler with Homebrew",
			},
			{ elapsedMs: 12_000 },
		),
		"Installing Camunda Modeler with Homebrew... | 12s elapsed",
	);
});
