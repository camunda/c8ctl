import { writeSync } from "node:fs";
import { isRecord } from "../../src/core/index.ts";

const PREFIX = "\x1eC8CTL_PROGRESS_V1 ";

export type SetupProgressEvent =
	| {
			version: 1;
			type: "download";
			phase: "start";
			label: string;
			received: number;
			total: number;
	  }
	| {
			version: 1;
			type: "download";
			phase: "progress";
			label: string;
			received: number;
			total: number;
			speedBytesPerSecond?: number;
			etaSeconds?: number;
	  }
	| {
			version: 1;
			type: "download";
			phase: "end";
			label: string;
			received: number;
			total: number;
			success: boolean;
	  }
	| {
			version: 1;
			type: "activity";
			phase: "start";
			label: string;
	  }
	| {
			version: 1;
			type: "activity";
			phase: "end";
			label: string;
			success: boolean;
	  };

const isCount = (value: unknown): value is number =>
	Number.isSafeInteger(value) && typeof value === "number" && value >= 0;
const isFlag = (value: unknown): value is boolean => typeof value === "boolean";
const isOptionalCount = (value: unknown): value is number | undefined =>
	value === undefined || isCount(value);

// Each event type and phase keeps only its own fields, besides version,
// type, phase and label; anything else is dropped.
function normalizeSetupProgressEvent(
	value: unknown,
): SetupProgressEvent | null {
	if (!isRecord(value)) return null;
	const { version, type, phase, label } = value;
	if (
		version !== 1 ||
		typeof type !== "string" ||
		typeof phase !== "string" ||
		typeof label !== "string" ||
		label.length === 0 ||
		/[\r\n]/.test(label)
	) {
		return null;
	}
	const { received, total, success, speedBytesPerSecond, etaSeconds } = value;
	switch (`${type}:${phase}`) {
		case "download:start":
			return isCount(received) && isCount(total)
				? { version, type: "download", phase: "start", label, received, total }
				: null;
		case "download:progress":
			return isCount(received) &&
				isCount(total) &&
				isOptionalCount(speedBytesPerSecond) &&
				isOptionalCount(etaSeconds)
				? {
						version,
						type: "download",
						phase: "progress",
						label,
						received,
						total,
						...(speedBytesPerSecond === undefined
							? {}
							: { speedBytesPerSecond }),
						...(etaSeconds === undefined ? {} : { etaSeconds }),
					}
				: null;
		case "download:end":
			return isCount(received) && isCount(total) && isFlag(success)
				? {
						version,
						type: "download",
						phase: "end",
						label,
						received,
						total,
						success,
					}
				: null;
		case "activity:start":
			return { version, type: "activity", phase: "start", label };
		case "activity:end":
			return isFlag(success)
				? { version, type: "activity", phase: "end", label, success }
				: null;
		default:
			return null;
	}
}

export function serializeSetupProgressEvent(event: SetupProgressEvent): string {
	const normalized = normalizeSetupProgressEvent(event);
	if (!normalized) throw new TypeError("Invalid setup progress event");
	return `${PREFIX}${JSON.stringify(normalized)}\n`;
}

export function parseSetupProgressLine(
	line: string,
): SetupProgressEvent | null {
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

export function emitSetupProgress(event: SetupProgressEvent): void {
	if (process.env.C8CTL_SETUP_PROGRESS !== "1") return;
	writeSync(2, serializeSetupProgressEvent(event));
}

/** Emits an activity start and returns a function that emits its end. */
export function startActivity(label: string): (success: boolean) => void {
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
