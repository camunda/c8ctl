/**
 * Shared normalisation of a gateway / REST base path, so every path that
 * builds a URL from a configured base (SDK operations, refreshed
 * catalogue operations, manual REST requests) agrees on the same root.
 */

/** Strip every trailing `/` from `value`, without a regex (quadratic on a long run of slashes). */
export function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === "/") end--;
	return value.slice(0, end);
}

const V2_SUFFIX = /\/v2$/i;

/**
 * The gateway root of a base URL: trailing slashes stripped, then one
 * trailing `/v2` segment stripped case-insensitively (`/v2`, `/V2`, `/v2/`),
 * then trailing slashes stripped again.
 */
export function gatewayRoot(baseUrl: string): string {
	const stripped = trimTrailingSlashes(baseUrl.trim());
	return trimTrailingSlashes(stripped.replace(V2_SUFFIX, ""));
}

/**
 * The REST base of a base URL as the SDK computes it: trailing slashes
 * stripped, and `/v2` appended unless it already ends in `/v2` (any case).
 */
export function restBase(baseUrl: string): string {
	const stripped = trimTrailingSlashes(baseUrl.trim());
	return V2_SUFFIX.test(stripped) ? stripped : `${stripped}/v2`;
}
