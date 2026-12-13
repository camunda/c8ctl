import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	createWriteStream,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { platform as osPlatform } from "node:os";
import { finished } from "node:stream/promises";
import { isRecord, type Logger } from "../../src/core/index.ts";
import {
	formatBytes,
	formatBytesOf,
	formatDuration,
	formatRate,
} from "./format.ts";
import {
	emitSetupProgress,
	type SetupProgressEvent,
} from "./setup-progress.ts";

export type DownloadProgress = {
	received: number;
	total: number;
	/** Bytes received by this invocation, across attempts. */
	transferred: number;
};

export type DownloadResult = {
	bytes: number;
	etag: string | null;
};

export type DownloadWithRetryOptions = {
	url: string;
	targetFile: string;
	logger: Logger;
	label?: string;
	sourceName?: string;
	verbose?: boolean;
	maxRetries?: number;
	retryDelayMs?: number;
	stallTimeoutMs?: number;
	progressIntervalMs?: number;
	slowDownloadWarningAfterMs?: number;
	slowDownloadThresholdBytesPerSecond?: number;
	mirrorEnvVar?: string;
	downloadDirectoryEnvVar?: string;
	manualDownloadUrl?: string;
	manualDownloadHint?: string;
	extraHints?: string[];
	signal?: AbortSignal;
	emitConsoleProgress?: boolean;
	includeHttpFailureHints?: boolean;
	onProgress?: (progress: DownloadProgress) => void;
};

export type FetchTextWithRetryOptions = {
	url: string;
	sourceName?: string;
	mirrorEnvVar?: string;
	manualDownloadUrl?: string;
	extraHints?: string[];
	maxRetries?: number;
	retryDelayMs?: number;
	logger?: Logger;
	signal?: AbortSignal;
};

type ErrorChainEntry = { name: string; code?: string; message: string };

// Extra properties attached to download errors; `status` keeps whatever an
// upstream error carried.
type DownloadErrorProps = {
	cause?: unknown;
	reason?: string;
	retryable?: boolean;
	fileSystem?: boolean;
	restartFromZero?: boolean;
	interrupted?: boolean;
	status?: unknown;
	attempts?: number;
	keptFileNote?: string;
};

type Validator = { type: "etag" | "last-modified"; value: string };

type ResumeMetadata = {
	validatorType: Validator["type"];
	validator: string;
	total: number;
};

type DownloadState = {
	written: number;
	total: number;
	validator: Validator | null;
	etag: string | null;
	reportedPercent: number;
	reportedBytes: number;
	reportedAt: number;
	connected: boolean;
	maxBytesReceived: number;
	attemptBytes: number;
	totalBytesReceived: number;
	slowWarningShown: boolean;
};

type DownloadContext = {
	url: string;
	targetFile: string;
	state: DownloadState;
	logger: Logger;
	verboseLog: (message: string) => void;
	label: string;
	signal: AbortSignal | undefined;
	startedAt: number;
	stallTimeoutMs: number;
	progressIntervalMs: number;
	slowDownloadWarningAfterMs: number;
	slowDownloadThresholdBytesPerSecond: number;
	mirrorEnvVar: string;
	manualDownloadUrl: string;
	emitConsoleProgress: boolean;
	onProgress: ((progress: DownloadProgress) => void) | undefined;
};

type DownloadEvent = Extract<SetupProgressEvent, { type: "download" }>;
type DownloadPhaseEvent<P extends DownloadEvent["phase"]> = Extract<
	DownloadEvent,
	{ phase: P }
>;

export const DEFAULT_DOWNLOAD_MAX_RETRIES = 3;
export const DEFAULT_DOWNLOAD_RETRY_DELAY_MS = 2_000;
export const DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;
const DEFAULT_SLOW_DOWNLOAD_WARNING_AFTER_MS = 10_000;
const DEFAULT_SLOW_DOWNLOAD_THRESHOLD_BYTES_PER_SECOND = 512 * 1024;
const RESUME_METADATA_VERSION = 1;
const RESUME_METADATA_SUFFIX = ".resume.json";
const PROGRESS_STEP_PERCENT = 5;

const TLS_ERROR_CODES = new Set([
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_CRL",
	"UNABLE_TO_DECRYPT_CERT_SIGNATURE",
	"UNABLE_TO_DECRYPT_CRL_SIGNATURE",
	"UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
	"CERT_SIGNATURE_FAILURE",
	"CRL_SIGNATURE_FAILURE",
	"CERT_NOT_YET_VALID",
	"CERT_HAS_EXPIRED",
	"CRL_NOT_YET_VALID",
	"CRL_HAS_EXPIRED",
	"ERROR_IN_CERT_NOT_BEFORE_FIELD",
	"ERROR_IN_CERT_NOT_AFTER_FIELD",
	"ERROR_IN_CRL_LAST_UPDATE_FIELD",
	"ERROR_IN_CRL_NEXT_UPDATE_FIELD",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"CERT_CHAIN_TOO_LONG",
	"CERT_REVOKED",
	"INVALID_CA",
	"PATH_LENGTH_EXCEEDED",
	"INVALID_PURPOSE",
	"CERT_UNTRUSTED",
	"CERT_REJECTED",
	"HOSTNAME_MISMATCH",
	"ERR_TLS_CERT_ALTNAME_INVALID",
]);

const PROXY_ENV_VARS = [
	"HTTPS_PROXY",
	"https_proxy",
	"HTTP_PROXY",
	"http_proxy",
	"NO_PROXY",
	"no_proxy",
];

