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
		speedBytesPerSecond: 10_000_000,
		etaSeconds: 6,
	} as const;
	const line = serializeSetupProgressEvent(event);

	assert.ok(line.startsWith("\x1eC8CTL_PROGRESS_V1 "));
	assert.deepStrictEqual(parseSetupProgressLine(line), event);
	for (const invalidMetrics of [
		{ speedBytesPerSecond: -1 },
		{ speedBytesPerSecond: 1.5 },
		{ speedBytesPerSecond: Number.MAX_SAFE_INTEGER + 1 },
		{ etaSeconds: -1 },
		{ etaSeconds: 1.5 },
		{ etaSeconds: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		assert.strictEqual(
			parseSetupProgressLine(
				`\x1eC8CTL_PROGRESS_V1 ${JSON.stringify({
					...event,
					...invalidMetrics,
				})}\n`,
			),
			null,
		);
	}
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
				speedBytesPerSecond: 10_000_000,
				etaSeconds: 6,
			},
			{ elapsedMs: 10_000 },
		),
		"Downloading Camunda 8.10 for darwin: 43% (43.0 MB / 100.0 MB) at 10.0 MB/s, ETA 6s | 10s elapsed",
	);
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "download",
				phase: "progress",
				label: "Camunda Modeler 5.52.0 for darwin",
				received: 43_000_000,
				total: 100_000_000,
				speedBytesPerSecond: 10_000_000,
				etaSeconds: 6,
			},
			{ elapsedMs: 10_000, maxWidth: 37 },
		),
		"43% 43/100MB 10MB/s ETA6s elapsed10s",
	);
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "download",
				phase: "progress",
				label: "Camunda 8.10 for darwin",
				received: 43_000_000,
				total: 100_000_000,
				speedBytesPerSecond: 10_000_000,
				etaSeconds: 6,
			},
			{ elapsedMs: 180_000, maxWidth: 37 },
		),
		"43% 43/100MB 10MB/s ETA6s elapsed3m",
	);
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "download",
				phase: "progress",
				label: "Camunda 8.10 for darwin",
				received: 43_000_000,
				total: 100_000_000,
				speedBytesPerSecond: 10_000_000,
				etaSeconds: 6,
			},
			{ elapsedMs: 180_000, maxWidth: 15 },
		),
		"43% elapsed3m",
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
	const narrowActivity = formatSetupProgressEvent(
		{
			version: 1,
			type: "activity",
			phase: "start",
			label: "Waiting for Camunda 8 Run to become healthy",
		},
		{ elapsedMs: 10_000, maxWidth: 37 },
	);
	assert.ok(narrowActivity.length <= 37);
	assert.match(narrowActivity, /10s elapsed$/);
});
