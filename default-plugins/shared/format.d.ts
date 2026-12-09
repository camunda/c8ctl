export function formatBytes(
	bytes: number,
	options?: { compact?: boolean },
): string;
export function formatRate(
	bytesPerSecond: number,
	options?: { compact?: boolean },
): string;
export function formatBytesOf(
	received: number,
	total: number,
	options?: { compact?: boolean },
): string;
export function formatDuration(
	seconds: number,
	options?: { compact?: boolean },
): string;