function formatDelay(ms: number): string {
	return ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${Math.round(ms)}ms`;
}

function downloadError(message: string, props: DownloadErrorProps = {}) {
	const { cause, ...rest } = props;
	return Object.assign(
		new Error(message, cause === undefined ? undefined : { cause }),
		rest,
	);
}

export function errorChain(error: unknown): ErrorChainEntry[] {
	const chain: ErrorChainEntry[] = [];
	const seen = new Set<unknown>();
	let current = error;
	while (
		current !== undefined &&
		current !== null &&
		!seen.has(current) &&
		chain.length < 10
	) {
		seen.add(current);
		if (typeof current === "object") {
			chain.push({
				name:
					"name" in current && typeof current.name === "string"
						? current.name
						: "Error",
				code:
					"code" in current && typeof current.code === "string"
						? current.code
						: undefined,
				message:
					"message" in current && typeof current.message === "string"
						? current.message
						: String(current),
			});
			current = "cause" in current ? current.cause : undefined;
		} else {
			chain.push({
				name: typeof current,
				code: undefined,
				message: String(current),
			});
			break;
		}
	}
	return chain;
}

function formatChainEntry({ name, code, message }: ErrorChainEntry): string {
	return `${name}${code ? ` [${code}]` : ""}: ${message}`;
}

function rootCauseDetail(error: unknown): string {
	const root = errorChain(error).at(-1);
	if (!root) return String(error);
	return root.code ? `${root.code}: ${root.message}` : root.message;
}

export function describeDownloadFailure(error: unknown): string {
	if (isRecord(error) && typeof error.reason === "string") return error.reason;
	const chain = errorChain(error);
	const codes = new Set(
		chain
			.map((entry) => entry.code)
			.filter((code): code is string => Boolean(code)),
	);
	const has = (...candidates: string[]) =>
		candidates.some((code) => codes.has(code));
	if (
		has(
			"UND_ERR_SOCKET",
			"ECONNRESET",
			"EPIPE",
			"UND_ERR_CLOSED",
			"ECONNABORTED",
		)
	) {
		return "the connection was closed by the server or a proxy";
	}
	if (
		has(
			"UND_ERR_BODY_TIMEOUT",
			"UND_ERR_HEADERS_TIMEOUT",
			"UND_ERR_CONNECT_TIMEOUT",
			"ETIMEDOUT",
		)
	) {
		return "the connection timed out";
	}
	if (has("ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN")) {
		return "the network is unreachable";
	}
	if (has("ENOTFOUND", "EAI_AGAIN")) {
		return "the server name could not be resolved (DNS lookup failed)";
	}
	if (has("ECONNREFUSED")) return "the connection was refused";
	if ([...codes].some((code) => TLS_ERROR_CODES.has(code))) {
		return "the server certificate could not be verified";
	}
	if (chain.some((entry) => entry.message === "terminated")) {
		return "the connection was closed unexpectedly";
	}
	return chain.at(-1)?.message ?? String(error);
}

function networkError(error: unknown) {
	const codes = errorChain(error).map((entry) => entry.code);
	return downloadError(describeDownloadFailure(error), {
		cause: error,
		reason: describeDownloadFailure(error),
		retryable: !codes.some((code) => code && TLS_ERROR_CODES.has(code)),
	});
}

function fileSystemError(error: unknown, targetFile?: string) {
	const message = error instanceof Error ? error.message : String(error);
	return downloadError(
		`${targetFile ? `Could not save the download to ${targetFile}: ` : ""}${message}`,
		{
			cause: error,
			reason: message,
			retryable: false,
			fileSystem: true,
		},
	);
}

export function isRetryableDownloadError(error: unknown): boolean {
	return isRecord(error) && error.retryable === true;
}

function parseContentRange(value: string | null) {
	const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec((value || "").trim());
	if (!match) return null;
	return {
		start: Number(match[1]),
		end: Number(match[2]),
		total: match[3] === "*" ? 0 : Number(match[3]),
	};
}

function fileSizeOrZero(file: string): number {
	try {
		const stats = statSync(file);
		return stats.isFile() ? stats.size : 0;
	} catch {
		return 0;
	}
}

/**
 * True when a value contains an `@` that is not inside an http(s) authority.
 * A scheme-less value such as `https:pw/segment@host` (username `https`) or
 * `qauser:pw@host` parses with the password as host/path, so redaction that
 * trusts `new URL()` would pass it through verbatim: fail closed instead.
 */
function hasAtOutsideHttpAuthority(value: string): boolean {
	if (!value.includes("@")) return false;
	const authority = /^https?:\/\/([^/\\?#]*)/i.exec(value);
	return !authority || value.lastIndexOf("@") >= authority[0].length;
}

export function redactUrl(value: string, fallback = "(invalid URL)"): string {
	if (hasAtOutsideHttpAuthority(value)) return fallback;
	try {
		const url = new URL(value);
		if (url.username || url.password) {
			url.username = "***";
			url.password = "";
		}
		const query = url.search || url.hash ? "?<redacted>" : "";
		url.search = "";
		url.hash = "";
		return `${url.toString()}${query}`;
	} catch {
		return fallback;
	}
}

/**
 * Redacts credentials in any URL embedded in free text, such as an error
 * message from undici that quotes the request URL verbatim.
 *
 * Pass the URLs the caller requested as `knownUrls`: each is replaced verbatim
 * by its `redactUrl` form first, because a raw `@` or space in a password
 * defeats the generic pattern below.
 */
export function redactUrlsInText(
	text: string,
	knownUrls: readonly string[] = [],
): string {
	let result = text;
	for (const known of knownUrls) {
		if (known && /[@?#]/.test(known)) {
			result = result.split(known).join(redactUrl(known, "(redacted URL)"));
		}
	}
	return result.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, "$1***@");
}

function invalidDownloadUrlReason(value: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return "not a valid URL";
	}
	if (hasAtOutsideHttpAuthority(value)) {
		return /^https?:\/\//i.test(value)
			? "the URL contains @ outside its host (percent-encode it as %40)"
			: "URL must start with http:// or https://";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		if (value.includes("@") || !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
			return "URL must start with http:// or https://";
		}
		return `unsupported protocol ${parsed.protocol} (use http or https)`;
	}
	if (parsed.username || parsed.password) {
		return "the URL contains credentials, which fetch() does not send";
	}
	return null;
}

function isHttpsProxyConfigured(): boolean {
	return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy);
}

function isEnvProxyEnabled(): boolean {
	return process.env.NODE_USE_ENV_PROXY === "1";
}

function proxyHint(): string {
	if (isHttpsProxyConfigured() && !isEnvProxyEnabled()) {
		return (
			"HTTPS_PROXY is set, but Node.js only uses it when NODE_USE_ENV_PROXY=1 is set as well " +
			"(Node.js 22.21+ or 24.5+). Set NODE_USE_ENV_PROXY=1 and try again."
		);
	}
	return "Behind a proxy? Set HTTPS_PROXY together with NODE_USE_ENV_PROXY=1 (Node.js 22.21+ or 24.5+).";
}

function mirrorHint(mirrorEnvVar: string): string {
	const override = process.env[mirrorEnvVar];
	if (override) {
		return (
			`${mirrorEnvVar} points the download at ${redactUrl(override)}. ` +
			`Make sure that server is reachable, or unset it to use the official Camunda download.`
		);
	}
	return `Use a mirror: set ${mirrorEnvVar} to a base URL with the same layout as the official Camunda download.`;
}

function failureHints({
	manualDownloadHint,
	manualDownloadUrl,
	extraHints,
}: {
	manualDownloadHint?: string;
	manualDownloadUrl?: string;
	extraHints: string[];
}): string[] {
	return [
		...(manualDownloadHint
			? [manualDownloadHint]
			: manualDownloadUrl
				? [`Download manually from ${redactUrl(manualDownloadUrl)}.`]
				: []),
		...extraHints,
	];
}

function buildDownloadFailureMessage({
	error,
	url,
	sourceName,
	attempts,
	connected,
	maxBytesReceived = 0,
	total = 0,
	targetFile,
	downloadDirectoryEnvVar,
	keptFileNote,
	extraHints,
	mirrorEnvVar,
}: {
	error: unknown;
	url: string;
	sourceName: string;
	attempts: number;
	connected: boolean;
	maxBytesReceived?: number;
	total?: number;
	targetFile?: string;
	downloadDirectoryEnvVar?: string;
	keptFileNote?: string;
	extraHints: string[];
	mirrorEnvVar: string;
}): string {
	const codes = errorChain(error)
		.map((entry) => entry.code)
		.filter((code): code is string => Boolean(code));

	if (isRecord(error) && error.fileSystem === true) {
		return (
			`Could not save the download to ${targetFile}: ${rootCauseDetail(error)}\n` +
			(keptFileNote ? `${keptFileNote}\n` : "") +
			`URL: ${redactUrl(url)}\n` +
			"What you can try:\n" +
			"  - Check that there is enough free disk space and that you can write to that directory.\n" +
			`  - Set ${downloadDirectoryEnvVar} to a different directory to download there instead.`
		);
	}

	const reason = describeDownloadFailure(error);
	const detail = rootCauseDetail(error);
	const attemptsText = `${attempts} attempt${attempts === 1 ? "" : "s"}`;
	const lines = [
		connected
			? `Download failed after ${attemptsText}: ${reason}.`
			: `Cannot reach ${sourceName} (${attemptsText}): ${reason}.`,
	];
	if (errorChain(error).length > 1 && detail !== reason) {
		lines.push(`Cause: ${detail}`);
	}
	lines.push(`URL: ${redactUrl(url)}`);
	if (maxBytesReceived > 0) {
		lines.push(
			`Received ${formatBytes(maxBytesReceived)}${total > 0 ? ` of ${formatBytes(total)}` : ""} before giving up` +
				(keptFileNote ? "." : "; the incomplete download was removed."),
		);
	}
	if (keptFileNote) lines.push(keptFileNote);
	const hints = [
		"Please check your network connection and VPN, then try again.",
		proxyHint(),
		...(codes.some((code) => TLS_ERROR_CODES.has(code))
			? [
					"If your network inspects HTTPS traffic, point NODE_EXTRA_CA_CERTS at your organization's CA certificate file.",
				]
			: []),
		mirrorHint(mirrorEnvVar),
		...extraHints,
	];
	lines.push("What you can try:", ...hints.map((hint) => `  - ${hint}`));
	return lines.join("\n");
}

function resumeMetadataPath(targetFile: string): string {
	return `${targetFile}${RESUME_METADATA_SUFFIX}`;
}

function urlFingerprint(url: string): string {
	return createHash("sha256").update(url).digest("hex");
}

function removeFileIfPresent(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch (error) {
		if (existsSync(path)) throw fileSystemError(error);
	}
}

function discardIncompleteDownload(targetFile: string): void {
	removeFileIfPresent(targetFile);
	removeFileIfPresent(resumeMetadataPath(targetFile));
}

function readResumeMetadata(
	targetFile: string,
	url: string,
): { metadata: ResumeMetadata | null; reason: string | null } {
	const metadataPath = resumeMetadataPath(targetFile);
	if (!existsSync(targetFile)) {
		if (existsSync(metadataPath)) removeFileIfPresent(metadataPath);
		return { metadata: null, reason: null };
	}

	let stats: Stats;
	try {
		stats = statSync(targetFile);
	} catch (error) {
		throw fileSystemError(error, targetFile);
	}
	if (!stats.isFile()) {
		throw fileSystemError(
			new Error("a regular file is required at the archive path"),
			targetFile,
		);
	}
	const size = stats.size;
	if (size === 0) {
		discardIncompleteDownload(targetFile);
		return { metadata: null, reason: null };
	}
	if (!existsSync(metadataPath)) {
		return {
			metadata: null,
			reason:
				"the partial download has no saved ETag or Last-Modified validator",
		};
	}

	let metadata: unknown;
	try {
		metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	} catch {
		return { metadata: null, reason: "its saved validator is invalid" };
	}
	if (
		!isRecord(metadata) ||
		metadata.version !== RESUME_METADATA_VERSION ||
		metadata.urlFingerprint !== urlFingerprint(url)
	) {
		return {
			metadata: null,
			reason: "the download URL changed or its saved metadata is invalid",
		};
	}
	const { validatorType, validator, total } = metadata;
	if (
		(validatorType !== "etag" && validatorType !== "last-modified") ||
		typeof validator !== "string" ||
		validator.length === 0 ||
		/[\r\n]/.test(validator) ||
		typeof total !== "number" ||
		!Number.isSafeInteger(total) ||
		total < 0 ||
		(total > 0 && size > total)
	) {
		return { metadata: null, reason: "its saved validator is invalid" };
	}
	return { metadata: { validatorType, validator, total }, reason: null };
}

function writeResumeMetadata(
	targetFile: string,
	url: string,
	validator: Validator | null,
	total: number,
): void {
	if (!validator) {
		removeFileIfPresent(resumeMetadataPath(targetFile));
		return;
	}
	const path = resumeMetadataPath(targetFile);
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(
			temporary,
			JSON.stringify({
				version: RESUME_METADATA_VERSION,
				urlFingerprint: urlFingerprint(url),
				validatorType: validator.type,
				validator: validator.value,
				total,
			}),
			{ flag: "wx", mode: 0o600 },
		);
		removeFileIfPresent(path);
		renameSync(temporary, path);
	} catch (error) {
		removeFileIfPresent(temporary);
		throw fileSystemError(error);
	}
}

function responseValidator(response: Response): Validator | null {
	const etag = response.headers.get("etag");
	if (etag && !etag.startsWith("W/")) {
		return { type: "etag", value: etag };
	}
	const lastModified = response.headers.get("last-modified");
	return lastModified ? { type: "last-modified", value: lastModified } : null;
}

function sameValidator(
	first: Validator | null,
	second: Validator | null,
): boolean {
	return (
		first !== null &&
		second !== null &&
		first.type === second.type &&
		first.value === second.value
	);
}

// Speed and ETA cover this attempt only, so a resumed download is not
// credited with the bytes it already had on disk.
function downloadProgressEvent(
	phase: "start",
	label: string,
	state: DownloadState,
): DownloadPhaseEvent<"start">;
function downloadProgressEvent(
	phase: "progress",
	label: string,
	state: DownloadState,
	options: { startedAt: number },
): DownloadPhaseEvent<"progress">;
function downloadProgressEvent(
	phase: "end",
	label: string,
	state: DownloadState,
	options: { success: boolean },
): DownloadPhaseEvent<"end">;
// The overloads tie each phase to its fields; this signature is their union.
function downloadProgressEvent(
	phase: DownloadEvent["phase"],
	label: string,
	state: DownloadState,
	{ success, startedAt }: { success?: boolean; startedAt?: number } = {},
): {
	version: 1;
	type: "download";
	phase: DownloadEvent["phase"];
	label: string;
	received: number;
	total: number;
	success?: boolean;
	speedBytesPerSecond?: number;
	etaSeconds?: number;
} {
	const elapsedMs = startedAt === undefined ? 0 : Date.now() - startedAt;
	const speed =
		elapsedMs > 0 ? Math.round((state.attemptBytes * 1000) / elapsedMs) : 0;
	const remaining = state.total - state.written;
	const metrics =
		phase === "progress" && Number.isSafeInteger(speed) && speed > 0
			? {
					speedBytesPerSecond: speed,
					...(state.total > 0 && remaining > 0
						? { etaSeconds: Math.ceil(remaining / speed) }
						: {}),
				}
			: {};
	return {
		version: 1,
		type: "download",
		phase,
		label,
		received: state.written,
		total: state.total,
		...(phase === "end" ? { success } : {}),
		...metrics,
	};
}

function consoleProgressLine({
	received,
	total,
	speedBytesPerSecond,
	etaSeconds,
}: DownloadPhaseEvent<"progress">): string {
	const rate =
		speedBytesPerSecond === undefined ? "n/a" : formatRate(speedBytesPerSecond);
	const eta =
		etaSeconds === undefined ? "" : `, ETA ${formatDuration(etaSeconds)}`;
	return total > 0
		? `//> ${Math.floor((received / total) * 100)}% (${formatBytesOf(received, total)}) at ${rate}${eta}`
		: `//> ${formatBytes(received)} (total size unknown) at ${rate}`;
}

