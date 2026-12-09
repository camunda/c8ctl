import assert from "node:assert";
import { test } from "node:test";
import { formatSetupProgressEvent } from "../../default-plugins/setup/helpers.ts";
import {
	parseSetupProgressLine,
	serializeSetupProgressEvent,
} from "../../default-plugins/shared/setup-progress.js";

const MiB = 1024 ** 2;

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
				received: 43 * MiB,
				total: 100 * MiB,
				speedBytesPerSecond: 10 * MiB,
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
				received: 43 * MiB,
				total: 100 * MiB,
				speedBytesPerSecond: 10 * MiB,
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
				received: 43 * MiB,
				total: 100 * MiB,
				speedBytesPerSecond: 10 * MiB,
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
				received: 43 * MiB,
				total: 100 * MiB,
				speedBytesPerSecond: 10 * MiB,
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

test("setup progress lines keep only the fields of their event type and phase", () => {
	const line = (event: unknown) =>
		`\x1eC8CTL_PROGRESS_V1 ${JSON.stringify(event)}\n`;
	assert.deepStrictEqual(
		parseSetupProgressLine(
			line({
				version: 1,
				type: "download",
				phase: "start",
				label: "Camunda",
				received: 0,
				total: 5,
				success: true,
				speedBytesPerSecond: 3,
				extra: 1,
			}),
		),
		{
			version: 1,
			type: "download",
			phase: "start",
			label: "Camunda",
			received: 0,
			total: 5,
		},
	);
	assert.deepStrictEqual(
		parseSetupProgressLine(
			line({
				version: 1,
				type: "download",
				phase: "end",
				label: "Camunda",
				received: 5,
				total: 5,
				success: false,
				etaSeconds: 3,
			}),
		),
		{
			version: 1,
			type: "download",
			phase: "end",
			label: "Camunda",
			received: 5,
			total: 5,
			success: false,
		},
	);
	assert.deepStrictEqual(
		parseSetupProgressLine(
			line({
				version: 1,
				type: "activity",
				phase: "start",
				label: "Waiting",
				received: 4,
				success: true,
			}),
		),
		{ version: 1, type: "activity", phase: "start", label: "Waiting" },
	);
	assert.deepStrictEqual(
		parseSetupProgressLine(
			line({
				version: 1,
				type: "activity",
				phase: "end",
				label: "Waiting",
				success: true,
			}),
		),
		{
			version: 1,
			type: "activity",
			phase: "end",
			label: "Waiting",
			success: true,
		},
	);
	for (const invalid of [
		{ type: "download", phase: "end", received: 5, total: 5 },
		{ type: "download", phase: "progress", received: 5 },
		{ type: "activity", phase: "end", success: "yes" },
		{ type: "activity", phase: "progress" },
		{ type: "constructor", phase: "start" },
		{ type: "activity", phase: ["start"] },
		{ type: ["activity"], phase: "start" },
		{ type: "activity", phase: "start", label: "two\nlines" },
		{ type: "activity", phase: "start", label: "" },
	]) {
		assert.strictEqual(
			parseSetupProgressLine(
				line({ version: 1, label: "Camunda", ...invalid }),
			),
			null,
			JSON.stringify(invalid),
		);
	}
	assert.strictEqual(parseSetupProgressLine(line([1])), null);
});

test("narrow download progress keeps the most useful metrics that fit", () => {
	const event = {
		version: 1,
		type: "download",
		phase: "progress",
		label: "Camunda 8.10 for darwin",
		received: 43 * MiB,
		total: 100 * MiB,
		speedBytesPerSecond: 10 * MiB,
		etaSeconds: 65,
	} as const;
	const fitted = [80, 40, 36, 28, 20, 12, 3].map((maxWidth) =>
		formatSetupProgressEvent(event, { elapsedMs: 65_000, maxWidth }),
	);
	assert.deepStrictEqual(fitted, [
		"43% 43/100MB 10MB/s ETA1m 5s elapsed1m Camunda 8.10 for darwin",
		"43% 43/100MB 10MB/s ETA1m 5s elapsed1m",
		"43% 10MB/s ETA1m 5s elapsed1m",
		"43% 43/100MB elapsed1m",
		"43% elapsed1m",
		"43% 43/100MB",
		"43%",
	]);
});

test("formats downloads of unknown size, download start and end, and failed activities", () => {
	const unknownSize = {
		version: 1,
		type: "download",
		phase: "progress",
		label: "Camunda",
		received: 1.5 * MiB,
		total: 0,
		speedBytesPerSecond: 2.5 * MiB,
	} as const;
	assert.strictEqual(
		formatSetupProgressEvent(unknownSize, { elapsedMs: 5_000 }),
		"Downloading Camunda: (1.5 MB downloaded) at 2.5 MB/s | 5s elapsed",
	);
	assert.strictEqual(
		formatSetupProgressEvent(unknownSize, { elapsedMs: 5_000, maxWidth: 34 }),
		"1.5MB downloaded 2.5MB/s elapsed5s",
	);
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "download",
				phase: "start",
				label: "Camunda 8.10 for darwin",
				received: 0,
				total: 0,
			},
			{ elapsedMs: 2_000 },
		),
		"Downloading Camunda 8.10 for darwin... | 2s elapsed",
	);
	const end = (success: boolean) =>
		({
			version: 1,
			type: "download",
			phase: "end",
			label: "Camunda 8.10 for darwin",
			received: 315 * MiB,
			total: 315 * MiB,
			success,
		}) as const;
	assert.deepStrictEqual(
		[true, false].flatMap((success) => [
			formatSetupProgressEvent(end(success), { elapsedMs: 90_000 }),
			formatSetupProgressEvent(end(success), {
				elapsedMs: 90_000,
				maxWidth: 40,
			}),
		]),
		[
			"Downloaded Camunda 8.10 for darwin (315.0 MB) | 1m 30s elapsed",
			"Downloaded 315MB — Cam… | 1m 30s elapsed",
			"Download failed for Camunda 8.10 for darwin (315.0 MB received) | 1m 30s elapsed",
			"Failed 315MB received … | 1m 30s elapsed",
		],
	);
	assert.strictEqual(
		formatSetupProgressEvent(
			{
				version: 1,
				type: "activity",
				phase: "end",
				label: "waiting for Camunda",
				success: false,
			},
			{ elapsedMs: 120_000 },
		),
		"Could not finish waiting for Camunda | 2m elapsed",
	);
});
