// Sizes use binary units (1 MB = 1024² bytes), like the Modeler download bar.
const UNITS = [
	["GB", 1024 ** 3],
	["MB", 1024 ** 2],
	["KB", 1024],
	["B", 1],
] as const;

type FormatOptions = { compact?: boolean };

/** The value of `bytes` in the unit that fits `scale`, and that unit. */
function scaled(
	bytes: number,
	compact: boolean,
	scale = bytes,
): [string, string] {
	const [label, size] =
		UNITS.find(([, unitSize]) => scale >= unitSize) ?? UNITS[UNITS.length - 1];
	const decimals = compact
		? size > 1 && scale / size < 10
			? 1
			: 0
		: size >= UNITS[1][1]
			? 1
			: 0;
	return [(bytes / size).toFixed(decimals), label];
}

const joined = ([value, label]: [string, string], compact: boolean) =>
	`${value}${compact ? "" : " "}${label}`;

export function formatBytes(
	bytes: number,
	{ compact = false }: FormatOptions = {},
): string {
	return joined(scaled(bytes, compact), compact);
}

export function formatRate(
	bytesPerSecond: number,
	options?: FormatOptions,
): string {
	return `${formatBytes(bytesPerSecond, options)}/s`;
}

/** `received / total`, both in the unit of `total`. */
export function formatBytesOf(
	received: number,
	total: number,
	{ compact = false }: FormatOptions = {},
): string {
	const [value, label] = scaled(received, compact, total);
	const totalText = formatBytes(total, { compact });
	return compact ? `${value}/${totalText}` : `${value} ${label} / ${totalText}`;
}

/** Whole seconds as `45s`, `3m` or `1m 5s`; compact keeps only the largest unit. */
export function formatDuration(
	seconds: number,
	{ compact = false }: FormatOptions = {},
): string {
	const whole = Math.max(0, Math.floor(seconds));
	const minutes = Math.floor(whole / 60);
	const hours = Math.floor(minutes / 60);
	if (whole < 60) return `${whole}s`;
	if (compact) {
		if (hours === 0) return `${minutes}m`;
		return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
	}
	return whole % 60 === 0 ? `${minutes}m` : `${minutes}m ${whole % 60}s`;
}