function notifyProgress({
	onProgress,
	state,
}: Pick<DownloadContext, "onProgress" | "state">): void {
	onProgress?.({
		received: state.written,
		total: state.total,
		transferred: state.totalBytesReceived,
	});
}

function reportDownloadProgress(
	{
		state,
		logger,
		progressIntervalMs,
		label,
		emitConsoleProgress,
	}: DownloadContext,
	startedAt: number,
): void {
	const now = Date.now();
	const percentage =
		state.total > 0 ? Math.floor((state.written / state.total) * 100) : 0;
	const stepReached =
		state.total > 0 &&
		percentage >= state.reportedPercent + PROGRESS_STEP_PERCENT;
	const intervalPassed =
		now - state.reportedAt >= progressIntervalMs &&
		state.written > state.reportedBytes;
	if (!stepReached && !intervalPassed) return;

	const event = downloadProgressEvent("progress", label, state, { startedAt });
	if (emitConsoleProgress) logger.info(consoleProgressLine(event));
	emitSetupProgress(event);
	state.reportedPercent = percentage;
	state.reportedBytes = state.written;
	state.reportedAt = now;
}

function warnIfDownloadIsSlow({
	state,
	logger,
	startedAt,
	slowDownloadWarningAfterMs: warningAfterMs,
	slowDownloadThresholdBytesPerSecond: thresholdBytesPerSecond,
	mirrorEnvVar,
	manualDownloadUrl,
}: DownloadContext): void {
	if (state.slowWarningShown || state.totalBytesReceived <= 0) {
		return;
	}
	const elapsed = Date.now() - startedAt;
	if (elapsed < warningAfterMs || elapsed <= 0) return;
	const averageBytesPerSecond = state.totalBytesReceived / (elapsed / 1000);
	if (averageBytesPerSecond >= thresholdBytesPerSecond) return;

	state.slowWarningShown = true;
	const averageSpeed = formatRate(averageBytesPerSecond);
	// With an unknown total (chunked response) there is no ETA to give.
	const timing =
		state.total > 0
			? `; estimated total time ${formatDuration(Math.ceil(state.total / averageBytesPerSecond))} (${formatDuration(Math.ceil(Math.max(0, state.total - state.written) / averageBytesPerSecond))} remaining)`
			: "";
	logger.warn(
		`Download is slower than expected: average speed ${averageSpeed}${timing}. ` +
			`Try a faster network; ${proxyHint()} ${mirrorHint(mirrorEnvVar)} ` +
			`Or download manually from ${redactUrl(manualDownloadUrl)}.`,
	);
}

