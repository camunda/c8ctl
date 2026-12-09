import { writeSync } from "node:fs";

const PREFIX = "\x1eC8CTL_PROGRESS_V1 ";

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isFlag = (value) => typeof value === "boolean";
const optional = (check) => (value) => value === undefined || check(value);

// The fields each event type and phase carries, besides version, type,
// phase and label; anything else is dropped.
const EVENT_FIELDS = new Map([
	["download:start", { received: isCount, total: isCount }],
	[
		"download:progress",
		{
			received: isCount,
			total: isCount,
			speedBytesPerSecond: optional(isCount),
			etaSeconds: optional(isCount),
		},
	],
	["download:end", { received: isCount, total: isCount, success: isFlag }],
	["activity:start", {}],
	["activity:end", { success: isFlag }],
]);

function normalizeSetupProgressEvent(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}
	const { version, type, phase, label } = value;
	if (typeof type !== "string" || typeof phase !== "string") return null;
	const fields = EVENT_FIELDS.get(`${type}:${phase}`);
	if (
		version !== 1 ||
		!fields ||
		typeof label !== "string" ||
		label.length === 0 ||
		/[\r\n]/.test(label)
	) {
		return null;
	}
	const event = { version, type, phase, label };
	for (const [field, isValid] of Object.entries(fields)) {
		const fieldValue = value[field];
		if (!isValid(fieldValue)) return null;
		if (fieldValue !== undefined) event[field] = fieldValue;
	}
	return event;
}

export function serializeSetupProgressEvent(event) {
	const normalized = normalizeSetupProgressEvent(event);
	if (!normalized) throw new TypeError("Invalid setup progress event");
	return `${PREFIX}${JSON.stringify(normalized)}\n`;
}

export function parseSetupProgressLine(line) {
	const normalizedLine = line.endsWith("\r") ? line.slice(0, -1) : line;
	if (!normalizedLine.startsWith(PREFIX)) return null;

	try {
		return normalizeSetupProgressEvent(
			JSON.parse(normalizedLine.slice(PREFIX.length)),
		);
	} catch {
		return null;
	}
}

export function emitSetupProgress(event) {
	if (process.env.C8CTL_SETUP_PROGRESS !== "1") return;
	writeSync(2, serializeSetupProgressEvent(event));
}

/** Emits an activity start and returns a function that emits its end. */
export function startActivity(label) {
	emitSetupProgress({ version: 1, type: "activity", phase: "start", label });
	return (success) =>
		emitSetupProgress({
			version: 1,
			type: "activity",
			phase: "end",
			label,
			success,
		});
}
