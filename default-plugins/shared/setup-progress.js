import { writeSync } from "node:fs";

const PREFIX = "\x1eC8CTL_PROGRESS_V1 ";

function isNonNegativeSafeInteger(value) {
	return Number.isSafeInteger(value) && value >= 0;
}

function normalizeSetupProgressEvent(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}

	const version = Reflect.get(value, "version");
	const type = Reflect.get(value, "type");
	const phase = Reflect.get(value, "phase");
	const label = Reflect.get(value, "label");
	if (
		version !== 1 ||
		typeof label !== "string" ||
		label.length === 0 ||
		/[\r\n]/.test(label)
	) {
		return null;
	}

	if (type === "download") {
		const received = Reflect.get(value, "received");
		const total = Reflect.get(value, "total");
		if (
			!isNonNegativeSafeInteger(received) ||
			!isNonNegativeSafeInteger(total)
		) {
			return null;
		}
		if (phase === "start" || phase === "progress") {
			if (phase === "start") return { version, type, phase, label, received, total };
			const speedBytesPerSecond = Reflect.get(value, "speedBytesPerSecond");
			const etaSeconds = Reflect.get(value, "etaSeconds");
			if (
				(speedBytesPerSecond !== undefined &&
					!isNonNegativeSafeInteger(speedBytesPerSecond)) ||
				(etaSeconds !== undefined && !isNonNegativeSafeInteger(etaSeconds))
			) {
				return null;
			}
			return {
				version,
				type,
				phase,
				label,
				received,
				total,
				...(speedBytesPerSecond !== undefined ? { speedBytesPerSecond } : {}),
				...(etaSeconds !== undefined ? { etaSeconds } : {}),
			};
		}
		if (phase === "end" && typeof Reflect.get(value, "success") === "boolean") {
			return {
				version,
				type,
				phase,
				label,
				received,
				total,
				success: Reflect.get(value, "success"),
			};
		}
		return null;
	}

	if (type === "activity") {
		if (phase === "start") return { version, type, phase, label };
		if (phase === "end" && typeof Reflect.get(value, "success") === "boolean") {
			return {
				version,
				type,
				phase,
				label,
				success: Reflect.get(value, "success"),
			};
		}
	}

	return null;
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