function invalidUrlError(url: string, reason: string, mirrorEnvVar: string) {
	return downloadError(
		`Cannot download from ${redactUrl(url)}: ${reason}.` +
			(process.env[mirrorEnvVar] ? ` Check ${mirrorEnvVar}.` : ""),
		{ reason, retryable: false },
	);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
	if (signal.aborted) {
		return Promise.reject(signal.reason ?? new Error("Download interrupted"));
	}
	return new Promise((resolve, reject) => {
		const cleanup = () => signal.removeEventListener("abort", onAbort);
		const timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			cleanup();
			reject(signal.reason ?? new Error("Download interrupted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

// Returns `retry(error, warn)`: false when `error` gets no further attempt;
// otherwise it passes "Retrying (n/max) in …" to `warn` and waits the backoff,
// which rejects when `signal` aborts.
function retryWithBackoff({
	maxRetries,
	retryDelayMs,
	signal,
}: {
	maxRetries: number;
	retryDelayMs: number;
	signal: AbortSignal | undefined;
}): (error: unknown, warn: (retryText: string) => void) => Promise<boolean> {
	let retriesUsed = 0;
	return async (error, warn) => {
		if (
			signal?.aborted ||
			!isRetryableDownloadError(error) ||
			retriesUsed >= maxRetries
		) {
			return false;
		}
		retriesUsed += 1;
		const delay = retryDelayMs * 2 ** (retriesUsed - 1);
		warn(`Retrying (${retriesUsed}/${maxRetries}) in ${formatDelay(delay)}`);
		await sleep(delay, signal);
		return true;
	};
}

// Discards the partial and resets every resume and reporting field. The
// returned error starts the next attempt without using a retry.
function restartFromZero(
	{ state, targetFile, logger }: DownloadContext,
	because: string,
	{ reason = because, ...props }: DownloadErrorProps = {},
) {
	discardIncompleteDownload(targetFile);
	Object.assign(state, {
		written: 0,
		total: 0,
		validator: null,
		etag: null,
		reportedPercent: 0,
		reportedBytes: 0,
	} satisfies Omit<
		DownloadState,
		| "reportedAt"
		| "connected"
		| "maxBytesReceived"
		| "attemptBytes"
		| "totalBytesReceived"
		| "slowWarningShown"
	>);
	logger.info(
		`The saved download was discarded because ${because}; restarting from the beginning.`,
	);
	return downloadError(reason, {
		reason,
		retryable: true,
		restartFromZero: true,
		...props,
	});
}

export async function downloadWithRetry({
	url,
	targetFile,
	logger,
	label = "Camunda download",
	sourceName = "the Camunda Download Center",
	verbose = false,
	maxRetries = DEFAULT_DOWNLOAD_MAX_RETRIES,
	retryDelayMs = DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
	stallTimeoutMs = DEFAULT_DOWNLOAD_STALL_TIMEOUT_MS,
	progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
	slowDownloadWarningAfterMs = DEFAULT_SLOW_DOWNLOAD_WARNING_AFTER_MS,
	slowDownloadThresholdBytesPerSecond = DEFAULT_SLOW_DOWNLOAD_THRESHOLD_BYTES_PER_SECOND,
	mirrorEnvVar = "C8CTL_C8RUN_DOWNLOAD_URL",
	downloadDirectoryEnvVar = "C8RUN_CACHE_DIR",
	manualDownloadUrl = url,
	manualDownloadHint,
	extraHints = [],
	signal,
	emitConsoleProgress = true,
	includeHttpFailureHints = false,
	onProgress,
}: DownloadWithRetryOptions): Promise<DownloadResult> {
	const invalid = invalidDownloadUrlReason(url);
	if (invalid) throw invalidUrlError(url, invalid, mirrorEnvVar);
	const initialResume = readResumeMetadata(targetFile, url);
	if (initialResume.reason) {
		logger.info(
			`Discarding the incomplete download because ${initialResume.reason}; restarting from the beginning.`,
		);
		discardIncompleteDownload(targetFile);
	}

	const resumedBytes = initialResume.metadata ? fileSizeOrZero(targetFile) : 0;
	const state: DownloadState = {
		written: resumedBytes,
		total: initialResume.metadata?.total ?? 0,
		validator: initialResume.metadata
			? {
					type: initialResume.metadata.validatorType,
					value: initialResume.metadata.validator,
				}
			: null,
		etag: initialResume.metadata?.validator ?? null,
		reportedPercent: 0,
		reportedBytes: resumedBytes,
		reportedAt: Date.now(),
		connected: false,
		maxBytesReceived: resumedBytes,
		attemptBytes: 0,
		totalBytesReceived: 0,
		slowWarningShown: false,
	};
	const verboseLog = verbose
		? (message: string) =>
				logger.info(`[verbose] ${message}`, {
					stream: "stderr",
					essential: true,
				})
		: () => {};
	const ctx: DownloadContext = {
		url,
		targetFile,
		state,
		logger,
		verboseLog,
		label,
		signal,
		startedAt: Date.now(),
		stallTimeoutMs,
		progressIntervalMs,
		slowDownloadWarningAfterMs,
		slowDownloadThresholdBytesPerSecond,
		mirrorEnvVar,
		manualDownloadUrl,
		emitConsoleProgress,
		onProgress,
	};
	const totalAttempts = maxRetries + 1;

	if (verbose) {
		const proxyVars = PROXY_ENV_VARS.filter((name) => process.env[name]).map(
			(name) =>
				name.toLowerCase() === "no_proxy"
					? `${name}=${process.env[name]}`
					: `${name}=${redactUrl(process.env[name] ?? "", "(set)")}`,
		);
		verboseLog(`Download URL: ${redactUrl(url)}`);
		verboseLog(`Target file: ${targetFile}`);
		verboseLog(
			`Node.js ${process.version}; NODE_USE_ENV_PROXY=${process.env.NODE_USE_ENV_PROXY ?? "(not set)"}`,
		);
		verboseLog(
			`Proxy environment: ${proxyVars.length > 0 ? proxyVars.join(", ") : "(none set)"}`,
		);
		verboseLog(
			`Retry policy: up to ${maxRetries} retries (backoff starting at ${formatDelay(retryDelayMs)}), ` +
				`stall timeout ${formatDelay(stallTimeoutMs)}`,
		);
	}

	emitSetupProgress(downloadProgressEvent("start", label, state));
	notifyProgress(ctx);

	const retry = retryWithBackoff({ maxRetries, retryDelayMs, signal });
	let lastError: unknown;
	let attempt = 0;
	while (true) {
		attempt += 1;
		const attemptStartedAt = Date.now();
		state.attemptBytes = 0;
		verboseLog(`Attempt ${attempt}/${totalAttempts} started`);
		try {
			await downloadAttempt(ctx, attemptStartedAt);
			const elapsed = Date.now() - attemptStartedAt;
			verboseLog(
				`Attempt ${attempt}/${totalAttempts} completed after ${formatDelay(elapsed)}: ` +
					`${formatBytes(state.attemptBytes)} received (${elapsed > 0 ? formatRate((state.attemptBytes * 1000) / elapsed) : "n/a"}), ` +
					`${formatBytes(state.written)} total`,
			);
			removeFileIfPresent(resumeMetadataPath(targetFile));
			emitSetupProgress(
				downloadProgressEvent("end", label, state, { success: true }),
			);
			return { bytes: state.written, etag: state.etag };
		} catch (error) {
			lastError = error;
			const elapsed = Date.now() - attemptStartedAt;
			verboseLog(
				`Attempt ${attempt}/${totalAttempts} failed after ${formatDelay(elapsed)}: ` +
					`${formatBytes(state.attemptBytes)} received in this attempt, ${formatBytes(state.written)} on disk`,
			);
			const chain = errorChain(error);
			chain.forEach((entry, index) => {
				verboseLog(
					`${index === 0 ? "Error details" : "  caused by"}: ${formatChainEntry(entry)}`,
				);
			});

			if (isRecord(error) && error.restartFromZero === true) continue;
			try {
				const retrying = await retry(error, (retryText) => {
					const reason = describeDownloadFailure(error);
					const resumable = state.written > 0 && state.validator !== null;
					const next = resumable
						? `, resuming from ${formatBytes(state.written)}...`
						: state.written > 0
							? ", restarting from the beginning (the server did not send an ETag or Last-Modified header, so the download cannot be resumed safely)..."
							: "...";
					logger.warn(
						state.written > 0
							? `Download interrupted at ${formatBytes(state.written)}${state.total > 0 ? ` / ${formatBytes(state.total)}` : ""} (${reason}). ${retryText}${next}`
							: `Download failed (${reason}). ${retryText}...`,
					);
					if (!resumable) {
						state.written = 0;
						state.validator = null;
						state.etag = null;
					}
				});
				if (!retrying) break;
			} catch (sleepError) {
				if (!signal?.aborted) throw sleepError;
				lastError = downloadError(
					signal.reason instanceof Error
						? signal.reason.message
						: "download interrupted",
					{
						cause: sleepError,
						reason: "download interrupted",
						retryable: false,
					},
				);
				break;
			}
		}
	}

	const bytesOnDisk = fileSizeOrZero(targetFile);
	if (bytesOnDisk > 0) state.written = bytesOnDisk;
	let keptFileNote: string | undefined;
	if (bytesOnDisk > 0) {
		const canResume =
			state.validator !== null && existsSync(resumeMetadataPath(targetFile));
		keptFileNote = canResume
			? `The incomplete download was kept at ${targetFile}; c8ctl can resume it on the next run if the saved ETag or Last-Modified validator still matches.`
			: `The incomplete download was kept at ${targetFile}, but it has no safe ETag or Last-Modified validator and will restart from the beginning on the next run.`;
	} else if (existsSync(targetFile)) {
		try {
			removeFileIfPresent(targetFile);
		} catch (cleanupError) {
			keptFileNote = `The incomplete download could not be removed (${isRecord(cleanupError) ? (cleanupError.code ?? cleanupError.message) : undefined}); delete it yourself: ${targetFile}`;
		}
	}
	if (!existsSync(targetFile)) {
		try {
			removeFileIfPresent(resumeMetadataPath(targetFile));
		} catch {
			// Keep the original download error; the sidecar stays for manual cleanup.
		}
	}
	emitSetupProgress(
		downloadProgressEvent("end", label, state, { success: false }),
	);

	const httpStatus = isRecord(lastError) ? lastError.status : undefined;
	const httpStatusFailure =
		httpStatus !== undefined && !isRetryableDownloadError(lastError);
	if (httpStatusFailure && !includeHttpFailureHints && isRecord(lastError)) {
		throw Object.assign(lastError, { keptFileNote });
	}
	throw downloadError(
		buildDownloadFailureMessage({
			error: lastError,
			url,
			sourceName,
			attempts: attempt,
			connected: state.connected,
			maxBytesReceived: state.maxBytesReceived,
			total: state.total,
			targetFile,
			downloadDirectoryEnvVar,
			keptFileNote,
			extraHints: failureHints({
				manualDownloadHint,
				manualDownloadUrl,
				extraHints,
			}),
			mirrorEnvVar,
		}),
		{
			cause: lastError,
			attempts: attempt,
			...(httpStatusFailure ? { status: httpStatus } : {}),
			keptFileNote,
		},
	);
}

/**
 * Fetch a small text resource (like a release index) with the same transient
 * retries and failure diagnostics as archive downloads.
 */
export async function fetchTextWithRetry({
	url,
	sourceName = "the Camunda Download Center",
	mirrorEnvVar = "C8CTL_C8RUN_DOWNLOAD_URL",
	manualDownloadUrl = url,
	extraHints = [],
	maxRetries = DEFAULT_DOWNLOAD_MAX_RETRIES,
	retryDelayMs = DEFAULT_DOWNLOAD_RETRY_DELAY_MS,
	logger,
	signal,
}: FetchTextWithRetryOptions): Promise<string> {
	const invalid = invalidDownloadUrlReason(url);
	if (invalid) throw invalidUrlError(url, invalid, mirrorEnvVar);

	const retry = retryWithBackoff({ maxRetries, retryDelayMs, signal });
	let lastError: unknown;
	let attempt = 0;
	let connected = false;
	while (true) {
		attempt += 1;
		try {
			const response = await fetch(url, {
				headers: { "Accept-Encoding": "identity" },
				signal,
			});
			connected = true;
			if (response.ok) return await response.text();
			await response.body?.cancel().catch(() => {});
			const reason = `the server responded with HTTP ${response.status}`;
			throw downloadError(reason, {
				status: response.status,
				reason,
				retryable:
					response.status === 408 ||
					response.status === 429 ||
					response.status >= 500,
			});
		} catch (error) {
			lastError =
				(!isRecord(error) || error.retryable === undefined) && !signal?.aborted
					? networkError(error)
					: error;
			try {
				const retrying = await retry(lastError, (retryText) =>
					logger?.warn(
						`Could not reach ${sourceName} (${describeDownloadFailure(lastError)}). ${retryText}...`,
					),
				);
				if (!retrying) break;
			} catch {
				break;
			}
		}
	}

	throw downloadError(
		buildDownloadFailureMessage({
			error: lastError,
			url,
			sourceName,
			attempts: attempt,
			connected,
			extraHints: failureHints({ manualDownloadUrl, extraHints }),
			mirrorEnvVar,
		}),
		{ cause: lastError, attempts: attempt },
	);
}

async function downloadAttempt(
	ctx: DownloadContext,
	startedAt: number,
): Promise<void> {
	const { url, targetFile, state, stallTimeoutMs, logger, verboseLog, signal } =
		ctx;
	const controller = new AbortController();
	const requestSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	let stalled = false;
	const armStallTimer = () => {
		clearTimeout(stallTimer);
		stallTimer = setTimeout(() => {
			stalled = true;
			controller.abort();
		}, stallTimeoutMs);
	};
	const disarmStallTimer = () => clearTimeout(stallTimer);
	const classify = (error: unknown) => {
		if (stalled) {
			const reason = `no data received for ${formatDelay(stallTimeoutMs)}`;
			return downloadError(reason, { reason, retryable: true });
		}
		if (signal?.aborted) {
			const reason =
				signal.reason instanceof Error
					? signal.reason.message
					: "download interrupted";
			return downloadError(reason, {
				cause: error,
				reason,
				retryable: false,
				interrupted: true,
			});
		}
		return networkError(error);
	};

	const resume = state.written > 0 && state.validator !== null;
	const headers = {
		"Accept-Encoding": "identity",
		...(resume && state.validator !== null
			? {
					Range: `bytes=${state.written}-`,
					"If-Range": state.validator.value,
				}
			: {}),
	};
	verboseLog(`GET ${redactUrl(url)}`);
	verboseLog(
		`Request headers: ${Object.entries(headers)
			.map(([name, value]) => `${name}: ${value}`)
			.join(", ")}`,
	);

	let response: Response;
	armStallTimer();
	try {
		response = await fetch(url, { headers, signal: requestSignal });
	} catch (error) {
		throw classify(error);
	} finally {
		disarmStallTimer();
	}
	state.connected = true;

	const header = (name: string) => response.headers.get(name);
	verboseLog(
		`Response: HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""} from ${redactUrl(response.url || url)}` +
			`${response.redirected ? " (after redirect)" : ""}`,
	);
	verboseLog(
		`Response headers: ${[
			"content-length",
			"content-range",
			"content-encoding",
			"etag",
			"last-modified",
			"accept-ranges",
		]
			.map((name) => `${name}: ${header(name) ?? "(none)"}`)
			.join(", ")}`,
	);

	const discardBody = () => response.body?.cancel().catch(() => {});
	let append = false;
	let rangeEnd = 0;
	const encoded = !["", "identity"].includes(
		(header("content-encoding") ?? "").trim().toLowerCase(),
	);

	if (response.status === 206) {
		const range = parseContentRange(header("content-range"));
		const currentValidator = responseValidator(response);
		// A 206 to an If-Range request means the validator matched; a server
		// may omit it from the response. Only an explicit mismatch discards
		// the partial.
		if (
			resume &&
			range &&
			range.start === state.written &&
			!encoded &&
			currentValidator !== null &&
			!sameValidator(state.validator, currentValidator)
		) {
			await discardBody();
			throw restartFromZero(ctx, "the server's validator changed");
		}
		if (!resume || !range || range.start !== state.written || encoded) {
			await discardBody();
			if (resume) {
				throw restartFromZero(ctx, "the server sent an unexpected byte range");
			}
			state.written = 0;
			const reason = `the server sent an unexpected byte range (${header("content-range") ?? "no Content-Range header"})`;
			throw downloadError(reason, { reason, retryable: true });
		}
		if (range.total > 0) state.total = range.total;
		rangeEnd = range.end + 1;
		append = true;
		// The update token follows this response, not the saved validator: a
		// resume validated by Last-Modified may carry an ETag (even a weak one)
		// that the next update check prefers.
		state.etag = header("etag") || header("last-modified") || state.etag;
	} else if (response.ok) {
		const currentValidator = encoded ? null : responseValidator(response);
		if (resume) {
			logger.info(
				!sameValidator(state.validator, currentValidator)
					? "The saved download was discarded because the server's validator changed or was not provided; restarting from the beginning."
					: "The server did not resume the download; restarting from the beginning.",
			);
		}
		try {
			discardIncompleteDownload(targetFile);
		} catch (error) {
			// The reader cleanup below is never reached, so free the request here.
			await discardBody();
			throw error;
		}
		state.written = 0;
		state.reportedPercent = 0;
		state.reportedBytes = 0;
		state.total = encoded
			? 0
			: Number.parseInt(header("content-length") || "0", 10) || 0;
		state.validator = currentValidator;
		state.etag = header("etag") || header("last-modified") || null;
	} else {
		await discardBody();
		if (response.status === 416 && resume) {
			throw restartFromZero(
				ctx,
				"the server rejected the resume request (HTTP 416)",
				{
					status: 416,
					reason:
						"the server rejected the request to resume the download (HTTP 416)",
				},
			);
		}
		const reason = `the server responded with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
		throw downloadError(reason, {
			status: response.status,
			reason,
			retryable: response.status >= 500 || response.status === 429,
		});
	}

	if (!response.body) {
		const reason = "the server sent an empty response";
		throw downloadError(reason, { reason, retryable: true });
	}

	if (!append) {
		try {
			writeResumeMetadata(targetFile, url, state.validator, state.total);
		} catch (error) {
			// The reader cleanup below is never reached, so free the request here.
			await discardBody();
			throw error;
		}
	}

	notifyProgress(ctx);
	const fileStream = createWriteStream(targetFile, {
		flags: append ? "a" : "w",
	});
	let fileError: Error | undefined;
	fileStream.on("error", (error) => {
		fileError = error;
	});
	const reader = response.body.getReader();
	const cancelReaderOnAbort = () => {
		reader.cancel(requestSignal.reason).catch(() => {});
	};
	requestSignal.addEventListener("abort", cancelReaderOnAbort, { once: true });
	if (requestSignal.aborted) cancelReaderOnAbort();

	try {
		while (true) {
			let chunk: Awaited<ReturnType<typeof reader.read>>;
			armStallTimer();
			try {
				chunk = await reader.read();
			} catch (error) {
				throw classify(error);
			} finally {
				disarmStallTimer();
			}
			if (requestSignal.aborted) {
				throw classify(
					requestSignal.reason instanceof Error
						? requestSignal.reason
						: new Error("download request was aborted"),
				);
			}
			if (chunk.done) break;

			if (fileError) throw fileError;
			if (!fileStream.write(chunk.value)) {
				await once(fileStream, "drain");
			}
			if (fileError) throw fileError;
			state.written += chunk.value.length;
			state.attemptBytes += chunk.value.length;
			state.totalBytesReceived += chunk.value.length;
			state.maxBytesReceived = Math.max(state.maxBytesReceived, state.written);
			reportDownloadProgress(ctx, startedAt);
			warnIfDownloadIsSlow(ctx);
			notifyProgress(ctx);
		}
		fileStream.end();
		await finished(fileStream);
	} catch (error) {
		disarmStallTimer();
		await reader.cancel().catch(() => {});
		if (!fileStream.destroyed) fileStream.end();
		await finished(fileStream).catch(() => {});
		state.written = fileSizeOrZero(targetFile);
		throw fileError ? fileSystemError(fileError) : error;
	} finally {
		requestSignal.removeEventListener("abort", cancelReaderOnAbort);
	}

	state.written = fileSizeOrZero(targetFile);
	const expected = state.total > 0 ? state.total : rangeEnd;
	if (expected > 0 && state.written !== expected) {
		const reason =
			state.written < expected
				? `the download ended early (received ${formatBytes(state.written)} of ${formatBytes(expected)})`
				: `the download is larger than announced (${formatBytes(state.written)} instead of ${formatBytes(expected)})`;
		if (state.written > expected) state.written = 0;
		throw downloadError(reason, { reason, retryable: true });
	}
}

export function formatErrorWithCause(error: unknown): string {
	const base = `${error}`;
	if (!isRecord(error) || error.cause === undefined || error.cause === null)
		return base;
	const detail = rootCauseDetail(error);
	return base.includes(detail) ? base : `${base} (cause: ${detail})`;
}

export function quoteForHint(
	path: string,
	platform: string = osPlatform(),
): string {
	if (platform === "win32") {
		return /^[\w.:\\/-]+$/.test(path) ? path : `"${path}"`;
	}
	return /^[\w@%+=:,./-]+$/.test(path)
		? path
		: `'${path.replaceAll("'", "'\\''")}'`;
}
